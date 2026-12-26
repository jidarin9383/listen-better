import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { NeteaseClient } from '../server/netease.js';
import { recordAlbumFeedback } from '../server/personal/feedback.js';
import { getNeteaseSyncStatus, readNeteaseListenedAlbumIds, syncNeteaseTaste } from '../server/personal/netease-sync.js';
import { computeTasteData } from '../server/personal/profile.js';
import { scoreEligibleCandidates } from '../server/recommendations/ranker.js';
import { Store } from '../server/store.js';
import type { Album } from '../shared/types.js';

const baseline = '2026-12-01T12:00:00.000Z';
const nextDay = '2026-12-02T12:00:00.000Z';
const privateMarker = 'synthetic-private-cli-marker';

// Response envelopes and row fields follow ncm_sanitized_fixtures.json.
// Identities, playback times and counts are synthetic so snapshots are reproducible.
const artist = { originalId: 71, name: 'Night Atlas' };
const release = { originalId: 81, id: 'ENC_ALBUM', name: 'Glass Lake' };
const song = (originalId: number, name: string) => ({
  originalId, id: `ENC_SONG_${originalId}`, name, duration: 217543,
  liked: false, artists: [artist], album: release
});
const lead = song(91, 'Lead Track');
const second = song(92, 'Second Track');
const historyEntry = (time: string) => ({
  playTime: Date.parse(time),
  record: { ...release, genre: 'Rock', language: '英语,纯音乐', publishTime: 1792684800000, artists: [artist] }
});
const rank = (playCount: number, track = lead) => ({ playCount, score: 100, song: track });
const candidate: Album = {
  id: 'candidate', title: release.name, artist: artist.name, releaseDate: '2026-11-25',
  genres: [], format: 'LP', excluded: false, sources: []
};

function makeTransport(dataDir: string) {
  const snapshot = {
    loggedIn: true,
    favorites: [] as ReturnType<typeof song>[],
    albumHistory: [] as ReturnType<typeof historyEntry>[],
    songHistory: [] as ReturnType<typeof song>[],
    allTime: [] as ReturnType<typeof rank>[],
    weekly: [] as ReturnType<typeof rank>[],
    favoriteId: 'ENC_FAVORITE_INITIAL',
    broken: new Set<string>()
  };
  const ok = (data: unknown) => ({ code: 200, data });
  const command = vi.fn(async (args: readonly string[]) => {
    const operation = args.slice(0, 2).join(' ');
    const flag = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    if (snapshot.broken.has(operation)) throw new Error(privateMarker);
    switch (operation) {
      case 'login --check':
        return { success: snapshot.loggedIn, message: privateMarker };
      case 'user favorite':
        return ok({ originalId: 6083488, id: snapshot.favoriteId, name: '我喜欢的音乐',
          trackCount: snapshot.favorites.length, specialType: 5 });
      case 'playlist tracks': {
        const offset = Number(flag('--offset'));
        const limit = Number(flag('--limit'));
        if (flag('--playlistId') !== snapshot.favoriteId || !Number.isInteger(offset) || limit <= 0) {
          throw new Error('Invalid test transport pagination');
        }
        return ok(snapshot.favorites.slice(offset, offset + limit));
      }
      case 'user album-history':
        return ok({ records: snapshot.albumHistory });
      case 'user history':
        return ok({ songListVo: snapshot.songHistory });
      case 'user listen-ranking':
        if (flag('--type') === '0') return ok(snapshot.allTime);
        if (flag('--type') === '1') return ok(snapshot.weekly);
        throw new Error('Missing ranking type');
      default:
        throw new Error('Unexpected CLI command');
    }
  });
  return { snapshot, client: new NeteaseClient(dataDir, { command }), command };
}

