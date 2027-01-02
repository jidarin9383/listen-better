import { getSharedSourceLabel } from '../../shared/sources.js';
import { randomUUID } from 'node:crypto';
import { formatSourceScore } from '../../shared/format.js';
import type { RecommendationItem, RecommendationSet } from '../../shared/personal.js';
import type { Album, SourceName } from '../../shared/types.js';
import { evaluateHardAvoidance, normalizeTasteTerm, resolveGenreTokens, resolveSonicPoleIds, type HardAvoidanceResult } from '../../shared/taste-vocab.js';
import { listAvoidanceOverrides } from '../personal/learning.js';
import { readNeteaseListenedAlbumIds } from '../personal/netease-sync.js';
import type { Store } from '../store.js';
import type { Decision } from '../../shared/types.js';
import { countIndependentClusters, decide, isObservationFresh, isSourceEnabled, todayInTimezone } from '../policy.js';
import { getSourceKind } from '../sources/registry.js';
import { isCompilationCredit, normalizeIdentity } from '../sources/parsers.js';
import { computeAlbumFitScore, computeAlbumQualityScore, computeTasteData, readTasteCalibration, splitArtistNorms, type ComputedTasteData } from '../personal/profile.js';
import { hasAlbumReviewEvidence } from '../../shared/review-evidence.js';
import { readSeenBeforeToday } from './seen.js';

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
  /** Praised, but by too few sources to be admitted yet. */
  discovery?: boolean;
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

