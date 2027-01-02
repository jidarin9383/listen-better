import type {
  AvoidanceKind,
  FeedbackQueueState,
  FeedbackReaction,
  FeedbackReasonTag,
  TasteLearningSummary,
  TasteModelWeights
} from '../../shared/personal.js';
import type { Album } from '../../shared/types.js';
import type { Store } from '../store.js';
import { normalizeIdentity } from '../sources/parsers.js';

export const LEARNING_RESET_KEY = 'learning-reset-at';

/** Context of albums passed over together by asking for a new page. */
export const PASSED_PAGE_CONTEXT = 'passed-page';

export const DEFAULT_TASTE_WEIGHTS: TasteModelWeights = {
  wArtist: 1.0,
  wGenre: 1.0,
  wDescriptor: 0.9,
  wQuality: 1.0,
  wNegativePenalty: 1.0,
  sourceTrust: {},
  explorationRatio: 0.3
};

const clip = (val: number, min: number, max: number) => Math.max(min, Math.min(max, val));
const sigmoid = (z: number) => 1 / (1 + Math.exp(-Math.max(-12, Math.min(12, z))));

interface LabeledSignalRow {
  rowid: number;
  artist: string;
  artist_norm: string;
  title_norm: string;
  genres_json: string;
  descriptors_json: string | null;
  reason_tags_json: string | null;
  source_tags_json: string | null;
  recommendation_set_id: string | null;
  slot_type: string | null;
  candidate_id: string | null;
  queue_state: FeedbackQueueState | null;
  reaction: FeedbackReaction | null;
  weight: number;
  action_at: string | null;
  observed_at: string;
}

