import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordAlbumFeedback } from '../server/personal/feedback.js';
import { resetTasteLearning } from '../server/personal/learning.js';
import { computeAlbumFitScore, computeTasteData } from '../server/personal/profile.js';
import { parseSimilarArtists, readSimilarArtists, refreshSimilarArtists } from '../server/personal/similar-artists.js';
import { MIN_OUTCOMES_PER_SIDE, orderingAccuracy, readTasteEvaluation } from '../server/personal/taste-eval.js';
import { TasteGp, unitVector, type TasteFeatures, type TasteObservation } from '../server/personal/taste-gp.js';
import { getTasteModel } from '../server/personal/taste-model.js';
import { albumId, decide, defaultSettings } from '../server/policy.js';
import { rankRecommendations, scoreEligibleCandidates } from '../server/recommendations/ranker.js';
import { Store } from '../server/store.js';
import type { Album } from '../shared/types.js';

const MBID = '8f6bd1e4-fbe1-4f50-aa9b-94c450ec0f11';
let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lb-taste-model-'));
  store = new Store(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function makeAlbum(artist: string, title: string, genres: string[], descriptors: string[] = []): Album {
  const now = new Date().toISOString();
  const id = albumId(artist, title);
  const source = { observedAt: now, status: 'ok' as const, collectionMethod: 'browser-capture' as const, descriptors };
  const album: Album = {
    id, artist, title, genres, descriptors, format: 'LP', excluded: false,
    releaseDate: new Date(Date.now() - 15 * 86_400_000).toISOString().slice(0, 10),
    sources: [
      { ...source, source: 'rym', score: 3.85, scale: 5, votes: 2200, url: `https://rateyourmusic.com/release/album/x/${id}/` },
      { ...source, source: 'aoty', score: 84, scale: 100, votes: 1600, url: `https://www.albumoftheyear.org/album/1-${id}.php` }
    ]
  };
  album.decision = decide(album, defaultSettings, now.slice(0, 10));
  return album;
}

function saveSimilar(artistNorm: string, similar: { norm: string; strength: number }[]): void {
  store.database.prepare("INSERT INTO artist_similarity VALUES (?, ?, NULL, 'ok', ?, ?)")
    .run(artistNorm, artistNorm, JSON.stringify(similar), new Date().toISOString());
}

function addPredictions(rows: { label: 0 | 1; legacy: number; model: number }[]): void {
  const insert = store.database.prepare(
    "INSERT INTO taste_predictions(album_id, outcome, label, legacy_score, model_score, predicted_at) VALUES (?, 'x', ?, ?, ?, ?)");
  rows.forEach((row, index) => insert.run(`p${index}`, row.label, row.legacy, row.model, new Date().toISOString()));
}

describe('preference model math', () => {
  const only = (space: keyof TasteFeatures, keys: string[]): TasteFeatures => ({
    artist: new Map(), genre: new Map(), sound: new Map(), [space]: unitVector(keys.map((key) => [key, 1] as const))
  });
  const observation = (key: string, target: number, features: TasteFeatures): TasteObservation =>
    ({ key, label: key, explicit: true, target, noise: 0.1, features });

  it('matches the closed form for one observation and leaves unrelated albums at the prior', () => {
    const gp = new TasteGp([observation('a', 1.5, only('genre', ['shoegaze']))]);
    expect(gp.mean(only('genre', ['shoegaze']))).toBeCloseTo(0.35 * 1.5 / (0.35 + 0.1), 10);
    expect(gp.predict(only('genre', ['shoegaze'])).variance).toBeCloseTo(0.35 - 0.35 ** 2 / 0.45, 10);
    expect(gp.predict(only('genre', ['techno']))).toEqual({ mean: 0, variance: expect.closeTo(0.35, 10) });
  });

  it('solves several correlated observations exactly', () => {
    const features = [only('genre', ['a', 'b']), only('genre', ['b', 'c']), only('genre', ['c'])];
    const gp = new TasteGp(features.map((entry, index) => observation(String(index), [1, -1, 0.5][index]!, entry)));
    // (K + noise) * alpha must reproduce the targets, so mean = target - noise * alpha.
    const alpha = features.map((entry, index) => ([1, -1, 0.5][index]! - gp.mean(entry)) / 0.1);
    const kernel = [[0.35, 0.175, 0], [0.175, 0.35, 0.35 / Math.SQRT2], [0, 0.35 / Math.SQRT2, 0.35]];
    kernel.forEach((row, index) => {
      expect(row.reduce((sum, value, column) => sum + value * alpha[column]!, 0)).toBeCloseTo(gp.mean(features[index]!), 8);
    });
  });
});

describe('learning from feedback', () => {
  const liked = makeAlbum('Seed Band', 'Seed', ['Shoegaze'], ['ethereal']);
  const near = makeAlbum('Near Band', 'Near', ['Shoegaze'], ['ethereal']);
  const far = makeAlbum('Far Band', 'Far', ['Techno'], ['mechanical']);

  it.each([
    ['liked', 'liked', 1], ['saved', undefined, 1], ['disliked', 'disliked', -1], ['skipped', undefined, -1]
  ] as const)('%s moves similar albums and leaves unrelated ones alone', (status, reaction, direction) => {
    store.saveAlbums([liked, near, far]);
    const before = getTasteModel(store);
    recordAlbumFeedback(store, liked, status, reaction);
    const after = getTasteModel(store);
    expect(Math.sign(after.score(near) - before.score(near))).toBe(direction);
    expect(after.score(far)).toBe(before.score(far));
  });

  it('explains a prediction with the album that caused it and never with the album itself', () => {
    store.saveAlbums([liked, near, far]);
    recordAlbumFeedback(store, liked, 'liked', 'liked');
    const model = getTasteModel(store);
    expect(model.reasons(near)).toEqual(['因为你喜欢《Seed》']);
    expect(model.reasons(liked)).toEqual([]);
    expect(model.reasons(far)).toEqual([]);
  });

  it('reaches albums with no shared genre through similar artists', () => {
    const neighbour = makeAlbum('Neighbour', 'Other', ['Techno']);
    store.saveAlbums([liked, neighbour, far]);
    recordAlbumFeedback(store, liked, 'liked', 'liked');
    expect(getTasteModel(store).score(neighbour)).toBe(50);
    saveSimilar('neighbour', [{ norm: 'seedband', strength: 1 }]);
    expect(getTasteModel(store).score(neighbour)).toBeGreaterThan(50);
  });

  it('limits a dislike to the stated reason', () => {
    const sameArtist = makeAlbum('Seed Band', 'Second', ['Techno']);
    store.saveAlbums([liked, near, sameArtist]);
    recordAlbumFeedback(store, liked, 'disliked', 'disliked', 'library-ui', { reasonTags: ['dislike_artist'] });
    const model = getTasteModel(store);
    expect(model.score(near)).toBe(50);
    expect(model.score(sameArtist)).toBeLessThan(50);
  });

  it('forgets undone feedback but keeps ratings when the old weights are reset', () => {
    store.saveAlbums([liked, near]);
    recordAlbumFeedback(store, liked, 'liked', 'liked');
    recordAlbumFeedback(store, liked, 'unheard');
    expect(getTasteModel(store).score(near)).toBe(50);
    recordAlbumFeedback(store, liked, 'liked', 'liked');
    expect(getTasteModel(store).score(near)).toBeGreaterThan(50);
    resetTasteLearning(store, new Date(Date.now() + 1000));
    expect(getTasteModel(store).score(near)).toBeGreaterThan(50);
  });

  it('treats albums recommended in two separate weeks without a response as weak negatives', () => {
    store.saveAlbums([liked, near]);
    const show = (at: string) => store.database.prepare(`
      INSERT INTO recommendation_impressions(id, recommendation_set_id, album_id, slot_type, rank, shown_at) VALUES (?, 's', ?, 'preference', 1, ?)
    `).run(at, liked.id, at);
    show('2026-12-01T00:00:00Z');
    show('2026-12-02T00:00:00Z');
    expect(getTasteModel(store).samples.ignored).toBe(0);
    show('2026-12-09T00:00:00Z');
    const model = getTasteModel(store);
    expect(model.samples.ignored).toBe(1);
    expect(model.score(near)).toBeLessThan(50);
    recordAlbumFeedback(store, liked, 'liked', 'liked');
    expect(getTasteModel(store).samples).toMatchObject({ ignored: 0, explicit: 1 });
  });
});

describe('predict first, then learn', () => {
  const seed = makeAlbum('Seed Band', 'Seed', ['Shoegaze']);
  const next = makeAlbum('Next Band', 'Next', ['Shoegaze']);
  const predictions = () => store.database.prepare('SELECT album_id, outcome, label, model_score FROM taste_predictions ORDER BY id').all();

  it('logs the score from before the feedback, keeps it when the user changes their mind, and drops it on undo', () => {
    store.saveAlbums([seed, next]);
    recordAlbumFeedback(store, seed, 'liked', 'liked');
    // Nothing was known yet, so there was no prediction to judge.
    expect(predictions()).toEqual([]);
    const expected = getTasteModel(store).score(next);
    recordAlbumFeedback(store, next, 'saved');
    expect(predictions()).toEqual([{ album_id: next.id, outcome: 'saved', label: 1, model_score: expected }]);
    recordAlbumFeedback(store, next, 'disliked', 'disliked');
    expect(predictions()).toEqual([{ album_id: next.id, outcome: 'disliked', label: 0, model_score: expected }]);
    recordAlbumFeedback(store, next, 'unheard');
    expect(predictions()).toEqual([]);
    // Feedback that predates the log was already learned and cannot be judged fairly.
    recordAlbumFeedback(store, seed, 'disliked', 'disliked');
    expect(predictions()).toEqual([]);
  });

  it('keeps the current engine until the model wins on enough real outcomes', () => {
    const won = (count: number) => Array.from({ length: count }, (_, index) => [
      { label: 1 as const, legacy: 40 + index % 3, model: 80 }, { label: 0 as const, legacy: 40 + index % 3, model: 20 }
    ]).flat();
    expect(readTasteEvaluation(store)).toMatchObject({ engine: 'legacy', legacyAccuracy: null, modelAccuracy: null, history: [] });
    addPredictions(won(MIN_OUTCOMES_PER_SIDE - 1));
    expect(readTasteEvaluation(store)).toMatchObject({ engine: 'legacy', modelAccuracy: 1, legacyAccuracy: 0.5 });
    addPredictions(won(1));
    expect(readTasteEvaluation(store)).toMatchObject({ engine: 'model', welcome: MIN_OUTCOMES_PER_SIDE, unwelcome: MIN_OUTCOMES_PER_SIDE });
    store.database.exec('DELETE FROM taste_predictions');
    addPredictions(won(MIN_OUTCOMES_PER_SIDE).map((row) => ({ ...row, legacy: row.model })));
    expect(readTasteEvaluation(store).engine).toBe('legacy');
  });

  it('only changes album scores after the switch and shows the other prediction alongside before it', () => {
    store.saveAlbums([seed, next]);
    recordAlbumFeedback(store, seed, 'liked', 'liked');
    const taste = computeTasteData(store);
    expect(taste.engine).toBe('legacy');
    const shadow = computeAlbumFitScore(next, taste);
    expect(shadow).toMatchObject({ modelScore: taste.model!.score(next), modelReasons: ['因为你喜欢《Seed》'] });
    expect(shadow.score).toBe(computeAlbumFitScore(next, { ...taste, model: undefined }).score);
    const switched = { ...taste, engine: 'model' as const };
    expect(computeAlbumFitScore(next, switched).score).toBe(taste.model!.score(next));
    expect(scoreEligibleCandidates(store, switched).find(({ album }) => album.id === next.id)?.modelReasons).toEqual(['因为你喜欢《Seed》']);
  });

  it('counts ties as half when measuring ordering accuracy', () => {
    expect(orderingAccuracy([3, 1], [1])).toBe(0.75);
    expect(orderingAccuracy([], [1])).toBeNull();
  });

  it('puts the album the model is least sure about into the exploration slot', () => {
    store.saveAlbums([
      makeAlbum('Known', 'K', ['Shoegaze']), makeAlbum('Familiar', 'F', ['Shoegaze']), makeAlbum('Unknown', 'U', ['Zeuhl'])
    ]);
    recordAlbumFeedback(store, makeAlbum('Known', 'K', ['Shoegaze']), 'liked', 'liked');
    const taste = computeTasteData(store);
    const set = rankRecommendations(store, taste, new Date(), { preferenceSlots: 0, explorationSlots: 1 });
    expect(set.items.map(({ album }) => album.artist)).toEqual(['Unknown']);
  });
});

describe('similar artists', () => {
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const options = (fetchImpl: typeof fetch) => ({ fetchImpl, skipDns: true, delayMs: 0 });

  it('scales neighbours against the strongest one and ignores malformed entries', () => {
    expect(parseSimilarArtists([{ name: 'Massive Attack', score: 100 }, { name: 'Björk', score: 25 }, { name: 'Bad' }, null]))
      .toEqual([{ norm: 'massiveattack', strength: 1 }, { norm: 'bjork', strength: 0.5 }]);
    expect(parseSimilarArtists({ error: 'x' })).toEqual([]);
  });

  it('looks an artist up once, caches the neighbours and sends only the public artist name', async () => {
    store.saveAlbums([makeAlbum('Portishead / Guest', 'Third', ['Trip Hop']), makeAlbum('Various Artists', 'Mix', [])]);
    const fetchImpl = vi.fn<typeof fetch>(async (input) => String(input).includes('musicbrainz.org')
      ? json({ artists: [{ id: MBID, name: 'Portishead', score: 100 }] })
      : json([{ name: 'Massive Attack', score: 9 }]));
    expect(await refreshSimilarArtists(store, options(fetchImpl))).toEqual({ looked: 1, resolved: 1, failed: 0 });
    expect(readSimilarArtists(store).get('portishead')).toEqual([{ norm: 'massiveattack', strength: 1 }]);
    expect(fetchImpl.mock.calls.map(([url]) => new URL(String(url)).host)).toEqual(['musicbrainz.org', 'labs.api.listenbrainz.org']);
    expect(await refreshSimilarArtists(store, options(fetchImpl))).toEqual({ looked: 0, resolved: 0, failed: 0 });
  });

  it('does not guess between two artists with the same name', async () => {
    store.saveAlbums([makeAlbum('Fine', 'Album', [])]);
    const fetchImpl = vi.fn<typeof fetch>(async () => json({ artists: [{ id: MBID, name: 'Fine', score: 100 }, { id: MBID.replace('8', '9'), name: 'Fine', score: 98 }] }));
    expect(await refreshSimilarArtists(store, options(fetchImpl))).toMatchObject({ resolved: 0, failed: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps cached neighbours when a later refresh fails, and retries the next day', async () => {
    store.saveAlbums([makeAlbum('Portishead', 'Third', [])]);
    saveSimilar('portishead', [{ norm: 'massiveattack', strength: 1 }]);
    const fail = vi.fn<typeof fetch>(async () => json({}, 503));
    const later = new Date(Date.now() + 61 * 86_400_000);
    expect(await refreshSimilarArtists(store, { ...options(fail), now: later })).toMatchObject({ looked: 1, failed: 1 });
    expect(readSimilarArtists(store).get('portishead')).toHaveLength(1);
    expect(await refreshSimilarArtists(store, { ...options(fail), now: later })).toMatchObject({ looked: 0 });
    expect(await refreshSimilarArtists(store, { ...options(fail), now: new Date(later.getTime() + 25 * 3_600_000) })).toMatchObject({ looked: 1 });
  });

  it('asks MusicBrainz again while it is busy, and gives up after six tries', async () => {
    store.saveAlbums([makeAlbum('Portishead', 'Third', [])]);
    let busy = 5;
    const fetchImpl = vi.fn<typeof fetch>(async (input) => !String(input).includes('musicbrainz.org')
      ? json([{ name: 'Massive Attack', score: 9 }])
      : busy-- > 0 ? json({}, 503) : json({ artists: [{ id: MBID, name: 'Portishead', score: 100 }] }));
    expect(await refreshSimilarArtists(store, options(fetchImpl))).toEqual({ looked: 1, resolved: 1, failed: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(7);

    store.saveAlbums([makeAlbum('Tricky', 'Maxinquaye', [])]);
    const down = vi.fn<typeof fetch>(async () => json({}, 503));
    expect(await refreshSimilarArtists(store, options(down))).toEqual({ looked: 1, resolved: 0, failed: 1 });
    expect(down).toHaveBeenCalledTimes(6);
  });

  it('does not repeat other errors or wait out a long Retry-After', async () => {
    for (const [artist, response] of [
      ['Portishead', () => json({}, 400)],
      ['Tricky', () => new Response(null, { status: 503, headers: { 'retry-after': '3600' } })]
    ] as const) {
      store.saveAlbums([makeAlbum(artist, 'Album', [])]);
      const fetchImpl = vi.fn<typeof fetch>(async () => response());
      expect(await refreshSimilarArtists(store, options(fetchImpl))).toMatchObject({ looked: 1, failed: 1 });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it('stops retrying on shutdown and leaves the artist due', async () => {
    store.saveAlbums([makeAlbum('Portishead', 'Third', [])]);
    let stopped = false;
    const fetchImpl = vi.fn<typeof fetch>(async () => { stopped = true; return json({}, 503); });
    expect(await refreshSimilarArtists(store, { ...options(fetchImpl), isStopped: () => stopped })).toMatchObject({ resolved: 0, failed: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(store.database.prepare('SELECT count(*) AS n FROM artist_similarity').get()).toEqual({ n: 0 });
  });

  it('stops between lookups on shutdown', async () => {
    store.saveAlbums([makeAlbum('Portishead', 'Third', [])]);
    const fetchImpl = vi.fn<typeof fetch>();
    expect(await refreshSimilarArtists(store, { ...options(fetchImpl), isStopped: () => true })).toMatchObject({ looked: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