/** Albums the user has already been offered: sent by Telegram, or left unanswered in two separate weeks. */
export function readRepeatedAlbumIds(store: Store, beforeIso: string): Set<string> {
  const unanswered = store.database.prepare(`
    SELECT album_id FROM recommendation_impressions WHERE shown_at < ?
    GROUP BY album_id HAVING COUNT(DISTINCT strftime('%Y-%W', shown_at)) >= 2
  `).all(beforeIso) as { album_id: string }[];
  return new Set([...readPriorWeekDeliveredAlbumIds(store, beforeIso), ...unanswered.map(({ album_id }) => album_id)]);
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

/** Admitted albums the user has not heard, answered or dismissed. */
export function scoreEligibleCandidates(store: Store, taste: ComputedTasteData, now = new Date()): ScoredCandidate[] {
  return scoreCandidates(store, taste, now, (_album, decision) =>
    decision.status === 'selected' ? decision.qualifyingSources : null);
}

/** Unheard albums with good but still scarce reviews. They fill the picks once the admitted ones run out. */
export function scoreDiscoveryCandidates(store: Store, taste: ComputedTasteData, now = new Date()): ScoredCandidate[] {
  // One release can be listed twice, for example under its Chinese name and in pinyin.
  const releaseKey = (album: Album) => `${primaryArtistKey(album)}:${album.releaseDate}`;
  const known = new Set(store.albums()
    .filter((album) => album.decision?.status === 'selected' || (album.listeningStatus ?? 'unheard') !== 'unheard')
    .map(releaseKey));
  const byRelease = new Map<string, ScoredCandidate>();
  for (const candidate of scoreCandidates(store, taste, now, praisedSources)) {
    const key = releaseKey(candidate.album);
    const twin = byRelease.get(key);
    if (known.has(key) || (twin && twin.qualifyingSources.length >= candidate.qualifyingSources.length)) continue;
    byRelease.set(key, { ...candidate, discovery: true });
  }
  return [...byRelease.values()];
}

const primaryArtistKey = (album: Album) => splitArtistNorms(album.artist)[0] ?? normalizeIdentity(album.artist);

const REISSUE_TITLE = /\b(?:anniversary|remaster(?:ed)?|reissue|expanded|deluxe)\b|周年|重制|豪华版/i;

/** RYM users rate lower than critics do: 3.5 of 5 there is already a good album. */
const praiseFloor = (source: SourceName) => source === 'rym' ? 70 : 75;

function praisedSources(album: Album, decision: Decision): SourceName[] | null {
  if (decision.status !== 'pending' || decision.negativeSources?.length || !album.releaseDate) return null;
  if (isCompilationCredit(normalizeIdentity(album.artist)) || REISSUE_TITLE.test(album.title)) return null;
  const praised = new Set<SourceName>();
  for (const s of album.sources) {
    if (s.score !== null && s.scale > 0) {
      if ((s.score / s.scale) * 100 < praiseFloor(s.source)) return null;
      praised.add(s.source);
    } else if (s.source === 'bandcamp_daily' && !s.url?.includes('/album-of-the-day/')) {
      // Its other columns are articles, whose headlines can be mistaken for an album.
      continue;
    } else if (s.editorialPick || s.bestNewMusic || s.source === 'listenbrainz') {
      praised.add(s.source);
    }
  }
  return praised.size ? [...praised] : null;
}

function scoreCandidates(
  store: Store,
  taste: ComputedTasteData,
  now: Date,
  admit: (album: Album, decision: Decision) => SourceName[] | null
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
    const qualifyingSources = admit(candidateAlbum, decide(candidateAlbum, settings, today, nowMs));
    if (!qualifyingSources) continue;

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
      qualifyingSources,
      isSaved
    });
    const hasBnm = freshSources.some((s) => s.bestNewMusic);
    const hasCriticConsensus = freshSources.some(
      (s) => s.source === 'metacritic' && s.score !== null &&
        s.score >= 85 && (s.votes ?? s.criticVotes ?? 0) >= 8
    );
    const hasRadar = freshSources.some((s) => s.source === 'listenbrainz');
    const baseRef = (isSaved ? 8 : 0) + (hasBnm ? 4 : 0) + (countIndependentClusters(qualifyingSources) >= 3 ? 3 : 0)
      + (hasCriticConsensus || hasRadar ? 3 : 0);
    const referenceBoost = Math.min(15, Math.round(baseRef * weights.wQuality));

    eligible.push({
      album,
      qualifyingSources,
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
  const set = rankWithDeliveryPriority(store, taste, now, options, collectOffers(store, taste, now));
  store.database
    .prepare('INSERT INTO recommendation_sets(id, created_at, profile_revision, payload_json) VALUES (?, ?, ?, ?)')
    .run(set.id, set.createdAt, set.profileRevision, JSON.stringify(set));
  recordRecommendationImpressions(store, set);
  return set;
}

export interface Offers {
  eligible: ScoredCandidate[];
  discovery: ScoredCandidate[];
}

/**
 * Everything that may still be recommended. Saved albums already have their own list, and albums
 * looked at on an earlier day without an answer had their turn; they stay in the library.
 */
export function collectOffers(store: Store, taste: ComputedTasteData, now: Date): Offers {
  const seen = readSeenBeforeToday(store, now);
  const open = ({ album, isSaved }: ScoredCandidate) => !isSaved && !seen.has(album.id);
  return {
    eligible: scoreEligibleCandidates(store, taste, now).filter(open),
    discovery: scoreDiscoveryCandidates(store, taste, now).filter(open)
  };
}

/** Replaces the picks the user looked at on an earlier day, so that every new day starts with new albums. */
export function replaceSeenPicks(store: Store, now = new Date()): void {
  const latest = listRecommendationSets(store, 1)[0];
  if (!latest) return;
  const seen = readSeenBeforeToday(store, now);
  if (latest.items.some(({ album }) => seen.has(album.id))) refillRecommendationSet(store, latest, { now });
}

/** What the user is about to see: the current page and about two more after it. */
export function listUpcomingAlbums(store: Store, now = new Date()): Album[] {
  const taste = computeTasteData(store, now);
  const current = listRecommendationSets(store, 1)[0];
  const next = listUpNext(store, taste, current, now, collectOffers(store, taste, now), 38);
  return [...(current?.items ?? []), ...next].map(({ album }) => album);
}

/** Fills the slots with albums that are new to the user first, and with repeats only when nothing else is left. */
export function rankWithDeliveryPriority(
  store: Store,
  taste: ComputedTasteData,
  now: Date,
  options: RecommendationOptions,
  { eligible, discovery }: Offers,
  retained: RecommendationItem[] = [],
  fillVacancies = false
): RecommendationSet {
  const isNew = ({ album }: ScoredCandidate) => !options.deprioritizedIds?.has(album.id);
  const ranked = rankRecommendations(store, taste, now, options, { eligible: eligible.filter(isNew), retained, fillVacancies });
  const target = ranked.preferenceSlots + ranked.explorationSlots;
  const fill = (candidates: ScoredCandidate[], anySlot: boolean) => {
    if (ranked.items.length >= target || !candidates.length) return;
    ranked.items = rankRecommendations(store, taste, now, options, {
      eligible: candidates, retained: ranked.items, fillVacancies: anySlot
    }).items;
  };
  // Albums with few reviews are a gamble, so a caller that wants no exploration gets none.
  const gambles = ranked.explorationSlots > 0 ? discovery : [];
  fill(gambles.filter(isNew), true);
  fill(eligible.filter((c) => !isNew(c)), fillVacancies);
  fill(gambles.filter((c) => !isNew(c)), true);
  return { ...ranked, eligibleCount: eligible.length };
}

/** Replaces picks that were answered or dismissed, each in its own place, and keeps the rest as they are. */
export function refillRecommendationSet(
  store: Store,
  latest: RecommendationSet,
  options: RecommendationOptions = {}
): { set: RecommendationSet; taste: ComputedTasteData; offers: Offers } {
  const now = options.now ?? new Date();
  const taste = computeTasteData(store, now);
  const slots = {
    ...options,
    preferenceSlots: options.preferenceSlots ?? latest.preferenceSlots,
    explorationSlots: options.explorationSlots ?? latest.explorationSlots
  };
  const { prefLimit, exploreLimit } = resolveSlotDistribution(taste.learning, slots);
  const capacity = prefLimit + exploreLimit;
  const offers = collectOffers(store, taste, now);
  const offeredIds = new Set([...offers.eligible, ...offers.discovery].map(({ album }) => album.id));
  const retained = latest.items.filter(({ album }) => offeredIds.has(album.id));
  // The AI may leave slots empty on purpose; only replace what it had chosen.
  const openSlots = latest.engine === 'ai' && (latest.items.length > 0 || latest.eligibleCount > 0)
    ? latest.items.length - retained.length
    : capacity - retained.length;
  const wanted = Math.max(0, Math.min(capacity - retained.length, openSlots));
  const added = wanted && offeredIds.size > retained.length
    ? rankWithDeliveryPriority(store, taste, now, {
        ...slots, deprioritizedIds: new Set([
          ...readRepeatedAlbumIds(store, new Date(now.getTime() + 1).toISOString()), ...options.deprioritizedIds ?? []
        ])
      }, offers, retained, true).items.slice(retained.length, retained.length + wanted)
    : [];

  const retainedIds = new Set(retained.map(({ album }) => album.id));
  const queue = [...added];
  const items = latest.items.flatMap((item) => retainedIds.has(item.album.id) ? [item] : queue.splice(0, 1));
  const updated: RecommendationSet = {
    ...latest,
    profileRevision: taste.profile.revision,
    eligibleCount: offers.eligible.length,
    items: [...items, ...queue].map((item, index) => ({
      ...item, rank: index + 1, breakdown: { ...item.breakdown, exposurePenalty: 0 }
    }))
  };
  store.database
    .prepare('UPDATE recommendation_sets SET payload_json = ?, profile_revision = ? WHERE id = ?')
    .run(JSON.stringify(updated), updated.profileRevision, updated.id);
  const addedIds = new Set(added.map(({ album }) => album.id));
  recordRecommendationImpressions(store, {
    ...updated, createdAt: now.toISOString(), items: updated.items.filter(({ album }) => addedIds.has(album.id))
  });
  return { set: updated, taste, offers };
}

/** The unheard albums that follow the current picks, never repeating an album or artist shown above them. */
export function listUpNext(
  store: Store, taste: ComputedTasteData, current: RecommendationSet | undefined,
  now = new Date(), offers = collectOffers(store, taste, now), limit = 6
): RecommendationItem[] {
  const repeated = readRepeatedAlbumIds(store, new Date(now.getTime() + 1).toISOString());
  const isNew = ({ album }: ScoredCandidate) => !repeated.has(album.id);
  const shown = current?.items ?? [];
  let items = shown;
  for (const eligible of [offers.eligible.filter(isNew), offers.discovery.filter(isNew)]) {
    items = rankRecommendations(store, taste, now, {}, { eligible, retained: items, fillVacancies: true, capacity: shown.length + limit }).items;
  }
  return items.slice(shown.length);
}

export function rankRecommendations(
  store: Store,
  taste: ComputedTasteData,
  now: Date,
  options: RecommendationOptions = {},
  selection?: { eligible: ScoredCandidate[]; retained: RecommendationItem[]; fillVacancies: boolean; capacity?: number }
): RecommendationSet {
  const { profile, learning } = taste;
  const { prefLimit, exploreLimit } = resolveSlotDistribution(learning, options);
  const eligible = selection?.eligible ?? scoreEligibleCandidates(store, taste, now);
  const retained = selection?.retained ?? [];
  const capacity = selection?.capacity ?? prefLimit + exploreLimit;
  const open = Math.max(0, capacity - retained.length);
  const prefTarget = selection?.capacity === undefined
    ? Math.min(Math.max(0, prefLimit - retained.filter((item) => item.slotType === 'preference').length), open)
    : open;
  const exploreTarget = Math.max(0, exploreLimit - retained.filter((item) => item.slotType === 'exploration').length);

  const notes: string[] = [];
  const prefItems: RecommendationItem[] = [];
  const exploreItems: RecommendationItem[] = [];
  const usedIds = new Set(retained.map(({ album }) => album.id));
  const usedArtists = new Set(retained.map(({ album }) => primaryArtistKey(album)));
  const usedGenres = new Set(retained.flatMap(({ album }) => album.genres.map(normalizeIdentity)));

  // Preference slots: keep heavily penalized candidates out of preference slots.
  const prefSorted = eligible.filter((c) => !c.discovery && c.negativePenalty < 25).sort(compareScoredCandidates);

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
      // An album nobody has described yet is hard to judge, so it waits for the others.
      const exploreNet = c.discovery
        ? c.fitScore + c.qualityScore + (c.album.genres.length ? 8 : 0) + (hasAlbumReviewEvidence(c.album) ? 12 : 0)
        : explorationBonus + c.qualityScore + learningValue(c) - Math.round(c.negativePenalty * 0.6);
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
    if (retained.length + prefItems.length + exploreItems.length >= capacity) break;
    if (!selection?.fillVacancies && exploreItems.length >= exploreTarget) break;
    const c = e.candidate;
    const pk = primaryArtistKey(c.album);
    if (usedArtists.has(pk)) continue;
    usedIds.add(c.album.id);
    usedArtists.add(pk);

    const confidence: RecommendationItem['confidence'] =
      profile.coldStart || !c.album.genres.length ? 'low' : 'medium';
    const matchIndex = c.fitScore;
    const reasons: string[] = [];
    const scoreLine = formatQualifyingSources(c.album, c.qualifyingSources);
    const explores = e.novelGenres.length ? `拓展尝试 ${e.novelGenres.slice(0, 3).join(' / ')}` : '新专探索之选';
    if (c.discovery && c.qualifyingSources.every((source) => source === 'listenbrainz')) {
      reasons.push('常听艺人的新作，暂无评分');
    } else if (c.discovery) {
      reasons.push(c.matchedGenres.length ? `契合你偏爱的 ${c.matchedGenres.slice(0, 3).join(' / ')}` : explores);
      reasons.push(`评价较少：${scoreLine}`);
    } else {
      reasons.push(explores);
      reasons.push(...formatConsensusReasons(c.qualifyingSources));
      if (scoreLine) reasons.push(scoreLine);
    }

    exploreItems.push({
      rank: 0,
      album: c.album,
      ...(c.discovery ? { discovery: true } : {}),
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
