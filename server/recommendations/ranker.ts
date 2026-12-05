import { randomUUID } from 'node:crypto';
import { formatSourceScore } from '../../shared/format.js';
import type { RecommendationItem, RecommendationSet } from '../../shared/personal.js';
import type { Album, SourceName } from '../../shared/types.js';
import { evaluateHardAvoidance, normalizeTasteTerm, resolveGenreTokens, resolveSonicPoleIds, type HardAvoidanceResult } from '../../shared/taste-vocab.js';
import { listAvoidanceOverrides } from '../personal/learning.js';
import type { Store } from '../store.js';
import { countIndependentClusters, decide, isObservationFresh, isSourceEnabled, todayInTimezone } from '../policy.js';
import { getSourceKind } from '../sources/registry.js';
import { normalizeIdentity } from '../sources/parsers.js';
import { computeAlbumFitScore, computeTasteData, readTasteCalibration, splitArtistNorms, type ComputedTasteData } from '../personal/profile.js';

const sourceLabels: Record<string, string> = {
  aoty: 'AOTY',
  rym: 'RYM',
  pitchfork: 'Pitchfork',
  metacritic: 'Metacritic',
  fantano: 'Fantano',
  angry_metal_guy: 'AMG',
  rapreviews: 'RapReviews',
  post_trash: 'Post-Trash',
  listenbrainz: '艺人雷达',
  bandcamp_daily: 'Bandcamp Daily',
  stereogum: 'Stereogum',
  the_quietus: 'The Quietus',
  sputnikmusic: 'Sputnik',
  anydecentmusic: 'AnyDecentMusic',
  douban: '豆瓣音乐'
};

export function formatQualifyingSources(album: Album, sources: SourceName[]): string {
  return sources
    .map((name) => {
      const label = sourceLabels[name] ?? name.toUpperCase();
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
}

export function readUnclickedImpressionCounts(store: Store, nowMs: number): Map<string, number> {
  const cutoff = new Date(nowMs - 14 * 86_400_000).toISOString();
  const recentSetIds = (
    store.database
      .prepare('SELECT id FROM recommendation_sets ORDER BY created_at DESC LIMIT 8')
      .all() as { id: string }[]
  ).map((r) => r.id);

  if (!recentSetIds.length) return new Map();

  const placeholders = recentSetIds.map(() => '?').join(',');
  const rows = store.database
    .prepare(
      `SELECT album_id, COUNT(*) AS cnt
       FROM recommendation_impressions
       WHERE shown_at >= ? AND recommendation_set_id IN (${placeholders})
       GROUP BY album_id`
    )
    .all(cutoff, ...recentSetIds) as { album_id: string; cnt: number }[];

  const map = new Map<string, number>();
  for (const r of rows) map.set(r.album_id, r.cnt);
  return map;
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
  const impressionCounts = readUnclickedImpressionCounts(store, nowMs);
  const weights = learning.weights;

  const eligible: ScoredCandidate[] = [];
  for (const album of albums) {
    if (album.excluded) continue;
    const freshSources = album.sources.filter(
      (s) => isSourceEnabled(settings, s.source) && s.status === 'ok' && isObservationFresh(s, nowMs)
    );
    if (!freshSources.length) continue;
    const candidateAlbum = { ...album, sources: freshSources };
    const decision = decide(candidateAlbum, settings, today);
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

    const shownCount = isSaved ? 0 : (impressionCounts.get(album.id) ?? 0);
    const exposurePenalty = Math.min(20, shownCount * 6);
    const preferenceScore = fit.score - exposurePenalty;

    eligible.push({
      album,
      qualifyingSources: decision.qualifyingSources,
      artistAffinity: fit.artistAffinity,
      genreOverlap: fit.genreOverlap,
      descriptorAffinity: fit.descriptorAffinity,
      qualityScore: fit.qualityScore,
      referenceBoost,
      negativePenalty: fit.negativePenalty,
      exposurePenalty,
      sourceTrustMultiplier: fit.sourceTrustMultiplier,
      fitScore: fit.score,
      preferenceScore,
      matchedArtists: fit.matchedArtists,
      matchedGenres: fit.matchedGenres,
      matchedDescriptors: fit.matchedDescriptors,
      penalizedFeatures: fit.penalizedFeatures,
      isSaved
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

export function generateRecommendations(
  store: Store,
  options: { preferenceSlots?: number; explorationSlots?: number; now?: Date } = {}
): RecommendationSet {
  const now = options.now ?? new Date();
  const set = rankRecommendations(store, computeTasteData(store, now), now, options);
  store.database
    .prepare('INSERT INTO recommendation_sets(id, created_at, profile_revision, payload_json) VALUES (?, ?, ?, ?)')
    .run(set.id, set.createdAt, set.profileRevision, JSON.stringify(set));
  recordRecommendationImpressions(store, set);
  return set;
}

export function rankRecommendations(
  store: Store,
  taste: ComputedTasteData,
  now: Date,
  options: { preferenceSlots?: number; explorationSlots?: number } = {}
): RecommendationSet {
  const { profile, learning } = taste;
  const { prefLimit, exploreLimit } = resolveSlotDistribution(learning, options);
  const eligible = scoreEligibleCandidates(store, taste, now);

  const notes: string[] = [];
  const prefItems: RecommendationItem[] = [];
  const exploreItems: RecommendationItem[] = [];
  const usedIds = new Set<string>();
  const usedArtists = new Set<string>();
  const usedGenres = new Set<string>();

  const primaryArtistKey = (album: Album) => splitArtistNorms(album.artist)[0] ?? normalizeIdentity(album.artist);

  // Preference slots: keep heavily penalized candidates out of preference slots
  const prefPool = eligible.filter((c) => c.negativePenalty < 25);
  const prefSorted = [...prefPool].sort((a, b) => {
    if (!profile.coldStart && b.preferenceScore !== a.preferenceScore) return b.preferenceScore - a.preferenceScore;
    if (b.fitScore !== a.fitScore) return b.fitScore - a.fitScore;
    const clusterDifference = countIndependentClusters(b.qualifyingSources) - countIndependentClusters(a.qualifyingSources);
    if (clusterDifference) return clusterDifference;
    if (b.qualityScore !== a.qualityScore) return b.qualityScore - a.qualityScore;
    return a.album.id.localeCompare(b.album.id);
  });

  for (const c of prefSorted) {
    if (prefItems.length >= prefLimit) break;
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
    if (!profile.coldStart) {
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
      const exploreNet = explorationBonus + c.qualityScore - Math.round(c.negativePenalty * 0.6) - c.exposurePenalty;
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
    if (exploreItems.length >= exploreLimit || prefItems.length + exploreItems.length >= prefLimit + exploreLimit) break;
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
  const chosen = [...prefItems, ...exploreItems].map((item, idx) => ({ ...item, rank: idx + 1 }));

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
    items: chosen
  };
}
