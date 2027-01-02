import { createHash } from 'node:crypto';
import type {
  AffinityEntry,
  AlbumFitSummary,
  CorroborationItem,
  FeedbackQueueState,
  FeedbackReaction,
  FeedbackReasonTag,
  MetadataCoverage,
  TasteCalibrationConfig,
  TasteLearningSummary,
  TasteModelWeights,
  TasteProfile
} from '../../shared/personal.js';
import {
  GENRE_BUCKETS, GENRE_STYLES, HARD_AVOIDANCE_RULES, SONIC_POLES,
  TASTE_SCORING_VERSION, TASTE_VOCAB_VERSION,
  normalizeTasteTerm, resolveAlbumVocabEvidence, resolveGenreTokens, resolveSonicPoleIds,
  type AlbumVocabEvidence, type EvidenceTier, type VocabEvidence
} from '../../shared/taste-vocab.js';
import { getEffectiveAlbumDescriptors } from '../../shared/review-evidence.js';
import type { Album, SourceName } from '../../shared/types.js';
import type { Store } from '../store.js';
import { countIndependentClusters, decide, isObservationFresh, isSourceEnabled, todayInTimezone } from '../policy.js';
import { isCanonicalSourceDetailUrl } from '../links.js';
import { isCompilationCredit, normalizeIdentity } from '../sources/parsers.js';
import { CORE_SOURCE_IDS, getSourceCluster, getSourceDefinition, getSourceKind } from '../sources/registry.js';
import { canonicalizeGenre } from './enrichment.js';
import { computeSonicExtractionHash } from '../ai/reviews.js';
import { computeTasteModel, DEFAULT_TASTE_WEIGHTS, listAvoidanceOverrides } from './learning.js';
import { readTasteEvaluation } from './taste-eval.js';
import { getTasteModel, type TasteModel } from './taste-model.js';

export const TASTE_CALIBRATION_KEY = 'taste-calibration-v2';

const stylesById = new Map(GENRE_STYLES.map((style) => [style.id, style]));
const genresById = new Map([...GENRE_BUCKETS, ...GENRE_STYLES].map((genre) => [genre.id, genre]));
const polesById = new Map(SONIC_POLES.map((pole) => [pole.id, pole]));
const evidenceWeights: Record<EvidenceTier, number> = { strong: 1, medium: 0.72, weak: 0.38 };
const negativeEvidenceWeights: Record<EvidenceTier, number> = { strong: 1, medium: 1, weak: evidenceWeights.weak };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === 'string').map((item) => item.trim()).filter(Boolean))]
    : [];
}

export function readTasteCalibration(store: Store): TasteCalibrationConfig | null {
  const raw = store.getValue(TASTE_CALIBRATION_KEY);
  if (!raw) return null;
  try {
    const config: unknown = JSON.parse(raw);
    if (!isRecord(config) || typeof config.version !== 'string' || typeof config.updatedAt !== 'string') return null;
    const albumVotes: TasteCalibrationConfig['albumVotes'] = Object.create(null);
    if (isRecord(config.albumVotes)) {
      for (const [id, entry] of Object.entries(config.albumVotes)) {
        if (!id.trim() || !isRecord(entry)) continue;
        const { vote, scope, votedAt, artist, title } = entry;
        if (vote !== 'like' && vote !== 'dislike' && vote !== 'unheard' && vote !== 'unsure') continue;
        if (typeof votedAt !== 'string' || typeof artist !== 'string' || typeof title !== 'string') continue;
        if (!artist.trim() || !title.trim()) continue;
        albumVotes[id] = { vote, votedAt, artist, title };
        if (scope === 'artist' || scope === 'sound' || scope === 'both') albumVotes[id].scope = scope;
        if (Array.isArray(entry.genres)) albumVotes[id].genres = strings(entry.genres);
        if (Array.isArray(entry.descriptors)) albumVotes[id].descriptors = strings(entry.descriptors);
      }
    }
    return {
      version: config.version,
      updatedAt: config.updatedAt,
      preferredBuckets: strings(config.preferredBuckets).filter((id) => genresById.has(id) && !stylesById.has(id)),
      preferredStyles: strings(config.preferredStyles).filter((id) => stylesById.has(id)),
      preferredSonicPoles: strings(config.preferredSonicPoles).filter((id) => polesById.has(id)),
      hardAvoidances: strings(config.hardAvoidances).filter((id) => HARD_AVOIDANCE_RULES.some((rule) => rule.id === id)),
      albumVotes
    };
  } catch {
    return null;
  }
}

function genreIds(raw: string): string[] {
  const { styleIds, bucketIds } = resolveGenreTokens(raw);
  return [...styleIds, ...bucketIds];
}

function normalizeAffinities(map: Map<string, AffinityEntry> | undefined, resolve: (raw: string) => string[]): Map<string, AffinityEntry> {
  const normalized = new Map<string, AffinityEntry>();
  for (const [key, entry] of map ?? []) {
    const ids = resolve(key);
    for (const id of ids.length ? ids : resolve(entry.name)) {
      const existing = normalized.get(id);
      if (!existing || Math.abs(entry.score) > Math.abs(existing.score)
        || (Math.abs(entry.score) === Math.abs(existing.score) && entry.score < existing.score)) {
        normalized.set(id, entry);
      }
    }
  }
  return normalized;
}

