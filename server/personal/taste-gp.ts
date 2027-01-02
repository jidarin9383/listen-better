/**
 * Gaussian-process preference model. Every piece of feedback is an observation that moves
 * the predicted preference of similar albums in proportion to how similar they are.
 */
export type SparseVector = ReadonlyMap<string, number>;

export interface TasteFeatures {
  artist: SparseVector;
  genre: SparseVector;
  sound: SparseVector;
}

export interface TasteObservation {
  /** Stable key; one observation per album or library artist. */
  key: string;
  label: string;
  explicit: boolean;
  target: number;
  noise: number;
  features: TasteFeatures;
}

export interface TasteInfluence {
  key: string;
  label: string;
  explicit: boolean;
  value: number;
}

export interface TastePrediction {
  mean: number;
  variance: number;
}

const SPACES = ['artist', 'genre', 'sound'] as const;
export const KERNEL_WEIGHTS: Record<(typeof SPACES)[number], number> = { artist: 0.5, genre: 0.35, sound: 0.15 };

export function unitVector(entries: Iterable<readonly [string, number]>): SparseVector {
  const vector = new Map<string, number>();
  for (const [key, value] of entries) {
    if (key && Number.isFinite(value) && value > 0) vector.set(key, Math.max(vector.get(key) ?? 0, value));
  }
  let norm = 0;
  for (const value of vector.values()) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm > 0) for (const [key, value] of vector) vector.set(key, value / norm);
  return vector;
}

function dot(a: SparseVector, b: SparseVector): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let sum = 0;
  for (const [key, value] of small) sum += value * (large.get(key) ?? 0);
  return sum;
}

export function tasteSimilarity(a: TasteFeatures, b: TasteFeatures): number {
  return SPACES.reduce((sum, space) => sum + KERNEL_WEIGHTS[space] * dot(a[space], b[space]), 0);
}

export class TasteGp {
  private readonly size: number;
  /** Row-major lower Cholesky factor of K + noise. */
  private readonly factor: Float64Array;
  private readonly alpha: Float64Array;
  private readonly postings = SPACES.map(() => new Map<string, { index: number; value: number }[]>());

  constructor(readonly observations: readonly TasteObservation[]) {
    const n = observations.length;
    this.size = n;
    observations.forEach(({ features }, index) => {
      SPACES.forEach((space, s) => {
        for (const [key, value] of features[space]) {
          const list = this.postings[s]!.get(key);
          if (list) list.push({ index, value });
          else this.postings[s]!.set(key, [{ index, value }]);
        }
      });
    });

    const factor = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
      const row = this.similarities(observations[i]!.features);
      for (let j = 0; j <= i; j++) factor[i * n + j] = row[j]!;
      factor[i * n + i]! += Math.max(1e-4, observations[i]!.noise);
    }
    for (let i = 0; i < n; i++) {
      for (let j = 0; j <= i; j++) {
        let sum = factor[i * n + j]!;
        for (let k = 0; k < j; k++) sum -= factor[i * n + k]! * factor[j * n + k]!;
        factor[i * n + j] = i === j ? Math.sqrt(Math.max(sum, 1e-9)) : sum / factor[j * n + j]!;
      }
    }
    this.factor = factor;

    const alpha = this.forward(Float64Array.from(observations, ({ target }) => target));
    for (let i = n - 1; i >= 0; i--) {
      let sum = alpha[i]!;
      for (let k = i + 1; k < n; k++) sum -= factor[k * n + i]! * alpha[k]!;
      alpha[i] = sum / factor[i * n + i]!;
    }
    this.alpha = alpha;
  }

  private similarities(features: TasteFeatures): Float64Array {
    const out = new Float64Array(this.size);
    SPACES.forEach((space, s) => {
      for (const [key, value] of features[space]) {
        for (const posting of this.postings[s]!.get(key) ?? []) {
          out[posting.index]! += KERNEL_WEIGHTS[space] * value * posting.value;
        }
      }
    });
    return out;
  }

  private forward(values: Float64Array): Float64Array {
    const n = this.size;
    for (let i = 0; i < n; i++) {
      let sum = values[i]!;
      for (let k = 0; k < i; k++) sum -= this.factor[i * n + k]! * values[k]!;
      values[i] = sum / this.factor[i * n + i]!;
    }
    return values;
  }

  mean(features: TasteFeatures): number {
    const row = this.similarities(features);
    let mean = 0;
    for (let i = 0; i < this.size; i++) mean += row[i]! * this.alpha[i]!;
    return mean;
  }

  predict(features: TasteFeatures): TastePrediction {
    const row = this.similarities(features);
    let mean = 0;
    for (let i = 0; i < this.size; i++) mean += row[i]! * this.alpha[i]!;
    const solved = this.forward(row);
    let explained = 0;
    for (const value of solved) explained += value * value;
    return { mean, variance: Math.max(0, tasteSimilarity(features, features) - explained) };
  }

  /** Observations that moved this prediction most, strongest first. */
  influences(features: TasteFeatures, limit = 3): TasteInfluence[] {
    const row = this.similarities(features);
    return this.observations
      .map(({ key, label, explicit }, index) => ({ key, label, explicit, value: row[index]! * this.alpha[index]! }))
      .filter(({ value }) => Math.abs(value) > 0.01)
      .sort((a, b) => Math.abs(b.value) - Math.abs(a.value) || a.key.localeCompare(b.key))
      .slice(0, limit);
  }
}