let dir: string;
let store: Store;
let transport: ReturnType<typeof makeTransport>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'listen-better-netease-sync-'));
  store = new Store(dir);
  transport = makeTransport(dir);
});
afterEach(async () => {
  await transport.client.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const sync = (time = baseline) => syncNeteaseTaste(store, transport.client, { now: new Date(time) });
const signals = () => store.database.prepare(`
  SELECT entity_type, title, candidate_id, action_at, context, weight, queue_state, reaction
  FROM preference_signals WHERE source = 'netease_sync' ORDER BY rowid
`).all();
const plays = () => store.database.prepare(`
  SELECT track, album, played_at, timestamp_precision FROM listening_events WHERE source = 'netease_sync'
`).all();
function showCandidate(time: string) {
  store.database.prepare(`
    INSERT INTO recommendation_impressions (id, recommendation_set_id, album_id, slot_type, rank, shown_at)
    VALUES ('impression', 'set', ?, 'preference', 1, ?)
  `).run(candidate.id, time);
}

describe('NetEase native transport', () => {
  it('resolves the current encrypted playlist ID for every paginated pull', async () => {
    const { snapshot, client, command } = transport;
    snapshot.favorites = Array.from({ length: 203 }, (_, index) => song(1000 + index, `Track ${index}`));
    for (const id of ['ENC_FAVORITE_FIRST', 'ENC_FAVORITE_CHANGED']) {
      snapshot.favoriteId = id;
      command.mockClear();
      expect((await client.favoriteTracks()).tracks).toEqual(snapshot.favorites);
      const calls = command.mock.calls.map(([args]) => args);
      expect(calls.map(args => args.slice(0, 2).join(' '))).toEqual([
        'user favorite', 'playlist tracks', 'playlist tracks'
      ]);
      expect(calls.slice(1).map(args => args.slice(2, 8))).toEqual([
        ['--playlistId', id, '--limit', '200', '--offset', '0'],
        ['--playlistId', id, '--limit', '200', '--offset', '200']
      ]);
    }
  });
});

describe('NetEase taste sync', () => {
  it('deduplicates all four streams, baselines historical evidence and replays with zero new rows', async () => {
    store.saveAlbums([candidate]);
    showCandidate('2026-11-28T12:00:00.000Z');
    const { snapshot, command } = transport;
    const playedAt = '2026-11-30T12:00:00.000Z';
    snapshot.albumHistory = [historyEntry(playedAt), historyEntry(playedAt)];
    snapshot.songHistory = [lead, lead];
    snapshot.favorites = [{ ...lead, liked: true }];
    snapshot.allTime = [rank(9)];
    snapshot.weekly = [rank(3)];
    expect(await sync()).toMatchObject({
      baselineEstablishedAt: baseline, newEventsAdded: 1, newSignalsAdded: 3,
      newConversions: 0, uniqueMatched: 1, streamWarnings: []
    });
    expect(command.mock.calls.map(([args]) => args.slice(0, 2).join(' '))).toEqual([
      'login --check', 'user favorite', 'playlist tracks', 'user album-history',
      'user history', 'user listen-ranking', 'user listen-ranking'
    ]);
    expect(command.mock.calls.slice(-2).map(([args]) => args.slice(2, 4))).toEqual([
      ['--type', '0'], ['--type', '1']
    ]);
    expect(plays()).toEqual([{ track: '', album: release.name, played_at: playedAt, timestamp_precision: 'exact' }]);
    expect(signals().map(({ context, action_at }) => [context, action_at])).toEqual([
      ['exposure', null], ['positive_multi_track', playedAt], ['positive_favorite', null]
    ]);
    const rows = signals();
    expect(await sync(nextDay)).toMatchObject({
      baselineEstablishedAt: baseline, newEventsAdded: 0, newSignalsAdded: 0, newConversions: 0
    });
    expect(signals()).toEqual(rows);
    expect(plays()).toHaveLength(1);
  });

  it('degrades one failed source and baselines old history when that source recovers', async () => {
    const { snapshot } = transport;
    store.saveAlbums([candidate]);
    showCandidate('2026-11-28T12:00:00.000Z');
    snapshot.broken.add('user album-history');
    snapshot.songHistory = [lead];
    expect(await sync()).toMatchObject({
      newEventsAdded: 0, newSignalsAdded: 1, newConversions: 0,
      streamWarnings: [expect.stringContaining('album_history')]
    });
    snapshot.broken.clear();
    snapshot.albumHistory = [historyEntry('2026-11-30T12:00:00.000Z')];
    expect(await sync(nextDay)).toMatchObject({ newEventsAdded: 1, newConversions: 0, streamWarnings: [] });
  });

  it('leaves ambiguous releases unmatched even when the evidence is positive', async () => {
    store.saveAlbums([candidate, { ...candidate, id: 'deluxe', title: 'Glass Lake (Deluxe Edition)' }]);
    transport.snapshot.favorites = [{ ...lead, liked: true }];
    expect(await sync()).toMatchObject({ uniqueMatched: 0, ambiguous: 1 });
    expect(signals()).toHaveLength(2);
    expect(signals().map(row => row.candidate_id)).toEqual([null, null]);
    expect(getNeteaseSyncStatus(store).attributions).toMatchObject([{ candidateId: null, evidence: 'positive_favorite' }]);
  });

  it('records a newly seen single track as exposure only and never turns absence into negative feedback', async () => {
    store.saveAlbums([candidate]);
    showCandidate('2026-11-30T12:00:00.000Z');
    await sync();
    transport.snapshot.songHistory = [lead];
    expect(await sync(nextDay)).toMatchObject({ newEventsAdded: 0, newSignalsAdded: 1, newConversions: 0 });
    expect(signals()).toEqual([expect.objectContaining({
      entity_type: 'track', context: 'exposure', action_at: null, queue_state: null, reaction: null
    })]);
    expect(store.albums()[0]?.listeningStatus).toBeUndefined();
    expect(computeTasteData(store).candidateStates.get(candidate.id)).toBeUndefined();
    transport.snapshot.songHistory = [];
    expect(await sync('2026-12-03T12:00:00Z')).toMatchObject({ newSignalsAdded: 0, newConversions: 0 });
    expect(signals().every(row => Number(row.weight) >= 0)).toBe(true);
  });

  it.each(['in-app', 'legacy-migration'])('preserves explicit %s feedback during positive sync', async source => {
    const disliked = { ...candidate, listeningStatus: 'disliked' as const };
    store.saveAlbums([disliked]);
    recordAlbumFeedback(store, disliked, 'disliked');
    if (source === 'legacy-migration') {
      store.database.prepare("UPDATE preference_signals SET source = 'legacy-migration' WHERE source = 'in-app'").run();
    }
    const explicit = store.database.prepare('SELECT * FROM preference_signals WHERE source = ?');
    const before = explicit.all(source);
    transport.snapshot.favorites = [{ ...lead, liked: true }];
    await sync();
    expect(explicit.all(source)).toEqual(before);
    expect(computeTasteData(store).candidateStates.get(candidate.id)).toMatchObject({ queueState: 'skipped', reaction: 'disliked' });
    expect(store.albums()[0]?.listeningStatus).toBe('disliked');
    expect(signals().every(row => Number(row.weight) >= 0)).toBe(true);
  });

  it('grades exposure, multi-track coverage, favorites and dated cross-day replay', async () => {
    const qualified: Album = { ...candidate, sources: [{
      source: 'rym', status: 'ok', score: 4.2, scale: 5, votes: 5000,
      url: 'https://rateyourmusic.com/release/album/night-atlas/glass-lake/',
      observedAt: baseline
    }] };
    store.saveAlbums([qualified]);
    const eligibleIds = () => {
      const now = new Date(nextDay);
      return scoreEligibleCandidates(store, computeTasteData(store, now), now).map(({ album }) => album.id);
    };
    expect(readNeteaseListenedAlbumIds(store).size).toBe(0);
    showCandidate('2026-11-30T15:00:00.000Z');
    const { snapshot } = transport;
    snapshot.songHistory = [lead];
    await sync();
    const evidence = () => getNeteaseSyncStatus(store).attributions[0]?.evidence;
    expect(evidence()).toBe('exposure');
    expect(eligibleIds()).toContain(candidate.id);

    snapshot.songHistory = [lead, second];
    expect(await sync('2026-12-01T13:00:00Z')).toMatchObject({ newConversions: 1 });
    expect(evidence()).toBe('positive_multi_track');
    expect(readNeteaseListenedAlbumIds(store)).toEqual(new Set([candidate.id]));
    expect(eligibleIds()).not.toContain(candidate.id);

    snapshot.favorites = [{ ...second, liked: true }];
    expect(await sync('2026-12-01T14:00:00Z')).toMatchObject({ newConversions: 0 });
    expect(evidence()).toBe('positive_favorite');
    expect(readNeteaseListenedAlbumIds(store)).toEqual(new Set([candidate.id]));
    expect(eligibleIds()).not.toContain(candidate.id);

    snapshot.albumHistory = [historyEntry('2026-12-01T14:30:00Z')];
    expect(await sync('2026-12-01T15:00:00Z')).toMatchObject({ newEventsAdded: 1, newConversions: 0 });
    snapshot.albumHistory.push(historyEntry('2026-12-02T10:00:00Z'));
    expect(await sync(nextDay)).toMatchObject({ newEventsAdded: 1, newConversions: 0 });
    expect(evidence()).toBe('positive_cross_day_replay');
    expect(readNeteaseListenedAlbumIds(store)).toEqual(new Set([candidate.id]));
    expect(eligibleIds()).not.toContain(candidate.id);
    recordAlbumFeedback(store, qualified, 'saved');
    expect(eligibleIds()).toContain(candidate.id);
    const weights = new Map(signals().map(row => [row.context, Number(row.weight)]));
    expect(weights.get('exposure')).toBeLessThan(weights.get('positive_multi_track')!);
    expect(weights.get('positive_multi_track')).toBeLessThan(weights.get('positive_favorite')!);
    expect(weights.get('positive_favorite')).toBeLessThan(weights.get('positive_cross_day_replay')!);
  });

  it('counts new conversions only after the earliest actual recommendation delivery when present', async () => {
    store.saveAlbums([candidate]);
    showCandidate('2026-11-30T15:00:00.000Z');
    const delivery = store.database.prepare(`
      INSERT INTO telegram_deliveries (id, album_id, chat_id, kind, delivered_at)
      VALUES (?, ?, 'chat', ?, ?)
    `);
    delivery.run('alert', candidate.id, 'challenge_alert', '2026-12-01T10:00:00.000Z');
    delivery.run('manual', candidate.id, 'manual_pick', '2026-12-02T15:00:00.000Z');
    delivery.run('instant', candidate.id, 'instant_pick', '2026-12-02T17:00:00.000Z');
    await sync();
    transport.snapshot.albumHistory = [historyEntry('2026-12-02T10:00:00Z')];
    expect(await sync(nextDay)).toMatchObject({ newConversions: 0 });
    transport.snapshot.albumHistory.push(historyEntry('2026-12-02T16:00:00Z'));
    expect(await sync('2026-12-02T16:30:00Z')).toMatchObject({ newConversions: 1 });
  });

  it('recognizes cross-day replay when both exact plays arrive in one post-baseline pull', async () => {
    store.saveAlbums([candidate]);
    showCandidate('2026-12-01T12:30:00.000Z');
    await sync();
    transport.snapshot.albumHistory = [
      historyEntry('2026-12-02T11:00:00Z'),
      historyEntry('2026-12-01T13:00:00Z')
    ];
    expect(await sync(nextDay)).toMatchObject({ newEventsAdded: 2, newConversions: 1 });
    expect(getNeteaseSyncStatus(store).attributions[0]?.evidence).toBe('positive_cross_day_replay');
  });

  it('does not attribute a same-day ranking increase to cross-day replay', async () => {
    store.saveAlbums([candidate]);
    showCandidate('2026-12-01T12:15:00.000Z');
    transport.snapshot.allTime = [rank(4)];
    await sync();
    transport.snapshot.allTime = [rank(5)];
    await sync('2026-12-01T13:00:00Z');
    expect(getNeteaseSyncStatus(store).attributions[0]?.evidence).toBe('exposure');
    expect(signals().map(row => row.context)).toEqual(['exposure']);
  });

  it('keeps first exposure to a second undated track at the multi-track evidence level', async () => {
    store.saveAlbums([candidate]);
    transport.snapshot.songHistory = [lead];
    await sync();
    transport.snapshot.songHistory = [lead, second];
    await sync(nextDay);
    expect(getNeteaseSyncStatus(store).attributions[0]?.evidence).toBe('positive_multi_track');
  });

  it('does not attribute the same undated song to replay when it reappears in a rolling snapshot', async () => {
    store.saveAlbums([candidate]);
    showCandidate('2026-12-01T13:00:00.000Z');
    transport.snapshot.songHistory = [lead];
    await sync();
    transport.snapshot.songHistory = [];
    await sync(nextDay);
    transport.snapshot.songHistory = [lead];
    expect(await sync('2026-12-03T12:00:00Z')).toMatchObject({ newSignalsAdded: 0, newConversions: 0 });
    expect(getNeteaseSyncStatus(store).attributions[0]?.evidence).toBe('exposure');
  });

  it('does not reset weekly replay evidence after a one-day absence', async () => {
    store.saveAlbums([candidate]);
    showCandidate('2026-12-01T13:00:00.000Z');
    const { snapshot } = transport;
    snapshot.weekly = [rank(3)];
    await sync();
    await sync('2026-12-08T12:00:00.000Z');

    snapshot.weekly = [];
    await sync('2026-12-09T12:00:00.000Z');
    snapshot.weekly = [rank(3)];
    expect(await sync('2026-12-10T12:00:00.000Z')).toMatchObject({
      newSignalsAdded: 0,
      newConversions: 0
    });
    expect(getNeteaseSyncStatus(store).attributions[0]?.evidence).toBe('exposure');
  });

  it('ignores weekly 3->2->3 oscillations under stagnant all-time or 7-day high-water mark, and captures replay after >7d weekly expiry', async () => {
    const weeklyRelease = { originalId: 82, id: 'ENC_WEEKLY_ALBUM', name: 'Silver Harbor' };
    const weeklySong = { ...song(93, 'Harbor Light'), album: weeklyRelease };
    const weeklyCandidate: Album = { ...candidate, id: 'weekly-candidate', title: weeklyRelease.name };
    store.saveAlbums([candidate, weeklyCandidate]);
    showCandidate('2026-11-30T12:00:00.000Z');
    store.database.prepare(`
      INSERT INTO recommendation_impressions (id, recommendation_set_id, album_id, slot_type, rank, shown_at)
      VALUES ('impression-weekly', 'set', ?, 'preference', 2, ?)
    `).run(weeklyCandidate.id, '2026-11-30T12:00:00.000Z');

    const { snapshot } = transport;
    snapshot.allTime = [rank(10, lead)];
    snapshot.weekly = [rank(3, lead), rank(3, weeklySong)];
    expect(await sync('2026-12-01T12:00:00.000Z')).toMatchObject({ newSignalsAdded: 2, newConversions: 0 });

    snapshot.allTime = [rank(10, lead)];
    snapshot.weekly = [rank(2, lead), rank(2, weeklySong)];
    expect(await sync('2026-12-02T12:00:00.000Z')).toMatchObject({ newSignalsAdded: 0, newConversions: 0 });

    snapshot.allTime = [rank(10, lead)];
    snapshot.weekly = [rank(3, lead), rank(3, weeklySong)];
    expect(await sync('2026-12-03T12:00:00.000Z')).toMatchObject({ newSignalsAdded: 0, newConversions: 0 });
    expect(signals().some(row => row.context === 'positive_cross_day_replay')).toBe(false);
    expect(getNeteaseSyncStatus(store).attributions).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidateId: candidate.id, evidence: 'exposure' }),
      expect.objectContaining({ candidateId: weeklyCandidate.id, evidence: 'exposure' })
    ]));

    // Eight days after weeklySong's last appearance, it is absent and resets to zero.
    snapshot.allTime = [rank(10, lead)];
    snapshot.weekly = [rank(2, lead)];
    expect(await sync('2026-12-11T12:00:00.000Z')).toMatchObject({ newSignalsAdded: 0, newConversions: 0 });

    // Next day: lead weekly rises 2->3 while all-time stays 10 (still suppressed); weeklySong replays after reset (captured).
    snapshot.allTime = [rank(10, lead)];
    snapshot.weekly = [rank(3, lead), rank(1, weeklySong)];
    expect(await sync('2026-12-12T12:00:00.000Z')).toMatchObject({ newSignalsAdded: 1, newConversions: 1 });
    expect(signals().filter(row => row.context === 'positive_cross_day_replay')).toEqual([
      expect.objectContaining({ candidate_id: weeklyCandidate.id, title: weeklyRelease.name })
    ]);
    expect(getNeteaseSyncStatus(store).attributions).toEqual(expect.arrayContaining([
      expect.objectContaining({ candidateId: candidate.id, evidence: 'exposure' }),
      expect.objectContaining({ candidateId: weeklyCandidate.id, evidence: 'positive_cross_day_replay' })
    ]));
  });
});

