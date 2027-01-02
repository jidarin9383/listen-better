import { getSharedSourceLabel } from '../../shared/sources.js';
import { randomUUID } from 'node:crypto';
import { formatSourceScore } from '../../shared/format.js';
import type { RecommendationItem, RecommendationSet } from '../../shared/personal.js';
import type { Album, SourceName } from '../../shared/types.js';
import { evaluateHardAvoidance, normalizeTasteTerm, resolveGenreTokens, resolveSonicPoleIds, type HardAvoidanceResult } from '../../shared/taste-vocab.js';
import { listAvoidanceOverrides } from '../personal/learning.js';
import { readNeteaseListenedAlbumIds } from '../personal/netease-sync.js';
import type { Store } from '../store.js';
import { countIndependentClusters, decide, isObservationFresh, isSourceEnabled, todayInTimezone } from '../policy.js';
import { getSourceKind } from '../sources/registry.js';
import { normalizeIdentity } from '../sources/parsers.js';
import { computeAlbumFitScore, computeAlbumQualityScore, computeTasteData, readTasteCalibration, splitArtistNorms, type ComputedTasteData } from '../personal/profile.js';

export function formatQualifyingSources(album: Album, sources: SourceName[]): string {
  return sources
    .map((name) => {
      const label = getSharedSourceLabel(name);
      if (name === 'listenbrainz') return `${label} 常听艺人新专`;
      const o = album.sources.find((s) => s.source === name && s.status === 'ok');
      if (!o || o.score === null) return o?.editorialPick ? `${label} 推荐` : label;
      if (name === 'metacritic') {
        const votes = o.votes ?? o.criticVotes;
        return `${label} ${o.score}${votes != null ? ` (${votes}评)` : ''}`;
      }
      if (name === 'fantano') return `${label} ${o.score}/10`;
      if (name === 'angry_metal_guy' || name === 'rapreviews') {
        return `${label} ${formatSourceScore(o.score, o.scale)}/${o.scale}`;
      }
      return `${label} ${formatSourceScore(o.score, o.scale)}${o.bestNewMusic ? ' BNM' : ''}`;
    })
    .join(' · ');
}

function formatConsensusReasons(sources: SourceName[]): string[] {
  const critics = sources.filter((source) => {
    const kind = getSourceKind(source);
    return kind === 'critic' || kind === 'aggregate';
  });
  const communities = sources.filter((source) => getSourceKind(source) === 'community');
  const reasons: string[] = [];
  if (countIndependentClusters(critics) >= 2) reasons.push('评论家共识');
  if (countIndependentClusters(communities) >= 2) reasons.push('社区共识');
  return reasons;
}

export interface ScoredCandidate {
  album: Album;
  qualifyingSources: SourceName[];
  artistAffinity: number;
  genreOverlap: number;
  descriptorAffinity: number;
  qualityScore: number;
  referenceBoost: number;
  negativePenalty: number;
  exposurePenalty: number;
  sourceTrustMultiplier: number;
  fitScore: number;
  preferenceScore: number;
  matchedArtists: string[];
  matchedGenres: string[];
  matchedDescriptors: string[];
  penalizedFeatures: string[];
  isSaved: boolean;
  /** Model uncertainty; a rating for an uncertain album teaches the most. */
  uncertainty?: number;
  modelReasons?: string[];
}

const DAY_MS = 86_400_000;