interface ImpressionRow {
  recommendation_set_id: string;
  album_id: string;
  slot_type: string;
  artist_score: number;
  genre_score: number;
  descriptor_score: number;
  quality_score: number;
  negative_penalty: number;
  sources_json: string;
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

export function listAvoidanceOverrides(store: Store): Set<string> {
  const rows = store.database
    .prepare('SELECT kind, norm_key FROM taste_avoidance_overrides')
    .all() as { kind: AvoidanceKind; norm_key: string }[];
  return new Set(rows.map((r) => `${r.kind}:${r.norm_key}`));
}

export function addAvoidanceOverride(store: Store, kind: AvoidanceKind, normKey: string): void {
  const cleanKey = normKey.trim();
  if (!cleanKey) return;
  store.database
    .prepare(
      `INSERT INTO taste_avoidance_overrides(kind, norm_key, created_at)
       VALUES (?, ?, ?)
       ON CONFLICT(kind, norm_key) DO UPDATE SET created_at = excluded.created_at`
    )
    .run(kind, cleanKey, new Date().toISOString());
}

export function removeAvoidanceOverride(store: Store, kind: AvoidanceKind, normKey: string): void {
  store.database
    .prepare('DELETE FROM taste_avoidance_overrides WHERE kind = ? AND norm_key = ?')
    .run(kind, normKey.trim());
}

export function resetTasteLearning(store: Store, now = new Date()): TasteLearningSummary {
  const nowIso = now.toISOString();
  store.transaction(() => {
    store.database.prepare('DELETE FROM taste_model_state').run();
    store.database.prepare('DELETE FROM taste_avoidance_overrides').run();
    store.setValue(LEARNING_RESET_KEY, nowIso);
  });
  return computeTasteModel(store, now);
}

function albumQualityFeature(album: Album | undefined): number {
  if (!album) return 0.5;
  const ok = album.sources.filter((s) => s.status === 'ok' && s.score !== null && s.scale > 0);
  if (!ok.length) return album.sources.some((s) => s.status === 'ok') ? 0.65 : 0.4;
  const avg = ok.reduce((sum, s) => sum + Math.min(1, s.score! / s.scale), 0) / ok.length;
  return clip(avg, 0, 1);
}

/**
 * Computes deterministic, regularized adaptive recommendation weights by replaying
 * superseded user feedback events and matching recommendation impressions.
 */
export function computeTasteModel(store: Store, now = new Date()): TasteLearningSummary {
  const db = store.database;
  const resetAt = store.getValue(LEARNING_RESET_KEY);
  const manualOverrideCount = (
    db.prepare('SELECT COUNT(*) AS count FROM taste_avoidance_overrides').get() as { count: number }
  ).count;

  const rows = db
    .prepare(
      `SELECT rowid, artist, artist_norm, title_norm, genres_json, descriptors_json,
              reason_tags_json, source_tags_json, recommendation_set_id, slot_type,
              candidate_id, queue_state, reaction, weight, action_at, observed_at
       FROM preference_signals
       WHERE source IN ('in-app', 'legacy-migration') AND context IS NOT '${PASSED_PAGE_CONTEXT}'
       ORDER BY rowid ASC`
    )
    .all() as unknown as LabeledSignalRow[];

  // Latest interactive row per candidate supersedes earlier rows on the same candidate.
  const latestByCandidate = new Map<string, LabeledSignalRow>();
  for (const row of rows) {
    const key = row.candidate_id || `${row.artist_norm}:${row.title_norm}`;
    latestByCandidate.set(key, row);
  }

  const activeRows = [...latestByCandidate.values()]
    .filter((r) => {
      if (!resetAt) return true;
      const ts = r.action_at || r.observed_at;
      return ts >= resetAt;
    })
    .sort((a, b) => a.rowid - b.rowid);

  let likedSamples = 0;
  let dislikedSamples = 0;
  let skippedSamples = 0;
  for (const r of activeRows) {
    if (r.reaction === 'liked') likedSamples++;
    else if (r.reaction === 'disliked') dislikedSamples++;
    else if (r.queue_state === 'skipped') skippedSamples++;
  }

  const explicitSampleCount = likedSamples + dislikedSamples;
  const baseWeights: TasteModelWeights = {
    ...DEFAULT_TASTE_WEIGHTS,
    sourceTrust: {}
  };

  if (explicitSampleCount === 0 && skippedSamples === 0) {
    return {
      sampleCount: 0,
      likedSamples: 0,
      dislikedSamples: 0,
      skippedSamples: 0,
      activeAdaptiveWeights: false,
      weights: baseWeights,
      backtestHitRate: null,
      updatedAt: now.toISOString(),
      manualOverrideCount
    };
  }

  const albumsById = new Map(store.albums().map((a) => [a.id, a]));
  const impressions = db
    .prepare(
      `SELECT recommendation_set_id, album_id, slot_type, artist_score, genre_score,
              descriptor_score, quality_score, negative_penalty, sources_json
       FROM recommendation_impressions
       ORDER BY shown_at DESC`
    )
    .all() as unknown as ImpressionRow[];

  const impByPair = new Map<string, ImpressionRow>();
  const latestImpByAlbum = new Map<string, ImpressionRow>();
  for (const imp of impressions) {
    const pairKey = `${imp.recommendation_set_id}:${imp.album_id}`;
    if (!impByPair.has(pairKey)) impByPair.set(pairKey, imp);
    if (!latestImpByAlbum.has(imp.album_id)) latestImpByAlbum.set(imp.album_id, imp);
  }

  // Build prior artist/genre baselines from imported history so first-time in-app ratings have context.
  const baseArtists = new Map<string, number>();
  const baseGenres = new Map<string, number>();
  const listenCounts = db
    .prepare('SELECT artist_norm, COUNT(*) AS cnt FROM listening_events GROUP BY artist_norm')
    .all() as { artist_norm: string; cnt: number }[];
  for (const lc of listenCounts) {
    baseArtists.set(lc.artist_norm, Math.log1p(lc.cnt));
  }
  const importSignals = db
    .prepare("SELECT artist_norm, genres_json, weight FROM preference_signals WHERE source NOT IN ('in-app', 'legacy-migration')")
    .all() as { artist_norm: string; genres_json: string; weight: number }[];
  for (const imp of importSignals) {
    baseArtists.set(imp.artist_norm, (baseArtists.get(imp.artist_norm) ?? 0) + imp.weight * 0.5);
    for (const g of parseStringArray(imp.genres_json)) {
      const gn = normalizeIdentity(g);
      if (gn) baseGenres.set(gn, (baseGenres.get(gn) ?? 0) + imp.weight * 0.4);
    }
  }

  const runningArtists = new Map(baseArtists);
  const runningGenres = new Map(baseGenres);
  const runningDescs = new Map<string, number>();

  interface TrainingExample {
    label: 1 | 0;
    fArtist: number;
    fGenre: number;
    fDesc: number;
    fQuality: number;
    fNeg: number;
    sources: string[];
    slotType: string | null;
    reasonTags: FeedbackReasonTag[];
  }

  const examples: TrainingExample[] = [];
  for (const r of activeRows) {
    if (r.reaction !== 'liked' && r.reaction !== 'disliked') continue;
    const label: 1 | 0 = r.reaction === 'liked' ? 1 : 0;
    const album = r.candidate_id ? albumsById.get(r.candidate_id) : undefined;
    const genres = parseStringArray(r.genres_json).length ? parseStringArray(r.genres_json) : (album?.genres ?? []);
    const descriptors = parseStringArray(r.descriptors_json).length
      ? parseStringArray(r.descriptors_json)
      : [
          ...new Set([
            ...(album?.descriptors ?? []),
            ...(album?.sources ?? []).flatMap((s) => s.descriptors ?? [])
          ])
        ];
    const reasonTags = parseStringArray(r.reason_tags_json) as FeedbackReasonTag[];
    const imp =
      (r.recommendation_set_id && r.candidate_id ? impByPair.get(`${r.recommendation_set_id}:${r.candidate_id}`) : undefined) ??
      (r.candidate_id ? latestImpByAlbum.get(r.candidate_id) : undefined);

    const sources = parseStringArray(r.source_tags_json).length
      ? parseStringArray(r.source_tags_json)
      : imp
        ? parseStringArray(imp.sources_json)
        : (album?.sources.filter((s) => s.status === 'ok').map((s) => s.source) ?? []);

    let fArtist = 0;
    let fGenre = 0;
    let fDesc = 0;
    let fQuality = albumQualityFeature(album);
    let fNeg = 0;

    if (imp) {
      fArtist = clip(imp.artist_score / 45, 0, 1);
      fGenre = clip(imp.genre_score / 35, 0, 1);
      fDesc = clip(imp.descriptor_score / 20, 0, 1);
      fQuality = clip(imp.quality_score / 15, 0, 1);
      fNeg = clip(imp.negative_penalty / 45, 0, 1);
    } else {
      const aVal = runningArtists.get(r.artist_norm) ?? 0;
      fArtist = aVal > 0 ? clip(aVal / 5, 0, 1) : 0;
      if (aVal < 0) fNeg += clip(Math.abs(aVal) / 5, 0, 0.5);

      let posG = 0;
      let negG = 0;
      for (const g of genres) {
        const gn = normalizeIdentity(g);
        const gv = gn ? (runningGenres.get(gn) ?? 0) : 0;
        if (gv > 0) posG += Math.min(gv, 3);
        else if (gv < 0) negG += Math.min(Math.abs(gv), 3);
      }
      fGenre = clip(posG / 5, 0, 1);
      fNeg += clip(negG / 5, 0, 0.5);

      let posD = 0;
      let negD = 0;
      for (const d of descriptors) {
        const dn = normalizeIdentity(d);
        const dv = dn ? (runningDescs.get(dn) ?? 0) : 0;
        if (dv > 0) posD += Math.min(dv, 3);
        else if (dv < 0) negD += Math.min(Math.abs(dv), 3);
      }
      fDesc = clip(posD / 4, 0, 1);
      fNeg = clip(fNeg + negD / 4, 0, 1);
    }

    examples.push({
      label,
      fArtist,
      fGenre,
      fDesc,
      fQuality,
      fNeg,
      sources,
      slotType: r.slot_type ?? imp?.slot_type ?? null,
      reasonTags
    });

    // Update chronological running evidence AFTER evaluating this example (leak-free).
    const delta = label === 1 ? 2.5 : -2.8;
    runningArtists.set(r.artist_norm, (runningArtists.get(r.artist_norm) ?? 0) + delta);
    for (const g of genres) {
      const gn = normalizeIdentity(g);
      if (gn) runningGenres.set(gn, (runningGenres.get(gn) ?? 0) + delta * 0.75);
    }
    for (const d of descriptors) {
      const dn = normalizeIdentity(d);
      if (dn) runningDescs.set(dn, (runningDescs.get(dn) ?? 0) + delta * 0.75);
    }
  }

  let weights: TasteModelWeights = {
    ...DEFAULT_TASTE_WEIGHTS,
    sourceTrust: {}
  };
  const activeAdaptiveWeights = explicitSampleCount >= 5;

  if (activeAdaptiveWeights) {
    let dArtist = 0;
    let dGenre = 0;
    let dDesc = 0;
    let dQuality = 0;
    let dNeg = 0;
    const trustMap: Record<string, number> = {};
    const lr = 0.14;
    const lambda = 0.25;

    for (let epoch = 0; epoch < 3; epoch++) {
      for (const ex of examples) {
        const wA = clip(DEFAULT_TASTE_WEIGHTS.wArtist + dArtist, 0.5, 1.8);
        const wG = clip(DEFAULT_TASTE_WEIGHTS.wGenre + dGenre, 0.5, 1.8);
        const wD = clip(DEFAULT_TASTE_WEIGHTS.wDescriptor + dDesc, 0.5, 1.8);
        const wQ = clip(DEFAULT_TASTE_WEIGHTS.wQuality + dQuality, 0.5, 1.8);
        const wN = clip(DEFAULT_TASTE_WEIGHTS.wNegativePenalty + dNeg, 0.6, 1.8);

        const logit =
          wA * ex.fArtist * 1.4 +
          wG * ex.fGenre * 1.3 +
          wD * ex.fDesc * 1.1 +
          wQ * (ex.fQuality - 0.5) * 0.9 -
          wN * ex.fNeg * 1.6;
        const pred = sigmoid(logit);
        const err = ex.label - pred;

        dArtist = clip(dArtist + lr * (err * ex.fArtist - lambda * dArtist), -0.5, 0.8);
        dGenre = clip(dGenre + lr * (err * ex.fGenre - lambda * dGenre), -0.5, 0.8);
        dDesc = clip(dDesc + lr * (err * ex.fDesc - lambda * dDesc), -0.4, 0.8);
        dQuality = clip(dQuality + lr * (err * (ex.fQuality - 0.5) - lambda * dQuality), -0.4, 0.6);

        // If user dislikes despite positive signals or marks specific reasons, reinforce negative penalty weight.
        const negGrad = err < 0 ? Math.abs(err) * (ex.fNeg + (ex.reasonTags.length ? 0.25 : 0.1)) : -err * ex.fNeg * 0.5;
        dNeg = clip(dNeg + lr * (negGrad - lambda * dNeg), -0.4, 0.8);

        for (const src of ex.sources) {
          const cur = trustMap[src] ?? 1.0;
          trustMap[src] = Number(clip(cur + 0.08 * (err - 0.35 * (cur - 1.0)), 0.65, 1.35).toFixed(3));
        }
      }
    }

    const exploreLabeled = examples.filter((e) => e.slotType === 'exploration');
    let explorationRatio = DEFAULT_TASTE_WEIGHTS.explorationRatio;
    if (exploreLabeled.length >= 4) {
      const expLikes = exploreLabeled.filter((e) => e.label === 1).length;
      const likeRate = expLikes / exploreLabeled.length;
      explorationRatio = Number(clip(0.28 + (likeRate - 0.4) * 0.3, 0.15, 0.4).toFixed(2));
    }

    weights = {
      wArtist: Number(clip(DEFAULT_TASTE_WEIGHTS.wArtist + dArtist, 0.5, 1.8).toFixed(3)),
      wGenre: Number(clip(DEFAULT_TASTE_WEIGHTS.wGenre + dGenre, 0.5, 1.8).toFixed(3)),
      wDescriptor: Number(clip(DEFAULT_TASTE_WEIGHTS.wDescriptor + dDesc, 0.5, 1.8).toFixed(3)),
      wQuality: Number(clip(DEFAULT_TASTE_WEIGHTS.wQuality + dQuality, 0.5, 1.8).toFixed(3)),
      wNegativePenalty: Number(clip(DEFAULT_TASTE_WEIGHTS.wNegativePenalty + dNeg, 0.6, 1.8).toFixed(3)),
      sourceTrust: trustMap,
      explorationRatio
    };
  }

  // Pairwise concordance hit-rate (ROC-AUC proxy on chronological labeled examples)
  let backtestHitRate: number | null = null;
  if (likedSamples >= 1 && dislikedSamples >= 1 && explicitSampleCount >= 4) {
    const scoreExample = (ex: TrainingExample) =>
      weights.wArtist * ex.fArtist * 45 +
      weights.wGenre * ex.fGenre * 35 +
      weights.wDescriptor * ex.fDesc * 20 +
      weights.wQuality * ex.fQuality * 15 -
      weights.wNegativePenalty * ex.fNeg * 45;
    const posScores = examples.filter((e) => e.label === 1).map(scoreExample);
    const negScores = examples.filter((e) => e.label === 0).map(scoreExample);
    let wins = 0;
    let total = 0;
    for (const ps of posScores) {
      for (const ns of negScores) {
        total++;
        if (ps > ns) wins += 1;
        else if (ps === ns) wins += 0.5;
      }
    }
    if (total > 0) backtestHitRate = Number((wins / total).toFixed(3));
  }

  const summary: TasteLearningSummary = {
    sampleCount: explicitSampleCount,
    likedSamples,
    dislikedSamples,
    skippedSamples,
    activeAdaptiveWeights,
    weights,
    backtestHitRate,
    updatedAt: now.toISOString(),
    manualOverrideCount
  };

  db.prepare(
    `INSERT INTO taste_model_state(id, payload_json, updated_at)
     VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at`
  ).run(JSON.stringify(summary), summary.updatedAt);

  return summary;
}