export function splitArtistNorms(artist: string): string[] {
  const rawParts = artist
    .split(/\s*(?:\/|;|\bwith\b|\bfeat\.?|\bft\.?)\s*|\s+&\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);
  const expanded: string[] = [];
  for (const part of [artist, ...rawParts]) {
    expanded.push(part);
    // Split bilingual CJK + Latin credits (e.g. "落日飛車 Sunset Rollercoaster")
    const hasCjk = /[\u4e00-\u9fff]/.test(part);
    const hasLatin = /[A-Za-z]{2,}/.test(part);
    if (hasCjk && hasLatin) {
      const cjkOnly = part.replace(/[A-Za-z0-9\s'’".,!?()[\]&/-]+/g, ' ').trim();
      const latinOnly = part.replace(/[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]+/g, ' ').trim();
      if (cjkOnly) expanded.push(cjkOnly);
      if (latinOnly) expanded.push(latinOnly);
    }
  }
  return [...new Set(expanded.map((p) => normalizeIdentity(p)).filter((n) => n.length >= 2 && !isCompilationCredit(n)))];
}

export interface CandidateTasteState {
  candidateId?: string;
  queueState: FeedbackQueueState | null;
  reaction: FeedbackReaction | null;
  weight: number;
  artistNorm: string;
  actionAt: string | null;
  reasonTags: FeedbackReasonTag[];
  genres: string[];
  descriptors: string[];
}

export interface ComputedTasteData {
  profile: TasteProfile;
  artistScoreMap: Map<string, AffinityEntry>;
  genreScoreMap: Map<string, AffinityEntry>;
  descriptorScoreMap: Map<string, AffinityEntry>;
  candidateStates: Map<string, CandidateTasteState>;
  weakSonicIdsByAlbum?: Map<string, string[]>;
  learning: TasteLearningSummary;
  model?: TasteModel;
  /** The engine whose score ranks albums; the other one only runs alongside. */
  engine?: 'legacy' | 'model';
}

export interface AlbumTasteMatch {
  artistAffinity: number;
  genreOverlap: number;
  descriptorAffinity: number;
  negativePenalty: number;
  sourceTrustMultiplier: number;
  matchedArtists: string[];
  matchedGenres: string[];
  matchedDescriptors: string[];
  penalizedFeatures: string[];
  evidenceConfidence: NonNullable<AlbumFitSummary['evidenceConfidence']>;
  sparseEvidence: boolean;
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

function collectAlbumDescriptors(album: Album): string[] {
  return getEffectiveAlbumDescriptors(album);
}

function reasonMultipliers(tags: FeedbackReasonTag[]): { artist: number; genre: number; descriptor: number } {
  if (!tags.length) return { artist: 0.7, genre: 0.8, descriptor: 0.9 };
  let artist = 0;
  let genre = 0;
  let descriptor = 0;
  for (const tag of tags) {
    if (tag === 'wrong_genre') {
      genre = Math.max(genre, 1.5);
      descriptor = Math.max(descriptor, 0.9);
      artist = Math.max(artist, 0.5);
    } else if (tag === 'too_harsh') {
      descriptor = Math.max(descriptor, 1.6);
      genre = Math.max(genre, 1.0);
      artist = Math.max(artist, 0.4);
    } else if (tag === 'too_bland') {
      genre = Math.max(genre, 0.85);
      descriptor = Math.max(descriptor, 0.85);
      artist = Math.max(artist, 0.6);
    } else if (tag === 'dislike_artist') {
      artist = Math.max(artist, 1.8);
      genre = Math.max(genre, 0.2);
      descriptor = Math.max(descriptor, 0.2);
    }
  }
  return { artist, genre, descriptor };
}

function smoothCap(raw: number, cap: number, scale: number): number {
  if (raw <= 0) return 0;
  return Math.min(cap, Math.round(cap * (1 - Math.exp(-raw / scale))));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function scoreAlbumTaste(
  album: Album,
  artistScoreMap: Map<string, AffinityEntry>,
  genreScoreMap: Map<string, AffinityEntry>,
  descriptorScoreMap?: Map<string, AffinityEntry>,
  weights: TasteModelWeights = DEFAULT_TASTE_WEIGHTS,
  extraWeakSonicIds: string[] = []
): AlbumTasteMatch {
  const candTokens = splitArtistNorms(album.artist);
  let bestArtistScore = 0;
  let worstArtistPenalty = 0;
  const matchedArtists: string[] = [];
  const penalizedFeatures: string[] = [];

  for (const [key, entry] of artistScoreMap) {
    const entryTokens = splitArtistNorms(entry.name);
    const matches = candTokens.some((ct) => ct === key || entryTokens.includes(ct));
    if (!matches) continue;
    if (entry.score > 0) {
      bestArtistScore = Math.max(bestArtistScore, entry.score);
      if (!matchedArtists.includes(entry.name)) matchedArtists.push(entry.name);
    } else if (entry.score < -0.25) {
      worstArtistPenalty = Math.max(worstArtistPenalty, Math.abs(entry.score));
      const label = `艺人:${entry.name}`;
      if (!penalizedFeatures.includes(label)) penalizedFeatures.push(label);
    }
  }
  const artistAffinity = smoothCap(bestArtistScore * weights.wArtist, 42, 3.2);

  const evidence = resolveAlbumVocabEvidence(album, extraWeakSonicIds);
  const genrePreferences = normalizeAffinities(genreScoreMap, genreIds);
  const sonicPreferences = normalizeAffinities(descriptorScoreMap, resolveSonicPoleIds);
  // A bucket preference takes precedence over a sibling style used as a fallback.
  const bucketPreferences = new Map([...genrePreferences].filter(([id]) => !stylesById.has(id)));
  const siblingPreferences = new Map<string, AffinityEntry>();
  for (const [id, entry] of genrePreferences) {
    const bucket = stylesById.get(id)?.bucketId;
    if (!bucket) continue;
    if (Math.abs(entry.score) > Math.abs(siblingPreferences.get(bucket)?.score ?? 0)) {
      siblingPreferences.set(bucket, entry);
    }
  }

  const strongestRaw = (entry: VocabEvidence) => entry.sources.find((fact) => fact.tier === entry.tier)!.raw;
  const genreMatches: { score: number; label: string; tier: EvidenceTier }[] = [];
  const fallbackMatches = new Map<string, (typeof genreMatches)[number]>();
  const directBuckets = new Set<string>();
  const childBuckets = new Set([...evidence.styles.keys()].map((id) => stylesById.get(id)!.bucketId));
  const collectGenreMatch = (id: string, bucket: string, entry: VocabEvidence) => {
    const direct = genrePreferences.get(id);
    const bucketPref = bucketPreferences.get(bucket);
    const affinity = direct ?? bucketPref ?? siblingPreferences.get(bucket);
    if (!affinity || affinity.score === 0) return;
    const boundedScore = clamp(affinity.score, -3.5, 3);
    const effectiveTier: EvidenceTier =
      direct || bucketPref ? entry.tier : entry.tier === 'strong' ? 'medium' : entry.tier;
    const tierWeight = (boundedScore < 0 ? negativeEvidenceWeights : evidenceWeights)[effectiveTier];
    const match = { score: boundedScore * tierWeight * (direct ? 1 : 0.45), label: strongestRaw(entry), tier: effectiveTier };
    if (direct) {
      directBuckets.add(bucket);
      genreMatches.push(match);
    } else if (Math.abs(match.score) > Math.abs(fallbackMatches.get(bucket)?.score ?? 0)) {
      fallbackMatches.set(bucket, match);
    }
  };
  for (const [id, entry] of evidence.styles) collectGenreMatch(id, stylesById.get(id)!.bucketId, entry);
  for (const [id, entry] of evidence.buckets) {
    if (!childBuckets.has(id)) collectGenreMatch(id, id, entry);
  }
  for (const [bucket, match] of fallbackMatches) {
    if (!directBuckets.has(bucket)) genreMatches.push(match);
  }

  let matchedGenreWeight = 0;
  const negByTier: Record<EvidenceTier, number> = { strong: 0, medium: 0, weak: 0 };
  const matchedGenres = new Set<string>();
  for (const { score, label, tier } of genreMatches) {
    if (score > 0) {
      matchedGenreWeight += score;
      matchedGenres.add(label);
    } else if (score < -0.25) {
      negByTier[tier] += Math.abs(score) * 8.5;
      penalizedFeatures.push(`流派:${label}`);
    }
  }
  const genreOverlap = smoothCap(matchedGenreWeight * weights.wGenre, 32, 4.2);

  let matchedDescWeight = 0;
  const matchedDescriptors: string[] = [];
  for (const [id, entry] of evidence.sonicPoles) {
    const affinity = clamp(sonicPreferences.get(id)?.score ?? 0, -3.5, 2.5);
    const score = affinity * (affinity < 0 ? negativeEvidenceWeights : evidenceWeights)[entry.tier];
    const label = strongestRaw(entry);
    if (score > 0.05) {
      matchedDescWeight += score;
      matchedDescriptors.push(label);
    } else if (score < -0.25) {
      negByTier[entry.tier] += Math.abs(score) * 7.5;
      penalizedFeatures.push(`听感:${label}`);
    }
  }
  const descriptorAffinity = smoothCap(matchedDescWeight * weights.wDescriptor, 16, 2.8);
  const tiers = [...evidence.styles.values(), ...evidence.buckets.values(), ...evidence.sonicPoles.values()].map((entry) => entry.tier);
  const artistHit = bestArtistScore > 0 || worstArtistPenalty > 0;
  const sparseEvidence = !artistHit && !tiers.some((tier) => tier !== 'weak');

  const wNeg = weights.wNegativePenalty;
  const weakCap = Math.min(24, negByTier.weak * wNeg);
  const softCap = Math.min(34, negByTier.medium * wNeg + weakCap);
  const negativePenalty = Math.min(45, Math.round((worstArtistPenalty * 9 + negByTier.strong) * wNeg + softCap));

  const okSources = (album.sources ?? []).filter((s) => s.status === 'ok');
  const trustValues = okSources
    .map((s) => weights.sourceTrust[s.source])
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  const sourceTrustMultiplier = trustValues.length
    ? Number((trustValues.reduce((a, b) => a + b, 0) / trustValues.length).toFixed(3))
    : 1.0;

  return {
    artistAffinity,
    genreOverlap,
    descriptorAffinity,
    negativePenalty,
    sourceTrustMultiplier,
    matchedArtists,
    matchedGenres: [...matchedGenres],
    matchedDescriptors,
    penalizedFeatures: [...new Set(penalizedFeatures)],
    sparseEvidence,
    evidenceConfidence: tiers.includes('strong') ? 'high' : sparseEvidence ? 'low' : 'medium'
  };
}

export function computeAlbumQualityScore(album: Album, qualifyingSources?: SourceName[]): number {
  const okSources = (album.sources ?? []).filter((s) => s.status === 'ok' && getSourceKind(s.source) !== 'personal');
  const scored = okSources.filter((s) => s.score !== null && s.scale > 0);
  const clusterScores = new Map<string, { max: number; metacritic?: number }>();
  for (const source of scored) {
    const cluster = getSourceCluster(source.source);
    const normalized = clamp(source.score! / source.scale, 0, 1);
    const scores = clusterScores.get(cluster) ?? { max: 0 };
    scores.max = Math.max(scores.max, normalized);
    if (source.source === 'metacritic' && (source.votes ?? source.criticVotes ?? 0) >= 4) {
      scores.metacritic = Math.max(scores.metacritic ?? 0, normalized);
    }
    clusterScores.set(cluster, scores);
  }
  const avgNorm = clusterScores.size
    ? [...clusterScores.values()].reduce((sum, scores) => sum + (scores.metacritic ?? scores.max), 0) / clusterScores.size
    : okSources.some((s) => s.editorialPick)
      ? 0.78
      : 0.65;
  const scorePart = clamp(Math.round(((avgNorm - 0.65) / 0.35) * 10), 0, 10);
  const qualCount = countIndependentClusters(
    qualifyingSources ?? album.decision?.qualifyingSources ?? okSources.map((s) => s.source)
  );
  const consensusPart = qualCount >= 3 ? 5 : qualCount >= 2 ? 3 : 0;
  const bnmOrPick = okSources.some((s) => s.bestNewMusic || s.editorialPick) ? 3 : 0;
  const totalVotes = okSources.reduce((sum, s) => sum + (s.source === 'rym' || s.source === 'aoty' ? s.votes ?? 0 : 0), 0);
  const votePart = totalVotes >= 3000 ? 2 : totalVotes >= 1000 ? 1 : 0;
  const criticVotes = scored.reduce(
    (max, s) => s.source === 'metacritic' ? Math.max(max, s.votes ?? s.criticVotes ?? 0) : max, 0
  );
  const criticPart = criticVotes >= 12 ? 2 : criticVotes >= 6 ? 1 : 0;
  return clamp(scorePart + consensusPart + bnmOrPick + Math.max(votePart, criticPart), 0, 20);
}

export function computeAlbumFitScore(
  album: Album,
  taste: ComputedTasteData,
  opts?: { qualifyingSources?: SourceName[]; isSaved?: boolean }
): AlbumFitSummary {
  const match = scoreAlbumTaste(
    album,
    taste.artistScoreMap,
    taste.genreScoreMap,
    taste.descriptorScoreMap,
    taste.learning.weights,
    taste.weakSonicIdsByAlbum?.get(album.id)
  );
  const qualityScore = computeAlbumQualityScore(album, opts?.qualifyingSources);
  const isSaved = opts?.isSaved ?? album.listeningStatus === 'saved';

  const modelScore = taste.profile.coldStart ? undefined : taste.model?.score(album);
  const modelRanks = taste.engine === 'model' && modelScore !== undefined;
  // The ranker keeps heavily penalized albums out of preference slots.
  const negativePenalty = modelRanks ? (modelScore <= 30 ? 30 : 0) : match.negativePenalty;
  const score = modelRanks ? modelScore : taste.profile.coldStart
    ? clamp(32 + Math.round(qualityScore * 2.1) + (isSaved ? 8 : 0), 25, 78)
    : clamp(
        Math.round(
          22 +
            Math.round(
              (match.artistAffinity + match.genreOverlap + match.descriptorAffinity + qualityScore + (isSaved ? 8 : 0)) *
                match.sourceTrustMultiplier
            ) *
              0.78 -
            match.negativePenalty * 1.15
        ),
        1,
        99
      );

  const tier: AlbumFitSummary['tier'] =
    score >= 72 && negativePenalty < 15
      ? 'high'
      : score >= 48 && negativePenalty < 25
        ? 'medium'
        : 'low';

  return {
    score,
    tier,
    scoredBy: modelRanks ? 'model' : 'legacy',
    ...(modelScore === undefined ? {} : { modelScore, modelReasons: taste.model!.reasons(album) }),
    scoringVersion: TASTE_SCORING_VERSION,
    evidenceConfidence: match.evidenceConfidence,
    sparseEvidence: match.sparseEvidence,
    artistAffinity: match.artistAffinity,
    genreOverlap: match.genreOverlap,
    descriptorAffinity: match.descriptorAffinity,
    qualityScore,
    negativePenalty,
    sourceTrustMultiplier: match.sourceTrustMultiplier,
    matchedArtists: match.matchedArtists.slice(0, 3),
    matchedGenres: match.matchedGenres.slice(0, 4),
    matchedDescriptors: match.matchedDescriptors.slice(0, 3),
    penalizedFeatures: match.penalizedFeatures.slice(0, 4)
  };
}

export function computeAllAlbumFitScores(
  store: Store,
  tasteInput?: ComputedTasteData,
  now = new Date()
): Record<string, AlbumFitSummary> {
  const taste = tasteInput ?? computeTasteData(store, now);
  const playlistIds = new Set(store.playlists().flatMap((p) => p.albumIds));
  const out: Record<string, AlbumFitSummary> = {};
  for (const album of store.albums()) {
    if (album.excluded && !playlistIds.has(album.id)) continue;
    const state =
      taste.candidateStates.get(album.id) ??
      taste.candidateStates.get(`${normalizeIdentity(album.artist)}:${normalizeIdentity(album.title)}`);
    const isSaved = state ? state.queueState === 'saved' : album.listeningStatus === 'saved';
    out[album.id] = computeAlbumFitScore(album, taste, {
      qualifyingSources: album.decision?.qualifyingSources,
      isSaved
    });
  }
  return out;
}

const addArtistEntry: typeof addEntry = (map, key, ...rest) => {
  if (!isCompilationCredit(key)) addEntry(map, key, ...rest);
};

function addEntry(
  map: Map<string, AffinityEntry>,
  key: string,
  name: string,
  deltaScore: number,
  listens = 0,
  recentListens = 0,
  signals = 0
): void {
  if (!key) return;
  const cur = map.get(key) ?? { key, name, score: 0, listenCount: 0, recentListenCount: 0, signalCount: 0 };
  if (name && (!cur.name || cur.name === cur.key)) cur.name = name;
  cur.score += deltaScore;
  cur.listenCount += listens;
  cur.recentListenCount += recentListens;
  cur.signalCount += signals;
  map.set(key, cur);
}

function uniqueGenres(rawTags: Iterable<string>): Map<string, string> {
  const genres = new Map<string, string>();
  for (const raw of rawTags) {
    const ids = genreIds(raw);
    for (const id of ids) {
      if (!genres.has(id)) genres.set(id, ids.length === 1 ? raw : genresById.get(id)!.labelEn);
    }
  }
  for (const id of genres.keys()) {
    const bucket = stylesById.get(id)?.bucketId;
    if (bucket) genres.delete(bucket);
  }
  return genres;
}

function calibrationVoteEvidence(vote: TasteCalibrationConfig['albumVotes'][string], evidence: AlbumVocabEvidence | null) {
  const genres = new Map<string, EvidenceTier>();
  const poles = new Map<string, EvidenceTier>();
  for (const id of (vote.genres ?? []).flatMap(genreIds)) genres.set(id, 'medium');
  for (const id of (vote.descriptors ?? []).flatMap(resolveSonicPoleIds)) poles.set(id, 'medium');
  for (const [id, entry] of evidence?.styles ?? []) genres.set(id, entry.tier);
  for (const [id, entry] of evidence?.buckets ?? []) genres.set(id, entry.tier);
  for (const [id, entry] of evidence?.sonicPoles ?? []) poles.set(id, entry.tier);
  for (const id of genres.keys()) {
    const bucket = stylesById.get(id)?.bucketId;
    if (bucket) genres.delete(bucket);
  }
  return { genres, poles };
}

export function computeTasteData(store: Store, now = new Date()): ComputedTasteData {
  const nowMs = now.getTime();
  const db = store.database;
  const albums = store.albums();
  const settings = store.settings();
  const today = todayInTimezone(settings.schedule.timezone, now);
  const overrides = listAvoidanceOverrides(store);
  const learning = computeTasteModel(store, now);
  const model = getTasteModel(store, now, albums);
  const evaluation = readTasteEvaluation(store);
  const calibration = readTasteCalibration(store);
  const weakSonicIdsByAlbum = new Map<string, string[]>();
  const albumsById = new Map(albums.map((album) => [album.id, album]));
  try {
    const rows = db.prepare(`
      SELECT album_id, sonic_tags_json, sonic_extract_hash FROM album_reviews_ai
      WHERE evidence_level = 'full' AND sonic_tags_json IS NOT NULL
    `).all() as { album_id: string; sonic_tags_json: string; sonic_extract_hash: string | null }[];
    for (const row of rows) {
      const album = albumsById.get(row.album_id);
      if (!album || row.sonic_extract_hash !== computeSonicExtractionHash(album)) continue;
      try {
        const tags: unknown = JSON.parse(row.sonic_tags_json);
        if (!Array.isArray(tags)) continue;
        const ids = tags.filter((tag) => isRecord(tag) && typeof tag.id === 'string' && polesById.has(tag.id) &&
          typeof tag.evidence === 'string' && tag.evidence.trim()).map((tag): string => tag.id);
        if (ids.length) weakSonicIdsByAlbum.set(row.album_id, [...new Set(ids)].slice(0, 4));
      } catch {
        // A malformed cache row contributes no evidence.
      }
    }
  } catch {
    // A database without the additive extraction columns has no cached tags.
  }

  // Known artist -> genres mapping derived from library albums, artist_metadata enrichment & historical signals
  const artistGenres = new Map<string, Map<string, string>>();
  const bindGenreMap = (normKey: string, genres: string[]) => {
    if (!normKey || !genres.length) return;
    const m = artistGenres.get(normKey) ?? new Map<string, string>();
    for (const g of genres) {
      const clean = canonicalizeGenre(g) ?? g.trim();
      const gn = normalizeIdentity(clean);
      if (gn) m.set(gn, clean);
    }
    if (m.size) artistGenres.set(normKey, m);
  };
  const recordArtistGenre = (artist: string, genres: string[]) => {
    if (!genres.length) return;
    for (const norm of splitArtistNorms(artist)) {
      bindGenreMap(norm, genres);
    }
  };
  for (const a of albums) recordArtistGenre(a.artist, a.genres ?? []);

  const metaGenreRows = db.prepare(`
    SELECT artist_norm, artist_name, genres_json, manual_genres_json
    FROM artist_metadata
    WHERE status IN ('resolved', 'manual')
  `).all() as { artist_norm: string; artist_name: string; genres_json: string; manual_genres_json: string | null }[];
  for (const m of metaGenreRows) {
    try {
      const gs = JSON.parse(m.manual_genres_json || m.genres_json || '[]') as string[];
      if (gs.length) {
        bindGenreMap(m.artist_norm, gs);
        recordArtistGenre(m.artist_name || m.artist_norm, gs);
      }
    } catch {
      // Ignore malformed JSON
    }
  }

  // 1. Aggregate listening events with per-(artist, track) diminishing weight
  const maxPlayedRow = db.prepare('SELECT MAX(played_at) AS max_at FROM listening_events').get() as { max_at?: string | null };
  const maxPlayedMs = maxPlayedRow?.max_at ? Date.parse(maxPlayedRow.max_at) : 0;
  // If an imported archive ended >90 days ago, treat its final 90 days as the recent slice.
  const recentAnchorMs = maxPlayedMs > 0 && nowMs - maxPlayedMs > 90 * 86400000 ? maxPlayedMs : nowMs;
  const recentCutoffMs = recentAnchorMs - 90 * 86400000;

  const trackGroups = db.prepare(`
    SELECT artist, artist_norm, track_norm,
      COUNT(*) AS play_count,
      SUM(CASE WHEN played_at >= ? THEN 1 ELSE 0 END) AS recent_count
    FROM listening_events
    GROUP BY artist_norm, track_norm
  `).all(new Date(recentCutoffMs).toISOString()) as {
    artist: string;
    artist_norm: string;
    track_norm: string;
    play_count: number;
    recent_count: number;
  }[];

  const artistLong = new Map<string, AffinityEntry>();
  const artistRecent = new Map<string, AffinityEntry>();
  const trackCountPerArtist = new Map<string, number>();

  for (const row of trackGroups) {
    const seen = trackCountPerArtist.get(row.artist_norm) ?? 0;
    trackCountPerArtist.set(row.artist_norm, seen + 1);
    const damp = 1 / (1 + 0.08 * seen);
    const wLong = Math.log1p(row.play_count) * damp;
    addArtistEntry(artistLong, row.artist_norm, row.artist, wLong, row.play_count, row.recent_count, 0);
    if (row.recent_count > 0) {
      const wRecent = Math.log1p(row.recent_count) * damp;
      addArtistEntry(artistRecent, row.artist_norm, row.artist, wRecent, row.play_count, row.recent_count, 0);
    }
  }

  // 2. Scan append-only preference_signals in chronological order (latest interactive row supersedes earlier ones)
  const signalRows = db.prepare(`
    SELECT source, entity_type, artist, artist_norm, title_norm, genres_json,
           candidate_id, queue_state, reaction, weight, action_at,
           reason_tags_json, descriptors_json
    FROM preference_signals
    ORDER BY rowid ASC
  `).all() as {
    source: string;
    entity_type: string;
    artist: string;
    artist_norm: string;
    title_norm: string;
    genres_json: string;
    candidate_id: string | null;
    queue_state: FeedbackQueueState | null;
    reaction: FeedbackReaction | null;
    weight: number;
    action_at: string | null;
    reason_tags_json: string | null;
    descriptors_json: string | null;
  }[];

  const candidateStates = new Map<string, CandidateTasteState>();
  const importedSignalCounts = new Map<string, number>();
  const directGenreMap = new Map<string, AffinityEntry>();
  const descriptorMap = new Map<string, AffinityEntry>();
  const negativeDescriptorLabels = new Map<string, Map<string, string>>();
  const totalCountRow = db.prepare('SELECT COUNT(*) AS count FROM listening_events').get() as { count: number };
  const totalListenRows = totalCountRow.count;

  let hasMeaningfulPersonalEvidence = totalListenRows > 0;

  for (const s of signalRows) {
    const genres = parseJsonStringArray(s.genres_json);
    recordArtistGenre(s.artist, genres);

    if (s.source === 'in-app' || s.source === 'legacy-migration') {
      const stateKey = s.candidate_id || `${s.artist_norm}:${s.title_norm}`;
      candidateStates.set(stateKey, {
        candidateId: s.candidate_id ?? undefined,
        queueState: s.queue_state,
        reaction: s.reaction,
        weight: s.weight,
        artistNorm: s.artist_norm,
        actionAt: s.action_at,
        reasonTags: parseJsonStringArray(s.reason_tags_json) as FeedbackReasonTag[],
        genres,
        descriptors: parseJsonStringArray(s.descriptors_json)
      });
      continue;
    }

    const seen = importedSignalCounts.get(s.artist_norm) ?? 0;
    importedSignalCounts.set(s.artist_norm, seen + 1);
    const damp = s.weight >= 0 ? 1 / (1 + 0.15 * seen) : 1;
    const w = s.weight * damp;
    if (Math.abs(w) > 0.01) hasMeaningfulPersonalEvidence = true;
    addArtistEntry(artistLong, s.artist_norm, s.artist, w, 0, 0, 1);
    if (s.source === 'in-app-favorite') {
      addArtistEntry(artistRecent, s.artist_norm, s.artist, w, 0, 0, 1);
    }
    if (w !== 0) {
      for (const [id, label] of uniqueGenres(genres)) addEntry(directGenreMap, id, label, w * 0.7, 0, 0, 1);
    }
  }

  let likedCount = 0;
  let dislikedCount = 0;
  let savedCount = 0;

  for (const st of candidateStates.values()) {
    if (st.reaction === 'liked') likedCount++;
    if (st.reaction === 'disliked') dislikedCount++;
    if (st.queueState === 'saved') savedCount++;
    if (Math.abs(st.weight) > 0.01) hasMeaningfulPersonalEvidence = true;
    if (st.weight !== 0) {
      const alb = st.candidateId ? albumsById.get(st.candidateId) : undefined;
      const artistName = alb?.artist || st.artistNorm;
      const actionMs = st.actionAt ? Date.parse(st.actionAt) : NaN;
      const decay =
        Number.isFinite(actionMs)
          ? Math.pow(0.5, Math.max(0, nowMs - actionMs) / (180 * 86400000))
          : 1.0;
      const effectiveWeight = st.weight * decay;

      const mult = effectiveWeight < 0 ? reasonMultipliers(st.reasonTags) : { artist: 1, genre: 1, descriptor: 1 };

      addArtistEntry(artistLong, st.artistNorm, artistName, effectiveWeight * mult.artist, 0, 0, 1);
      addArtistEntry(artistRecent, st.artistNorm, artistName, effectiveWeight * mult.artist, 0, 0, 1);

      const albumGenres = alb?.genres?.length ? alb.genres : st.genres;
      for (const [id, label] of uniqueGenres(albumGenres)) {
        addEntry(directGenreMap, id, label, effectiveWeight * 0.75 * mult.genre, 0, 0, 1);
      }

      const descriptors = [...(alb ? collectAlbumDescriptors(alb) : []), ...st.descriptors];
      const descriptorWeight = effectiveWeight * 0.75 * mult.descriptor;
      const descriptorIds = new Set<string>();
      for (const name of descriptors) {
        for (const id of resolveSonicPoleIds(name)) {
          descriptorIds.add(id);
          if (descriptorWeight < 0) {
            const labels = negativeDescriptorLabels.get(id) ?? new Map<string, string>();
            labels.set(normalizeTasteTerm(name), name.trim());
            negativeDescriptorLabels.set(id, labels);
          }
        }
      }
      for (const id of descriptorIds) {
        addEntry(descriptorMap, id, polesById.get(id)!.labelEn, descriptorWeight, 0, 0, 1);
      }
    }
  }

  // Propagate positive artist affinity to known genres (0.5x weight, capped to prevent single-artist dominance)
  for (const [artistNorm, entry] of artistLong) {
    if (entry.score <= 0) continue;
    const known = new Map<string, string>();
    const direct = artistGenres.get(artistNorm);
    if (direct) for (const [gn, gName] of direct) known.set(gn, gName);
    for (const t of splitArtistNorms(entry.name)) {
      const sub = artistGenres.get(t);
      if (sub) for (const [gn, gName] of sub) if (!known.has(gn)) known.set(gn, gName);
    }
    const genres = uniqueGenres(known.values());
    const share = Math.min(entry.score, 6) * 0.5 / Math.max(1, Math.sqrt(genres.size));
    for (const [id, label] of genres) addEntry(directGenreMap, id, label, share);
  }

  let calibrated = false;
  if (calibration) {
    const { preferredBuckets, preferredStyles, preferredSonicPoles, albumVotes } = calibration;
    const selectedParents = new Set(preferredStyles.map((id) => stylesById.get(id)!.bucketId));
    for (const id of [...preferredBuckets.filter((id) => !selectedParents.has(id)), ...preferredStyles]) {
      addEntry(directGenreMap, id, genresById.get(id)!.labelEn, 3, 0, 0, 1);
    }
    for (const id of preferredSonicPoles) addEntry(descriptorMap, id, polesById.get(id)!.labelEn, 2.5, 0, 0, 1);
    calibrated = Boolean(preferredBuckets.length || preferredStyles.length || preferredSonicPoles.length);
    for (const [id, vote] of Object.entries(albumVotes)) {
      if (vote.vote !== 'like' && vote.vote !== 'dislike') continue;
      calibrated = true;
      const album = albumsById.get(id);
      const artist = album?.artist ?? vote.artist;
      const delta = vote.vote === 'like' ? 2 : -2;
      if (vote.scope !== 'sound') {
        addArtistEntry(artistLong, normalizeIdentity(artist), artist, delta, 0, 0, 1);
        addArtistEntry(artistRecent, normalizeIdentity(artist), artist, delta, 0, 0, 1);
      }
      if (vote.scope !== 'artist') {
        const evidence = album ? resolveAlbumVocabEvidence(album) : null;
        const sounds = calibrationVoteEvidence(vote, evidence);
        for (const [genre, tier] of sounds.genres) {
          addEntry(directGenreMap, genre, genresById.get(genre)!.labelEn, delta * evidenceWeights[tier], 0, 0, 1);
        }
        for (const [pole, tier] of sounds.poles) {
          addEntry(descriptorMap, pole, polesById.get(pole)!.labelEn, delta * evidenceWeights[tier], 0, 0, 1);
        }
      }
    }
  }

  // Respect user-dismissed avoidance overrides by clearing negative scores on those keys.
  for (const override of overrides) {
    const idx = override.indexOf(':');
    if (idx <= 0) continue;
    const kind = override.slice(0, idx);
    const key = override.slice(idx + 1);
    const targetMap = kind === 'genre' ? directGenreMap : kind === 'descriptor' ? descriptorMap : artistLong;
    const ids = kind === 'genre' ? genreIds(key) : kind === 'descriptor' ? resolveSonicPoleIds(key) : [key];
    for (const id of ids) {
      const existing = targetMap.get(id);
      if (existing && existing.score < 0) existing.score = 0;
    }
  }

  const eligibleCandidates = albums.filter(
    (a) =>
      !a.excluded &&
      decide(a, settings, today, nowMs).status === 'selected' &&
      a.sources.some((s) => isSourceEnabled(settings, s.source) && s.status === 'ok' && (!s.observedAt || isObservationFresh(s, nowMs, settings.lookbackDays)))
  );
  const candidatesWithGenres = eligibleCandidates.filter((a) => a.genres.length > 0).length;
  const batchesRow = db.prepare("SELECT COUNT(*) AS count FROM import_batches WHERE status = 'committed'").get() as { count: number };
  const ambiguousRow = db.prepare("SELECT COUNT(*) AS count FROM artist_metadata WHERE status = 'ambiguous'").get() as { count: number };

  const positiveArtists = [...artistLong.values()].filter((e) => e.score > 0.05);
  const personalArtistsWithGenres = positiveArtists.filter((e) => {
    if (artistGenres.get(e.key)?.size) return true;
    return splitArtistNorms(e.name).some((t) => (artistGenres.get(t)?.size ?? 0) > 0);
  }).length;

  const sortPositive = (m: Map<string, AffinityEntry>, limit: number) =>
    [...m.values()]
      .filter((e) => e.score > 0.05)
      .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
      .map((e) => ({ ...e, score: Number(e.score.toFixed(2)) }))
      .slice(0, limit);

  const sortNegative = (m: Map<string, AffinityEntry>, limit: number) =>
    [...m.values()]
      .filter((e) => e.score < -0.25)
      .sort((a, b) => a.score - b.score || a.key.localeCompare(b.key))
      .map((e) => ({ ...e, score: Number(e.score.toFixed(2)) }))
      .slice(0, limit);

  const topArtistsLongTerm = sortPositive(artistLong, 100);
  const topArtistsRecent = sortPositive(artistRecent, 50);
  const topGenres = sortPositive(directGenreMap, 50);
  const topDescriptors = sortPositive(descriptorMap, 30);
  const avoidedGenres = new Map(sortNegative(directGenreMap, 20).map((entry) => [entry.key, entry]));
  // Display the user's feedback terms while scoring each sonic pole once.
  const avoidedDescriptors = new Map<string, AffinityEntry>();
  for (const entry of sortNegative(descriptorMap, 20)) {
    const labels = negativeDescriptorLabels.get(entry.key) ?? [[entry.key, entry.name]];
    for (const [key, name] of labels) {
      if (!avoidedDescriptors.has(key)) avoidedDescriptors.set(key, { ...entry, key, name });
    }
  }
  for (const rule of HARD_AVOIDANCE_RULES) {
    if (!calibration?.hardAvoidances.includes(rule.id) ||
        overrides.has(`genre:${rule.id}`) || overrides.has(`descriptor:${rule.id}`)) continue;
    for (const id of rule.genreIds ?? []) {
      const label = genresById.get(id)!.labelEn;
      if (!overrides.has(`genre:${id}`) && !overrides.has(`genre:${normalizeTasteTerm(label)}`)) {
        addEntry(avoidedGenres, id, label, -3);
      }
    }
    for (const raw of rule.rawTerms ?? []) {
      const key = normalizeTasteTerm(raw);
      if (!overrides.has(`genre:${key}`)) addEntry(avoidedGenres, key, raw, -3);
    }
    for (const id of rule.sonicIds ?? []) {
      const label = polesById.get(id)!.labelEn;
      if (!overrides.has(`descriptor:${id}`) && !overrides.has(`descriptor:${normalizeTasteTerm(label)}`)) {
        addEntry(avoidedDescriptors, id, label, -3);
      }
    }
  }
  const avoidedArtists = sortNegative(artistLong, 20);

  const coverage: MetadataCoverage = {
    totalCandidates: albums.length,
    eligibleCandidates: eligibleCandidates.length,
    candidatesWithGenres,
    genreCoverageRatio: eligibleCandidates.length ? Number((candidatesWithGenres / eligibleCandidates.length).toFixed(3)) : 0,
    listeningEventsCount: totalListenRows,
    preferenceSignalsCount: signalRows.length,
    importBatchesCount: batchesRow.count,
    personalArtistsTotal: positiveArtists.length,
    personalArtistsWithGenres,
    ambiguousArtistsCount: ambiguousRow.count
  };

  const revision = createHash('sha256')
    .update(
      JSON.stringify({
        long: topArtistsLongTerm.slice(0, 30),
        recent: topArtistsRecent.slice(0, 20),
        genres: topGenres.slice(0, 20),
        descriptors: topDescriptors.slice(0, 15),
        vocabVersion: TASTE_VOCAB_VERSION,
        scoringVersion: TASTE_SCORING_VERSION,
        calibration,
        avoidanceOverrides: [...overrides].sort(),
        avoidedGenres: [...avoidedGenres.values()],
        avoidedDescriptors: [...avoidedDescriptors.values()],
        avoidedArtists: avoidedArtists.slice(0, 10),
        weights: learning.weights,
        engine: evaluation.engine,
        likedCount,
        dislikedCount,
        savedCount,
        events: totalListenRows,
        signals: signalRows.length
      })
    )
    .digest('hex')
    .slice(0, 16);

  return {
    profile: {
      revision,
      generatedAt: now.toISOString(),
      coldStart: !hasMeaningfulPersonalEvidence && !calibrated,
      vocabVersion: TASTE_VOCAB_VERSION,
      scoringVersion: TASTE_SCORING_VERSION,
      calibrationSummary: {
        configured: calibrated,
        hardAvoidanceCount: calibration?.hardAvoidances.length ?? 0,
        albumVoteCount: Object.keys(calibration?.albumVotes ?? {}).length,
        updatedAt: calibration?.updatedAt ?? null
      },
      topArtistsLongTerm,
      topArtistsRecent,
      topGenres,
      topDescriptors,
      avoidedGenres: [...avoidedGenres.values()],
      avoidedDescriptors: [...avoidedDescriptors.values()],
      avoidedArtists,
      likedCount,
      dislikedCount,
      savedCount,
      coverage,
      learning,
      model: { evaluation, samples: model.samples }
    },
    artistScoreMap: artistLong,
    genreScoreMap: directGenreMap,
    descriptorScoreMap: descriptorMap,
    candidateStates,
    weakSonicIdsByAlbum,
    learning,
    model,
    engine: evaluation.engine
  };
}

export function buildTasteProfile(store: Store, now = new Date()): TasteProfile {
  return computeTasteData(store, now).profile;
}

function rymGoogleSearchUrl(artist: string, title: string): string {
  return `https://www.google.com/search?q=${encodeURIComponent(`site:rateyourmusic.com/release/album "${artist}" "${title}"`)}`;
}

function searchUrlForSource(
  source: SourceName,
  artist: string,
  title: string,
  cachedUrls?: { rymUrl?: string; aotyUrl?: string }
): string {
  if (source === 'rym') return (isCanonicalSourceDetailUrl(source, cachedUrls?.rymUrl) && cachedUrls?.rymUrl) || rymGoogleSearchUrl(artist, title);
  if (source === 'aoty') return (isCanonicalSourceDetailUrl(source, cachedUrls?.aotyUrl) && cachedUrls?.aotyUrl) || `https://www.albumoftheyear.org/search/?q=${encodeURIComponent(`${artist} ${title}`)}`;
  if (source === 'pitchfork') return `https://pitchfork.com/search/?q=${encodeURIComponent(`${artist} ${title}`)}`;
  const origin = source === 'metacritic' ? 'https://metacritic.com'
    : source === 'listenbrainz' ? 'https://musicbrainz.org' : getSourceDefinition(source)?.origin;
  const site = origin?.replace(/^https:\/\//, '') ?? (source.startsWith('custom:') ? source.slice('custom:'.length) : '');
  const query = [site && `site:${site}`, `"${artist}" "${title}"`, source === 'fantano' && 'theneedledrop'].filter(Boolean).join(' ');
  return `https://www.google.com/search?q=${encodeURIComponent(query)}`;
}

export type CorroborationDirectUrls = Map<string, { rymUrl?: string; aotyUrl?: string }>;

export function readCorroborationDirectUrls(store: Store): CorroborationDirectUrls {
  const directUrlMap = new Map<string, { rymUrl?: string; aotyUrl?: string }>();
  const cacheRows = store.database
    .prepare("SELECT cache_key, payload_json FROM catalog_cache WHERE cache_key LIKE 'ext_urls:%' AND status = 'ok'")
    .all() as { cache_key: string; payload_json: string }[];
  for (const row of cacheRows) {
    try {
      const value = JSON.parse(row.payload_json);
      if (!value || typeof value !== 'object') continue;
      directUrlMap.set(row.cache_key.slice('ext_urls:'.length), {
        rymUrl: typeof value.rymUrl === 'string' ? value.rymUrl : undefined,
        aotyUrl: typeof value.aotyUrl === 'string' ? value.aotyUrl : undefined
      });
    } catch {
      // Ignore invalid JSON
    }
  }
  return directUrlMap;
}

export function buildCorroborationQueue(store: Store, now = new Date(), limit = 20, directUrlMap = readCorroborationDirectUrls(store)): CorroborationItem[] {
  const taste = computeTasteData(store, now);
  const settings = store.settings();
  const today = todayInTimezone(settings.schedule.timezone, now);
  const nowMs = now.getTime();
  const communityPriority = ['rym', 'aoty', 'douban'];
  const sourcePriority = (source: SourceName) => {
    const rank = communityPriority.indexOf(source);
    return rank < 0 ? communityPriority.length : rank;
  };
  const enabledSources = [...new Set([...CORE_SOURCE_IDS, ...Object.keys(settings.extraSources ?? {})])]
    .filter((source) => {
      if (source === 'listenbrainz' || source.startsWith('custom:') || !isSourceEnabled(settings, source)) return false;
      const role = getSourceDefinition(source)?.role;
      return role !== 'editorial' || settings.extraSources?.[source]?.countTowardSelection;
    })
    .sort((a, b) => sourcePriority(a) - sourcePriority(b) ||
      Number(getSourceDefinition(b)?.transport === 'server') - Number(getSourceDefinition(a)?.transport === 'server'));

  const items: (CorroborationItem & { peakScore: number })[] = [];

  for (const album of store.albums()) {
    if (album.excluded) continue;
    const state =
      taste.candidateStates.get(album.id) ??
      taste.candidateStates.get(`${normalizeIdentity(album.artist)}:${normalizeIdentity(album.title)}`);
    if (state) {
      if (state.reaction === 'liked' || state.reaction === 'disliked') continue;
      if (state.queueState === 'listened' || state.queueState === 'skipped') continue;
    } else if (album.listeningStatus && ['liked', 'listened', 'skipped', 'disliked'].includes(album.listeningStatus)) {
      continue;
    }

    const decision = decide(album, settings, today, nowMs);
    if (decision.status !== 'pending') continue;
    const clusterCount = countIndependentClusters(decision.qualifyingSources);
    const radarOnly = clusterCount === 0 && !decision.negativeSources?.length &&
      decision.qualifyingSources.includes('listenbrainz') &&
      album.sources.some((o) => o.source === 'listenbrainz' && o.status === 'ok' && (!o.observedAt || isObservationFresh(o, nowMs, settings.lookbackDays)));
    if (!radarOnly && (clusterCount < 1 || clusterCount >= settings.minSources)) continue;

    const clusters = new Set(decision.qualifyingSources.map(getSourceCluster));
    const hasEditorial = decision.qualifyingSources.some((source) => getSourceKind(source) === 'editorial');

    const missingSources = enabledSources.filter((source) => {
      const role = getSourceDefinition(source)?.role;
      if (clusters.has(getSourceCluster(source)) || (hasEditorial && getSourceKind(source) === 'editorial') ||
        countIndependentClusters([...decision.qualifyingSources, source]) <= clusterCount) return false;
      return !album.sources.some((o) => o.source === source && o.status === 'ok' &&
        (role === 'editorial' || (!role && o.editorialPick) || o.score !== null) && (!o.observedAt || isObservationFresh(o, nowMs, settings.lookbackDays)));
    });
    if (!missingSources.length) continue;

    const match = scoreAlbumTaste(
      album, taste.artistScoreMap, taste.genreScoreMap, taste.descriptorScoreMap,
      taste.learning.weights, taste.weakSonicIdsByAlbum?.get(album.id)
    );
    const personalScore = match.artistAffinity + match.genreOverlap + match.descriptorAffinity - match.negativePenalty;
    const peakScore = Math.max(
      0,
      ...album.sources
        .filter((o) => decision.qualifyingSources.includes(o.source) && o.score !== null)
        .map((o) => (o.scale > 0 ? o.score! / o.scale : 0))
    );

    const cachedUrls = directUrlMap.get(album.id);
    items.push({
      album,
      qualifyingSources: decision.qualifyingSources,
      missingSources,
      personalScore,
      matchedArtists: match.matchedArtists.slice(0, 3),
      matchedGenres: match.matchedGenres.slice(0, 4),
      searchLinks: missingSources.map((s) => ({ source: s, url: searchUrlForSource(s, album.artist, album.title, cachedUrls) })),
      peakScore
    });
  }

  return items
    .sort(
      (a, b) =>
        b.personalScore - a.personalScore ||
        countIndependentClusters(b.qualifyingSources) - countIndependentClusters(a.qualifyingSources) ||
        b.peakScore - a.peakScore ||
        a.album.id.localeCompare(b.album.id)
    )
    .slice(0, limit)
    .map(({ peakScore: _peakScore, ...rest }) => rest);
}