describe('NetEase sync HTTP contract', () => {
  it('authenticates, returns consistent status and overview, and sanitizes partial and total failures', async () => {
    const { snapshot, client } = transport;
    const app = await createApp({ dataDir: dir, scheduler: false, netease: client });
    const start = '/api/personal/netease/sync';
    const status = '/api/personal/netease/sync-status';
    const overview = '/api/personal/overview';
    try {
      expect((await app.inject({ url: status })).statusCode).toBe(401);
      expect((await app.inject({ method: 'POST', url: start })).statusCode).toBe(401);
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'test-only-sync-password' } });
      expect(setup.statusCode).toBe(200);
      const headers = { cookie: String(setup.headers['set-cookie']).split(';')[0]! };
      const initial = await app.inject({ url: status, headers });
      expect(initial.statusCode).toBe(200);
      expect(initial.json()).toEqual({
        baselineEstablishedAt: null, lastSyncAt: null, attributions: [], lastSummary: null
      });
      const post = () => app.inject({ method: 'POST', url: start, headers });
      snapshot.loggedIn = false;
      const unauthorized = await post();
      expect(unauthorized.statusCode).toBe(400);
      expect(unauthorized.body).not.toContain(privateMarker);

      snapshot.loggedIn = true;
      snapshot.songHistory = [lead];
      snapshot.broken.add('user album-history');
      const response = await post();
      expect(response.statusCode).toBe(200);
      const payload = response.json();
      expect(payload.sync).toMatchObject({ newSignalsAdded: 1, streamWarnings: [expect.stringContaining('album_history')] });
      const [latest, personal] = await Promise.all([
        app.inject({ url: status, headers }), app.inject({ url: overview, headers })
      ]);
      expect(latest.statusCode).toBe(200);
      expect(personal.statusCode).toBe(200);
      expect(latest.json()).toEqual(payload.overview.neteaseSync);
      expect(personal.json().neteaseSync).toEqual(latest.json());
      expect(latest.json().lastSummary).toEqual(payload.sync);
      for (const result of [response, latest, personal]) {
        expect(result.body).not.toContain(privateMarker);
        expect(result.body).not.toContain(snapshot.favoriteId);
        expect(result.body).not.toContain(lead.id);
      }

      snapshot.broken = new Set(['user favorite', 'user album-history', 'user history', 'user listen-ranking']);
      const failure = await post();
      expect(failure.statusCode).toBe(503);
      expect(failure.json().streamWarnings).toHaveLength(5);
      expect(failure.body).not.toContain(privateMarker);
      expect((await app.inject({ url: status, headers })).json()).toEqual(latest.json());
    } finally {
      await app.close();
    }
  });
});