function localWeekMonday(now: Date, timezone: string): Date {
  const date = new Date(`${todayInTimezone(timezone, now)}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date;
}

export function getIsoWeekKey(now: Date, timezone: string): string {
  const thursday = localWeekMonday(now, timezone);
  thursday.setUTCDate(thursday.getUTCDate() + 3);
  const year = thursday.getUTCFullYear();
  const week = Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / (7 * DAY_MS)) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

export function getIsoWeekStart(now: Date, timezone: string): string {
  const monday = localWeekMonday(now, timezone);
  const localDate = monday.toISOString().slice(0, 10);
  // Find the first instant on local Monday, including offset changes at midnight.
  let before = monday.getTime() - 2 * DAY_MS;
  let after = monday.getTime() + 2 * DAY_MS;
  while (after - before > 1) {
    const mid = Math.floor((before + after) / 2);
    if (todayInTimezone(timezone, new Date(mid)) < localDate) before = mid;
    else after = mid;
  }
  return new Date(after).toISOString();
}

export function readPriorWeekDeliveredAlbumIds(store: Store, currentWeekStartIso: string): Set<string> {
  const rows = store.database.prepare(`
    SELECT DISTINCT album_id FROM telegram_deliveries
    WHERE kind IN ('scheduled_pick', 'instant_pick', 'manual_pick') AND delivered_at < ?
  `).all(currentWeekStartIso) as { album_id: string }[];
  return new Set(rows.map(({ album_id }) => album_id));
}

export function compareScoredCandidates(a: ScoredCandidate, b: ScoredCandidate): number {
  return b.fitScore - a.fitScore ||
    countIndependentClusters(b.qualifyingSources) - countIndependentClusters(a.qualifyingSources) ||
    b.qualityScore - a.qualityScore ||
    a.album.id.localeCompare(b.album.id);
}

export function monthlyAlbumRankScore(album: Album, fitScore = 0): number {
  const statusBoost = album.listeningStatus === 'liked' ? 15 : album.listeningStatus === 'saved' ? 10 : 0;
  return fitScore * 1.2 + computeAlbumQualityScore(album) + statusBoost;
}

export function filterHardAvoidedCandidates(
  store: Store,
  albums: Album[],
  taste: ComputedTasteData
): { allowed: Album[]; excluded: { album: Album; result: HardAvoidanceResult }[] } {
  const overrides = listAvoidanceOverrides(store);
  const genreKeys = new Set<string>();
  const sonicKeys = new Set<string>();
  for (const override of overrides) {
    if (override.startsWith('genre:')) {
      const key = override.slice('genre:'.length);
      const { styleIds, bucketIds } = resolveGenreTokens(key);
      for (const id of [key, ...styleIds, ...bucketIds]) genreKeys.add(normalizeTasteTerm(id));
    }
    if (override.startsWith('descriptor:')) {
      const key = override.slice('descriptor:'.length);
      for (const id of [key, ...resolveSonicPoleIds(key)]) sonicKeys.add(normalizeTasteTerm(id));
    }
  }
  const hardAvoidances = (readTasteCalibration(store)?.hardAvoidances ?? []).filter(
    (id) => !genreKeys.has(normalizeTasteTerm(id)) && !sonicKeys.has(normalizeTasteTerm(id))
  );
  const avoidedGenres = (taste.profile.avoidedGenres ?? [])
    .filter(({ key, name }) => ![key, name].some((value) => genreKeys.has(normalizeTasteTerm(value))))
    .map(({ key }) => key);
  const allowed: Album[] = [];
  const excluded: { album: Album; result: HardAvoidanceResult }[] = [];

  for (const album of albums) {
    const result = evaluateHardAvoidance(album, hardAvoidances, avoidedGenres);
    result.matches = result.matches.flatMap((match) => {
      const evidence = match.evidence.filter((fact) => {
        if (fact.tier !== 'strong') return false;
        const { styleIds, bucketIds } = resolveGenreTokens(fact.raw);
        return ![fact.raw, ...styleIds, ...bucketIds].some((key) => genreKeys.has(normalizeTasteTerm(key))) &&
          ![fact.raw, ...resolveSonicPoleIds(fact.raw)].some((key) => sonicKeys.has(normalizeTasteTerm(key)));
      });
      return evidence.length ? [{ ...match, evidence }] : [];
    });
    result.excluded = result.matches.length > 0;
    if (result.excluded) excluded.push({ album, result });
    else allowed.push(album);
  }
  return { allowed, excluded };
}

export function scoreEligibleCandidates(
  store: Store,
  taste: ComputedTasteData,
  now = new Date()
): ScoredCandidate[] {
  const nowMs = now.getTime();
  const { candidateStates, learning } = taste;
  const settings = store.settings();
  const today = todayInTimezone(settings.schedule.timezone, now);
  const { allowed: albums } = filterHardAvoidedCandidates(store, store.albums(), taste);
  const neteaseListenedIds = readNeteaseListenedAlbumIds(store);
  const weights = learning.weights;

  const eligible: ScoredCandidate[] = [];
  for (const album of albums) {
    if (album.excluded) continue;
    const freshSources = album.sources.filter(
      (s) => isSourceEnabled(settings, s.source) && s.status === 'ok' && (!s.observedAt || isObservationFresh(s, nowMs, settings.lookbackDays))
    );
    if (!freshSources.length) continue;
    const candidateAlbum = { ...album, sources: freshSources };
    const decision = decide(candidateAlbum, settings, today, nowMs);
    if (decision.status !== 'selected') continue;

    // Exclude already-listened, liked, skipped or disliked albums from weekly recommendations
    const state =
      candidateStates.get(album.id) ??
      candidateStates.get(`${normalizeIdentity(album.artist)}:${normalizeIdentity(album.title)}`);
    if (state) {
      if (state.reaction === 'liked' || state.reaction === 'disliked') continue;
      if (state.queueState === 'listened' || state.queueState === 'skipped') continue;
    } else if (album.listeningStatus && ['liked', 'listened', 'skipped', 'disliked'].includes(album.listeningStatus)) {
      continue;
    }

    if (!state && (!album.listeningStatus || album.listeningStatus === 'unheard') &&
        neteaseListenedIds.has(album.id)) continue;

    const isSaved = state ? state.queueState === 'saved' : album.listeningStatus === 'saved';

    const fit = computeAlbumFitScore(candidateAlbum, taste, {
      qualifyingSources: decision.qualifyingSources,
      isSaved
    });
    const hasBnm = freshSources.some((s) => s.bestNewMusic);
    const hasCriticConsensus = freshSources.some(
      (s) => s.source === 'metacritic' && s.score !== null &&
        s.score >= 85 && (s.votes ?? s.criticVotes ?? 0) >= 8
    );
    const hasRadar = freshSources.some((s) => s.source === 'listenbrainz');
    const baseRef = (isSaved ? 8 : 0) + (hasBnm ? 4 : 0) + (countIndependentClusters(decision.qualifyingSources) >= 3 ? 3 : 0)
      + (hasCriticConsensus || hasRadar ? 3 : 0);
    const referenceBoost = Math.min(15, Math.round(baseRef * weights.wQuality));

    eligible.push({
      album,
      qualifyingSources: decision.qualifyingSources,
      artistAffinity: fit.artistAffinity,
      genreOverlap: fit.genreOverlap,
      descriptorAffinity: fit.descriptorAffinity,
      qualityScore: fit.qualityScore,
      referenceBoost,
      negativePenalty: fit.negativePenalty,
      exposurePenalty: 0,
      sourceTrustMultiplier: fit.sourceTrustMultiplier,
      fitScore: fit.score,
      preferenceScore: fit.score,
      matchedArtists: fit.matchedArtists,
      matchedGenres: fit.matchedGenres,
      matchedDescriptors: fit.matchedDescriptors,
      penalizedFeatures: fit.penalizedFeatures,
      isSaved,
      uncertainty: taste.profile.coldStart ? undefined : taste.model?.uncertainty(candidateAlbum),
      modelReasons: taste.engine === 'model' ? fit.modelReasons : undefined
    });
  }
  return eligible;
}

export function recordRecommendationImpressions(store: Store, set: RecommendationSet): void {
  if (!set.items.length) return;
  const insert = store.database.prepare(`
    INSERT INTO recommendation_impressions(
      id, recommendation_set_id, album_id, slot_type, rank,
      artist_score, genre_score, descriptor_score, quality_score, negative_penalty,
      sources_json, shown_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  store.transaction(() => {
    for (const item of set.items) {
      const okSources = item.album.sources.filter((s) => s.status === 'ok').map((s) => s.source);
      insert.run(
        randomUUID(),
        set.id,
        item.album.id,
        item.slotType,
        item.rank,
        item.breakdown.artistAffinity,
        item.breakdown.genreOverlap,
        item.breakdown.descriptorAffinity ?? 0,
        item.breakdown.referenceBoost,
        item.breakdown.negativePenalty ?? 0,
        JSON.stringify(okSources),
        set.createdAt
      );
    }
  });
}

export function resolveSlotDistribution(
  _learning: ComputedTasteData['learning'],
  options: { preferenceSlots?: number; explorationSlots?: number }
): { prefLimit: number; exploreLimit: number } {
  const clampSlots = (value: number | undefined, max: number) =>
    Number.isNaN(value) ? max : Math.max(0, Math.min(max, Math.trunc(value ?? max)));
  return {
    prefLimit: clampSlots(options.preferenceSlots, 7),
    exploreLimit: clampSlots(options.explorationSlots, 3)
  };
}

export function listRecommendationSets(store: Store, limit = 12): RecommendationSet[] {
  const rows = store.database
    .prepare('SELECT payload_json FROM recommendation_sets ORDER BY created_at DESC LIMIT ?')
    .all(limit) as { payload_json: string }[];
  return rows.map((r) => JSON.parse(r.payload_json) as RecommendationSet);
}

export interface RecommendationOptions {
  preferenceSlots?: number;
  explorationSlots?: number;
  now?: Date;
  deprioritizedIds?: ReadonlySet<string>;
}

export function generateRecommendations(
  store: Store,
  options: RecommendationOptions = {}
): RecommendationSet {
  const now = options.now ?? new Date();
  const taste = computeTasteData(store, now);
  const set = options.deprioritizedIds?.size
    ? rankWithDeliveryPriority(store, taste, now, options, scoreEligibleCandidates(store, taste, now))
    : rankRecommendations(store, taste, now, options);
  store.database
    .prepare('INSERT INTO recommendation_sets(id, created_at, profile_revision, payload_json) VALUES (?, ?, ?, ?)')
    .run(set.id, set.createdAt, set.profileRevision, JSON.stringify(set));
  recordRecommendationImpressions(store, set);
  return set;
}

export function rankWithDeliveryPriority(
  store: Store,
  taste: ComputedTasteData,
  now: Date,
  options: RecommendationOptions,
  eligible: ScoredCandidate[],
  retained: RecommendationItem[] = [],
  fillVacancies = false
): RecommendationSet {
  const fresh = eligible.filter(({ album }) => !options.deprioritizedIds?.has(album.id));
  const ranked = rankRecommendations(store, taste, now, options, { eligible: fresh, retained, fillVacancies });
  const target = ranked.preferenceSlots + ranked.explorationSlots;
  return ranked.items.length >= target || fresh.length === eligible.length
    ? { ...ranked, eligibleCount: eligible.length }
    : rankRecommendations(store, taste, now, options, { eligible, retained: ranked.items, fillVacancies });
}

export function rankRecommendations(
  store: Store,
  taste: ComputedTasteData,
  now: Date,
  options: RecommendationOptions = {},
  selection?: { eligible: ScoredCandidate[]; retained: RecommendationItem[]; fillVacancies: boolean }
): RecommendationSet {
  const { profile, learning } = taste;
  const { prefLimit, exploreLimit } = resolveSlotDistribution(learning, options);
  const eligible = selection?.eligible ?? scoreEligibleCandidates(store, taste, now);
  const retained = selection?.retained ?? [];
  const prefTarget = Math.min(
    Math.max(0, prefLimit - retained.filter((item) => item.slotType === 'preference').length),
    Math.max(0, prefLimit + exploreLimit - retained.length)
  );
  const exploreTarget = Math.max(0, exploreLimit - retained.filter((item) => item.slotType === 'exploration').length);

  const notes: string[] = [];
  const prefItems: RecommendationItem[] = [];
  const exploreItems: RecommendationItem[] = [];
  const primaryArtistKey = (album: Album) => splitArtistNorms(album.artist)[0] ?? normalizeIdentity(album.artist);
  const usedIds = new Set(retained.map(({ album }) => album.id));
  const usedArtists = new Set(retained.map(({ album }) => primaryArtistKey(album)));
  const usedGenres = new Set(retained.flatMap(({ album }) => album.genres.map(normalizeIdentity)));

  // Preference slots: keep heavily penalized candidates out of preference slots.
  const prefSorted = eligible.filter((c) => c.negativePenalty < 25).sort(compareScoredCandidates);

  for (const c of prefSorted) {
    if (prefItems.length >= prefTarget) break;
    if (usedIds.has(c.album.id)) continue;
    const pk = primaryArtistKey(c.album);
    if (usedArtists.has(pk)) continue;
    usedIds.add(c.album.id);
    usedArtists.add(pk);
    for (const g of c.album.genres) usedGenres.add(normalizeIdentity(g));

    const matchIndex = c.fitScore;
    const confidence: RecommendationItem['confidence'] =
      profile.coldStart ||
      (!c.album.genres.length && c.artistAffinity === 0) ||
      (c.artistAffinity === 0 && c.genreOverlap === 0 && c.descriptorAffinity === 0 && !c.isSaved)
        ? 'low'
        : c.artistAffinity >= 12 || (c.artistAffinity + c.genreOverlap + c.descriptorAffinity >= 24 && c.album.genres.length > 0)
          ? 'high'
          : 'medium';

    const reasons: string[] = [];
    if (c.modelReasons?.length) {
      reasons.push(...c.modelReasons);
      if (c.isSaved) reasons.push('已在你的「想听」清单中');
    } else if (!profile.coldStart) {
      if (c.matchedArtists.length) reasons.push(`常听 ${c.matchedArtists.join('、')}`);
      if (c.matchedGenres.length) reasons.push(`契合你偏爱的 ${c.matchedGenres.slice(0, 3).join(' / ')}`);
      if (c.matchedDescriptors.length) reasons.push(`贴近你喜欢的 ${c.matchedDescriptors.slice(0, 2).join(' / ')} 听感`);
      if (c.isSaved) reasons.push('已在你的「想听」清单中');
    }
    reasons.push(...formatConsensusReasons(c.qualifyingSources));
    const scoreLine = formatQualifyingSources(c.album, c.qualifyingSources);
    if (scoreLine) reasons.push(scoreLine);

    prefItems.push({
      rank: 0,
      album: c.album,
      slotType: 'preference',
      matchIndex,
      confidence,
      qualifyingSources: c.qualifyingSources,
      reasons,
      breakdown: {
        artistAffinity: c.artistAffinity,
        genreOverlap: c.genreOverlap,
        descriptorAffinity: c.descriptorAffinity,
        qualityScore: c.qualityScore,
        referenceBoost: c.referenceBoost,
        explorationBonus: 0,
        negativePenalty: c.negativePenalty,
        exposurePenalty: c.exposurePenalty,
        sourceTrustMultiplier: c.sourceTrustMultiplier,
        totalScore: c.preferenceScore,
        matchedArtists: c.matchedArtists,
        matchedGenres: c.matchedGenres,
        matchedDescriptors: c.matchedDescriptors,
        penalizedFeatures: c.penalizedFeatures
      }
    });
  }

  // Exploration slots: remaining qualified albums offering novel genres / discoveries without strong negative clash
  const remaining = eligible.filter(
    (c) => !usedIds.has(c.album.id) && !usedArtists.has(primaryArtistKey(c.album)) && c.negativePenalty < 35
  );
  const uncertainties = remaining.flatMap(({ uncertainty }) => uncertainty ?? []);
  const lowest = Math.min(...uncertainties);
  const spread = Math.max(...uncertainties) - lowest;
  const learningValue = ({ uncertainty }: ScoredCandidate) =>
    uncertainty === undefined || !(spread > 0.01) ? 0 : Math.round(30 * (uncertainty - lowest) / spread);
  const exploreScored = remaining
    .map((c) => {
      const novelGenres = c.album.genres.filter((g) => {
        const gn = normalizeIdentity(g);
        return gn && !usedGenres.has(gn);
      });
      const explorationBonus = Math.min(
        30,
        (novelGenres.length ? 14 : 4) +
          (countIndependentClusters(c.qualifyingSources) >= 2 ? 6 : 0) +
          (c.album.sources.some((s) => s.bestNewMusic) ? 5 : 0)
      );
      const exploreNet = explorationBonus + c.qualityScore + learningValue(c) - Math.round(c.negativePenalty * 0.6);
      return { candidate: c, novelGenres, explorationBonus, exploreNet };
    })
    .sort(
      (a, b) =>
        b.exploreNet - a.exploreNet ||
        b.candidate.fitScore - a.candidate.fitScore ||
        b.explorationBonus - a.explorationBonus ||
        b.candidate.qualityScore - a.candidate.qualityScore ||
        a.candidate.album.id.localeCompare(b.candidate.album.id)
    );

  for (const e of exploreScored) {
    if (retained.length + prefItems.length + exploreItems.length >= prefLimit + exploreLimit) break;
    if (!selection?.fillVacancies && exploreItems.length >= exploreTarget) break;
    const c = e.candidate;
    const pk = primaryArtistKey(c.album);
    if (usedArtists.has(pk)) continue;
    usedIds.add(c.album.id);
    usedArtists.add(pk);

    const confidence: RecommendationItem['confidence'] =
      profile.coldStart || !c.album.genres.length ? 'low' : 'medium';
    const matchIndex = c.fitScore;
    const reasons: string[] = [
      e.novelGenres.length ? `拓展尝试 ${e.novelGenres.slice(0, 3).join(' / ')}` : '新专探索之选'
    ];
    reasons.push(...formatConsensusReasons(c.qualifyingSources));
    const scoreLine = formatQualifyingSources(c.album, c.qualifyingSources);
    if (scoreLine) reasons.push(scoreLine);

    exploreItems.push({
      rank: 0,
      album: c.album,
      slotType: 'exploration',
      matchIndex,
      confidence,
      qualifyingSources: c.qualifyingSources,
      reasons,
      breakdown: {
        artistAffinity: c.artistAffinity,
        genreOverlap: c.genreOverlap,
        descriptorAffinity: c.descriptorAffinity,
        qualityScore: c.qualityScore,
        referenceBoost: c.referenceBoost,
        explorationBonus: e.explorationBonus,
        negativePenalty: c.negativePenalty,
        exposurePenalty: c.exposurePenalty,
        sourceTrustMultiplier: c.sourceTrustMultiplier,
        totalScore: e.exploreNet,
        matchedArtists: c.matchedArtists,
        matchedGenres: c.matchedGenres,
        matchedDescriptors: c.matchedDescriptors,
        penalizedFeatures: c.penalizedFeatures
      }
    });
  }

  const byFitDesc = (a: RecommendationItem, b: RecommendationItem) =>
    b.matchIndex - a.matchIndex ||
    (b.breakdown.qualityScore ?? 0) - (a.breakdown.qualityScore ?? 0) ||
    countIndependentClusters(b.qualifyingSources) - countIndependentClusters(a.qualifyingSources) ||
    a.album.id.localeCompare(b.album.id);
  prefItems.sort(byFitDesc);
  exploreItems.sort(byFitDesc);
  const chosen = [...retained, ...prefItems, ...exploreItems].map((item, idx) => ({ ...item, rank: idx + 1 }));

  return {
    id: randomUUID(),
    createdAt: now.toISOString(),
    profileRevision: profile.revision,
    coldStart: profile.coldStart,
    preferenceSlots: prefLimit,
    explorationSlots: exploreLimit,
    eligibleCount: eligible.length,
    coverage: profile.coverage,
    notes,
    engine: 'heuristic',
    items: chosen
  };
}
