import type { FeedbackQueueState, FeedbackReaction, TasteEvaluation } from '../../shared/personal.js';
import type { Album } from '../../shared/types.js';
import type { Store } from '../store.js';
import { computeAlbumFitScore, computeTasteData } from './profile.js';

/** Both outcomes need this many albums before the engines can be compared. */
export const MIN_OUTCOMES_PER_SIDE = 10;
const BOOTSTRAP_ROUNDS = 1000;
const LOWER_TAIL = 0.1;

interface PredictionRow {
  label: number;
  legacy_score: number;
  model_score: number;
}

function outcomeOf(queueState: FeedbackQueueState, reaction: FeedbackReaction | null): { outcome: string; label: 0 | 1 } | null {
  if (reaction === 'liked') return { outcome: 'liked', label: 1 };
  if (reaction === 'disliked') return { outcome: 'disliked', label: 0 };
  if (reaction === 'neutral') return { outcome: 'neutral', label: 0 };
  if (queueState === 'saved') return { outcome: 'saved', label: 1 };
  if (queueState === 'skipped') return { outcome: 'skipped', label: 0 };
  return null;
}

/**
 * Stores what both engines predicted before this feedback is learned. The first prediction
 * per album is kept; changing one's mind only updates the outcome, and undoing removes it.
 */
export function recordTastePrediction(
  store: Store, album: Album, queueState: FeedbackQueueState, reaction: FeedbackReaction | null, now = new Date()
): void {
  const db = store.database;
  if (queueState === 'unheard') {
    db.prepare('DELETE FROM taste_predictions WHERE album_id = ?').run(album.id);
    return;
  }
  const result = outcomeOf(queueState, reaction);
  if (!result) return;
  const existing = db.prepare('SELECT id FROM taste_predictions WHERE album_id = ?').get(album.id) as { id: number } | undefined;
  if (existing) {
    db.prepare('UPDATE taste_predictions SET outcome = ?, label = ? WHERE id = ?').run(result.outcome, result.label, existing.id);
    return;
  }
  const last = db.prepare(`
    SELECT weight FROM preference_signals
    WHERE candidate_id = ? AND source IN ('in-app', 'legacy-migration') ORDER BY rowid DESC LIMIT 1
  `).get(album.id) as { weight: number } | undefined;
  // Feedback given before predictions were recorded has already been learned.
  if (last && last.weight !== 0) return;

  const taste = computeTasteData(store, now);
  if (taste.profile.coldStart || !taste.model) return;
  const legacy = computeAlbumFitScore({ ...album, listeningStatus: undefined }, { ...taste, engine: 'legacy' }, { isSaved: false });
  db.prepare(`
    INSERT INTO taste_predictions(album_id, outcome, label, legacy_score, model_score, predicted_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(album.id, result.outcome, result.label, legacy.score, taste.model.score(album), now.toISOString());
}

/** Chance that a welcome album was scored above an unwelcome one; 0.5 equals guessing. */
export function orderingAccuracy(welcome: number[], unwelcome: number[]): number | null {
  if (!welcome.length || !unwelcome.length) return null;
  let wins = 0;
  for (const a of welcome) for (const b of unwelcome) wins += a > b ? 1 : a === b ? 0.5 : 0;
  return wins / (welcome.length * unwelcome.length);
}

function accuracies(rows: PredictionRow[]) {
  const pick = (label: number, field: 'legacy_score' | 'model_score') => rows.filter((row) => row.label === label).map((row) => row[field]);
  return {
    legacy: orderingAccuracy(pick(1, 'legacy_score'), pick(0, 'legacy_score')),
    model: orderingAccuracy(pick(1, 'model_score'), pick(0, 'model_score'))
  };
}

/** Lower bound of the model's advantage when the same outcomes are resampled. */
function advantageLowerBound(rows: PredictionRow[]): number {
  const welcome = rows.filter(({ label }) => label === 1);
  const unwelcome = rows.filter(({ label }) => label === 0);
  let seed = 20270102;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const resample = (source: PredictionRow[]) => source.map(() => source[Math.floor(random() * source.length)]!);
  const differences = Array.from({ length: BOOTSTRAP_ROUNDS }, () => {
    const { legacy, model } = accuracies([...resample(welcome), ...resample(unwelcome)]);
    return model! - legacy!;
  }).sort((a, b) => a - b);
  return differences[Math.floor(BOOTSTRAP_ROUNDS * LOWER_TAIL)]!;
}

const round = (value: number | null) => value === null ? null : Number(value.toFixed(3));
const evaluations = new WeakMap<Store, { key: string; value: TasteEvaluation }>();

/** Real accuracy of both engines on feedback neither had seen, and which one ranks albums now. */
export function readTasteEvaluation(store: Store): TasteEvaluation {
  const rows = store.database
    .prepare('SELECT label, legacy_score, model_score FROM taste_predictions ORDER BY id ASC')
    .all() as unknown as PredictionRow[];
  const key = JSON.stringify(rows);
  const cached = evaluations.get(store);
  if (cached?.key === key) return cached.value;

  const welcome = rows.filter(({ label }) => label === 1).length;
  const unwelcome = rows.length - welcome;
  const enough = welcome >= MIN_OUTCOMES_PER_SIDE && unwelcome >= MIN_OUTCOMES_PER_SIDE;
  const overall = accuracies(rows);
  const history: TasteEvaluation['history'] = [];
  rows.forEach((_, index) => {
    const { legacy, model } = accuracies(rows.slice(0, index + 1));
    if (legacy !== null && model !== null) history.push({ count: index + 1, legacy: round(legacy)!, model: round(model)! });
  });
  const value: TasteEvaluation = {
    engine: enough && advantageLowerBound(rows) > 0 ? 'model' : 'legacy',
    welcome,
    unwelcome,
    requiredPerSide: MIN_OUTCOMES_PER_SIDE,
    legacyAccuracy: round(overall.legacy),
    modelAccuracy: round(overall.model),
    history: history.slice(-40)
  };
  evaluations.set(store, { key, value });
  return value;
}
