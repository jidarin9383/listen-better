import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { recordAlbumFeedback } from '../server/personal/feedback.js';
import { generateRecommendations } from '../server/recommendations/ranker.js';
import { DB_FILENAME, Store } from '../server/store.js';
import { runPersonalFeedbackReplay } from '../scripts/replay-personal-feedback.js';
import type { Album } from '../shared/types.js';

const cutoff = new Date('2026-11-25T12:00:00Z');
const before = '2026-11-24T12:00:00.000Z';
const after = '2026-11-26T12:00:00.000Z';
const now = new Date('2026-11-28T12:00:00Z');

function seedSlate(store: Store) {
  const albums: Album[] = Array.from({ length: 10 }, (_, index) => ({
    id: `album-${index}`, artist: `Artist ${index}`, title: `Album ${index}`,
    releaseDate: '2026-11-20', format: 'LP', excluded: false, genres: ['Dream Pop'],
    sources: [
      { source: 'rym', status: 'ok', url: 'https://rateyourmusic.com/fixture', score: 3.85, scale: 5, votes: 2400, observedAt: before, collectionMethod: 'browser-capture' },
      { source: 'aoty', status: 'ok', url: 'https://www.albumoftheyear.org/fixture', score: 84, scale: 100, votes: 1800, observedAt: before, collectionMethod: 'browser-capture' }
    ]
  }));
  store.saveAlbums(albums);
  const set = generateRecommendations(store, { now: cutoff });
  expect(set.items.filter(({ slotType }) => slotType === 'preference')).toHaveLength(7);
  expect(set.items.filter(({ slotType }) => slotType === 'exploration')).toHaveLength(3);
  return set;
}

function addFeedback(store: Store, album: Album, reaction: 'liked' | 'disliked', at: string, setId?: string) {
  recordAlbumFeedback(store, album, reaction, reaction, 'replay-test', { recommendationSetId: setId });
  store.database.prepare('UPDATE preference_signals SET action_at = ?, observed_at = ? WHERE rowid = (SELECT max(rowid) FROM preference_signals)')
    .run(at, at);
}

it('trains strictly before exposure and reports observed 7+3 counts with post-exposure labels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-replay-cut-'));
  const store = new Store(dir);
  try {
    const set = seedSlate(store);
    const [first, second, third] = set.items.filter(({ slotType }) => slotType === 'preference');
    const exploration = set.items.find(({ slotType }) => slotType === 'exploration')!;
    const baseline = runPersonalFeedbackReplay(store, { now });
    expect(baseline.historical).toMatchObject({ coreCount: 7, explicitFeedback: 0, exploreCount: 3, newArtistHits: 3 });
    addFeedback(store, first!.album, 'disliked', after, set.id);
    addFeedback(store, second!.album, 'liked', after, set.id);
    addFeedback(store, third!.album, 'liked', '2026-11-29T12:00:00.000Z', set.id);
    addFeedback(store, exploration.album, 'liked', after, set.id);

    const report = runPersonalFeedbackReplay(store, { now });
    const counts = { coreCount: 7, explicitFeedback: 2, liked: 1, disliked: 1, unknown: 5, exploreCount: 3, newArtistHits: 3 };
    expect(report).toMatchObject({ explicitSampleCount: 3, sampleInsufficient: false, latest: counts, historical: counts });
    expect(report.historical.cuts).toMatchObject([{ setId: set.id, cutoff: cutoff.toISOString(), candidateCount: 10, ...counts }]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not count actions between generation and actual exposure as latest slate outcomes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-replay-exposed-'));
  const store = new Store(dir);
  try {
    const set = seedSlate(store);
    const first = set.items.find(({ slotType }) => slotType === 'preference')!;
    store.database.prepare('UPDATE recommendation_impressions SET shown_at = ? WHERE recommendation_set_id = ?')
      .run(after, set.id);
    addFeedback(store, first.album, 'liked', '2026-11-25T18:00:00.000Z', set.id);
    const report = runPersonalFeedbackReplay(store, { now });
    expect(report.historical.explicitFeedback).toBe(0);
    expect(report.latest).toMatchObject({ cutoff: after, explicitFeedback: 0, liked: 0, unknown: 7 });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('deduplicates repeated impressions in the same set and attributes each feedback once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-replay-dedup-'));
  const store = new Store(dir);
  try {
    const set = seedSlate(store);
    const [first, second] = set.items.filter(({ slotType }) => slotType === 'preference');
    const insertImp = store.database.prepare(`
      INSERT INTO recommendation_impressions(
        id, recommendation_set_id, album_id, slot_type, rank,
        artist_score, genre_score, descriptor_score, quality_score, negative_penalty,
        sources_json, shown_at
      ) VALUES (?, ?, ?, 'preference', 1, 0, 0, 0, 0, 0, '["rym","aoty"]', ?)
    `);
    insertImp.run(randomUUID(), set.id, first!.album.id, '2026-11-25T18:00:00.000Z');
    insertImp.run(randomUUID(), set.id, second!.album.id, '2026-11-26T18:00:00.000Z');

    // first: liked after both impressions -> counted once (1/1, not 2/2)
    addFeedback(store, first!.album, 'liked', after, set.id);
    // second: disliked between 1st and 2nd impression -> still matches 1st impression <= action_at
    addFeedback(store, second!.album, 'disliked', after, set.id);

    const report = runPersonalFeedbackReplay(store, { now });
    const expected = { coreCount: 7, explicitFeedback: 2, liked: 1, disliked: 1, unknown: 5, exploreCount: 3 };
    expect(report.latest).toMatchObject({ setId: set.id, cutoff: cutoff.toISOString(), ...expected });
    expect(report.historical).toMatchObject({ cutoffCount: 1, ...expected });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('runs the CLI with an active WAL without changing original database files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-replay-readonly-'));
  const store = new Store(dir);
  try {
    seedSlate(store);
    const path = join(dir, DB_FILENAME);
    const snapshot = () => ['', '-wal', '-shm'].map(suffix => {
      const file = path + suffix;
      return existsSync(file) ? { bytes: readFileSync(file), mtime: statSync(file).mtimeMs } : null;
    });
    const beforeFiles = snapshot();
    expect(beforeFiles[1]).not.toBeNull();
    const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/replay-personal-feedback.ts', '--db', path, '--json'], {
      encoding: 'utf8', timeout: 10_000
    });
    expect(run.status, run.stderr || String(run.error ?? '')).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ historical: { cutoffCount: 1, coreCount: 7, exploreCount: 3 } });
    const afterFiles = snapshot();
    for (const [index, file] of afterFiles.entries()) {
      expect(file?.bytes.equals(beforeFiles[index]!.bytes)).toBe(true);
      expect(file?.mtime).toBe(beforeFiles[index]!.mtime);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
