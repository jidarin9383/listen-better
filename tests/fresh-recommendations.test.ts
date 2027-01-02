import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { maintainWeeklyRecommendations } from '../server/ai/curator.js';
import { dedupeCollaborativeAlbums } from '../server/capture.js';
import { recordAlbumFeedback } from '../server/personal/feedback.js';
import { computeTasteData } from '../server/personal/profile.js';
import { dismissAlbums, undoDismissal } from '../server/recommendations/dismiss.js';
import {
  generateRecommendations, listRecommendationSets, listUpcomingAlbums, listUpNext, replaceSeenPicks, scoreDiscoveryCandidates
} from '../server/recommendations/ranker.js';
import { markAlbumsSeen, readSeenBeforeToday } from '../server/recommendations/seen.js';
import { Store } from '../server/store.js';
import type { Album, Observation } from '../shared/types.js';
import { decide } from '../server/policy.js';

let dir: string;
let store: Store;
const now = new Date();
const today = now.toISOString().slice(0, 10);
const released = new Date(now.getTime() - 20 * 86_400_000).toISOString().slice(0, 10);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lb-fresh-'));
  store = new Store(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const observe = (source: string, score: number | null, extra: Partial<Observation> = {}): Observation => ({
  source, score, scale: source === 'rym' ? 5 : source === 'aoty' ? 100 : 10, votes: 900, status: 'ok',
  url: `https://example.com/${source}`, observedAt: now.toISOString(), ...extra
} as Observation);

/** Admitted: two sources agree that the album is good. */
function admitted(name: string, extra: Partial<Album> = {}): Album {
  return {
    id: name, artist: `Artist ${name}`, title: `Album ${name}`, releaseDate: released, format: 'LP',
    genres: ['Indie Rock'], excluded: false, sources: [observe('rym', 3.9), observe('aoty', 86)], ...extra
  };
}
/** Praised by a single source, so it waits in the discovery pool. */
const praised = (name: string, extra: Partial<Album> = {}) => admitted(name, { sources: [observe('pitchfork', 7.6)], ...extra });

function save(albums: Album[]): void {
  store.saveAlbums(albums.map((album) => ({ ...album, decision: decide(album, store.settings(), today) })));
}
const picks = () => listRecommendationSets(store, 1)[0]!.items.map(({ album }) => album.id);
const upNext = () => listUpNext(store, computeTasteData(store), listRecommendationSets(store, 1)[0]).map(({ album }) => album.id);
const status = (id: string) => store.albums().find((album) => album.id === id)?.listeningStatus ?? 'unheard';

describe('not interested', () => {
  it('puts a new album in the same place, never offers the old one again, and can be taken back', () => {
    save(Array.from({ length: 14 }, (_, i) => admitted(`s${i}`)));
    generateRecommendations(store);
    const before = picks();
    expect(before).toHaveLength(10);

    const { changed, undoToken, set } = dismissAlbums(store, [before[3]!], 'not_interested');
    expect(changed.map(({ id }) => id)).toEqual([before[3]]);
    const after = picks();
    expect(set!.items.map(({ album }) => album.id)).toEqual(after);
    expect(after.toSpliced(3, 1)).toEqual(before.toSpliced(3, 1));
    expect(before).not.toContain(after[3]);
    expect(upNext()).not.toContain(before[3]);
    expect(generateRecommendations(store).items.map(({ album }) => album.id)).not.toContain(before[3]);

    // A newer set has been made since, so undoing only makes the album available again.
    expect(undoDismissal(store, undoToken!)!.changed.map(({ id }) => id)).toEqual([before[3]]);
    expect(status(before[3]!)).toBe('unheard');
    expect(undoDismissal(store, undoToken!)).toBeNull();
  });

  it('restores the page exactly when it is undone straight away', () => {
    save(Array.from({ length: 14 }, (_, i) => admitted(`s${i}`)));
    generateRecommendations(store);
    const before = picks();
    const { undoToken } = dismissAlbums(store, before, 'new_page');
    expect(picks()).not.toEqual(before);
    expect(undoDismissal(store, undoToken!)!.set!.items.map(({ album }) => album.id)).toEqual(before);
    expect(before.map(status)).toEqual(before.map(() => 'unheard'));
  });
});

it('teaches a clear dislike only when the album had been heard', () => {
  save([admitted('heard', { listeningStatus: 'listened' }), admitted('loved', { listeningStatus: 'liked' }), admitted('unheard'), admitted('saved', { listeningStatus: 'saved' })]);
  const { undoToken } = dismissAlbums(store, ['heard', 'loved', 'unheard', 'saved'], 'not_interested');
  const taught = store.database.prepare(
    "SELECT candidate_id AS id, reaction, weight FROM preference_signals WHERE context = 'not-interested' ORDER BY candidate_id"
  ).all();
  expect(taught).toEqual([
    { id: 'heard', reaction: 'disliked', weight: -2.8 },
    { id: 'loved', reaction: 'disliked', weight: -2.8 },
    { id: 'saved', reaction: null, weight: -0.25 },
    { id: 'unheard', reaction: null, weight: -0.25 }
  ]);
  expect(['heard', 'loved', 'unheard', 'saved'].map(status)).toEqual(['disliked', 'disliked', 'skipped', 'skipped']);
  undoDismissal(store, undoToken!);
  expect(['heard', 'loved', 'unheard', 'saved'].map(status)).toEqual(['listened', 'liked', 'unheard', 'saved']);
});

describe('albums looked at without an answer', () => {
  const tomorrow = new Date(now.getTime() + 86_400_000);

  it('stay for the day and make room for new ones the next day, without counting as an answer', () => {
    save(Array.from({ length: 20 }, (_, i) => admitted(`s${i}`)));
    generateRecommendations(store);
    const first = picks();
    const looked = first.slice(0, 4);
    markAlbumsSeen(store, [...looked, 'no-such-album'], now);

    replaceSeenPicks(store, now);
    expect(picks()).toEqual(first);

    replaceSeenPicks(store, tomorrow);
    expect(readSeenBeforeToday(store, tomorrow)).toEqual(new Set(looked));
    const next = picks();
    expect(next).toHaveLength(10);
    expect(next.slice(4)).toEqual(first.slice(4));
    expect(next.filter((id) => looked.includes(id))).toEqual([]);
    expect(looked.map(status)).toEqual(looked.map(() => 'unheard'));
    expect(listUpcomingAlbums(store, tomorrow).filter(({ id }) => looked.includes(id))).toEqual([]);
  });

  it('do not come back once everything has been looked at', () => {
    save(Array.from({ length: 5 }, (_, i) => admitted(`s${i}`)));
    generateRecommendations(store);
    markAlbumsSeen(store, picks(), now);
    replaceSeenPicks(store, tomorrow);
    expect(picks()).toEqual([]);
    save([...store.albums(), admitted('late')]);
    return maintainWeeklyRecommendations(store, { now: tomorrow }, {} as never).then(() => expect(picks()).toEqual(['late']));
  });

  it('keep the day they were first seen, and a late evening belongs to the day before', () => {
    save([admitted('a')]);
    store.saveSettings({ ...store.settings(), schedule: { ...store.settings().schedule, timezone: 'Asia/Shanghai' } });
    markAlbumsSeen(store, ['a'], new Date('2027-01-02T15:00:00Z')); // 23:00
    markAlbumsSeen(store, ['a'], new Date('2027-01-03T05:00:00Z'));
    expect(readSeenBeforeToday(store, new Date('2027-01-02T17:30:00Z')).size).toBe(0); // 01:30
    expect(readSeenBeforeToday(store, new Date('2027-01-02T21:00:00Z')).size).toBe(1); // 05:00
  });
});

it('fills the gap with an album from outside the page, while there is one', () => {
  save(Array.from({ length: 20 }, (_, i) => admitted(`s${i}`)));
  generateRecommendations(store);
  const [before, below] = [picks(), upNext()];
  expect(below).toHaveLength(6);
  dismissAlbums(store, [before[0]!], 'not_interested');
  expect([...before, ...below]).not.toContain(picks()[0]);
  expect(upNext()).toEqual(below);
});

describe('a new page', () => {
  it('keeps offering unseen albums without a single repeat until none are left', async () => {
    save([
      ...Array.from({ length: 12 }, (_, i) => admitted(`s${i}`)),
      ...Array.from({ length: 25 }, (_, i) => praised(`d${i}`))
    ]);
    generateRecommendations(store);
    const seen: string[] = [];
    for (let page = 0; page < 10 && (picks().length || upNext().length); page++) {
      const shown = [...picks(), ...upNext()];
      expect(new Set(shown).size).toBe(shown.length);
      expect(shown.filter((id) => seen.includes(id))).toEqual([]);
      if (!page) expect(shown.slice(0, 12).every((id) => id.startsWith('s'))).toBe(true);
      seen.push(...shown);
      dismissAlbums(store, shown, 'new_page');
      // The background upkeep after every change must not bring anything back either.
      await maintainWeeklyRecommendations(store, {}, { checkConnection: async () => ({ ok: false, message: '' }), completeJson: async () => { throw new Error('unused'); } } as never);
    }
    expect(new Set(seen).size).toBe(37);

    save([...store.albums(), admitted('late')]);
    await maintainWeeklyRecommendations(store, {}, {} as never);
    expect(picks()).toEqual(['late']);
  });

  it('leaves answers alone, moves answered albums out, and teaches almost nothing', () => {
    save(Array.from({ length: 24 }, (_, i) => admitted(`s${i}`)));
    generateRecommendations(store);
    const [liked, saved, ...rest] = picks();
    for (const [id, value] of [[liked!, 'liked'], [saved!, 'saved']] as const) {
      store.setUserAlbumState(id, { listeningStatus: value }, (album) => recordAlbumFeedback(store, album, value));
    }
    const before = computeTasteData(store);
    const { changed } = dismissAlbums(store, [liked!, saved!, ...rest], 'new_page');
    expect(changed.map(({ id }) => id).sort()).toEqual([...rest].sort());
    expect([status(liked!), status(saved!)]).toEqual(['liked', 'saved']);
    expect(picks().filter((id) => [liked, saved, ...rest].includes(id))).toEqual([]);

    const rows = store.database.prepare("SELECT weight FROM preference_signals WHERE context = 'passed-page'").all() as { weight: number }[];
    expect(rows).toHaveLength(8);
    expect(rows.every(({ weight }) => weight === 0)).toBe(true);
    expect(store.database.prepare("SELECT count(*) AS n FROM taste_predictions WHERE outcome = 'skipped'").get()).toEqual({ n: 0 });
    expect(computeTasteData(store).learning.skippedSamples).toBe(before.learning.skippedSamples);
  });
});

it('fills in from the discovery pool only with new albums that were praised', () => {
  const listing = { score: null, editorialPick: true, scale: 10 } as const;
  save([
    praised('good'),
    praised('pick', { sources: [observe('bandcamp_daily', null, { ...listing, url: 'https://daily.bandcamp.com/album-of-the-day/pick' })] }),
    praised('article', { sources: [observe('bandcamp_daily', null, { ...listing, url: 'https://daily.bandcamp.com/lists/some-list' })] }),
    praised('weak', { sources: [observe('pitchfork', 7.1)] }),
    praised('mixed', { sources: [observe('pitchfork', 7.9), observe('aoty', 60, { votes: 5 })] }),
    praised('undated', { releaseDate: '' }),
    praised('reissue', { title: 'Classic (10th Anniversary Edition)' }),
    praised('compilation', { artist: 'Various Artists' }),
    praised('heard', { listeningStatus: 'listened' }),
    praised('heard-twin', { artist: 'Artist heard', title: 'Same record, other name' })
  ]);
  const found = scoreDiscoveryCandidates(store, computeTasteData(store)).map(({ album }) => album.id);
  expect(found.sort()).toEqual(['good', 'pick']);

  const { items } = generateRecommendations(store);
  expect(items.map(({ album, discovery, slotType }) => [album.id, discovery, slotType]).sort())
    .toEqual([['good', true, 'exploration'], ['pick', true, 'exploration']]);
  // The reason says why the album is here; the thin evidence comes second.
  const reasons = items.find(({ album }) => album.id === 'good')!.reasons;
  expect(reasons[0]).toMatch(/^(?:契合你偏爱的|拓展尝试|新专探索之选)/);
  expect(reasons[1]).toBe('评价较少：Pitchfork 7.6');
  expect(store.albums().find(({ id }) => id === 'good')!.decision!.status).toBe('pending');
});

it('offers albums left unanswered in two earlier weeks only after everything new', () => {
  save([...Array.from({ length: 4 }, (_, i) => admitted(`old${i}`, { sources: [observe('rym', 4.4), observe('aoty', 95)] })), admitted('new'), praised('found')]);
  const insert = store.database.prepare(`
    INSERT INTO recommendation_impressions(id, recommendation_set_id, album_id, slot_type, rank, artist_score, genre_score,
      descriptor_score, quality_score, negative_penalty, sources_json, shown_at)
    VALUES (?, 's', ?, 'preference', 1, 0, 0, 0, 0, 0, '[]', ?)
  `);
  for (let i = 0; i < 4; i++) for (const days of [10, 20]) {
    insert.run(`${i}-${days}`, `old${i}`, new Date(now.getTime() - days * 86_400_000).toISOString());
  }
  return maintainWeeklyRecommendations(store, { preferenceSlots: 2, explorationSlots: 1 }, {} as never).then((set) => {
    expect(set.items.map(({ album }) => album.id).slice().sort()).toEqual(expect.arrayContaining(['found', 'new']));
    expect(set.items).toHaveLength(3);
  });
});

it('serves dismissing and undoing over the API, only to a signed-in user', async () => {
  save(Array.from({ length: 14 }, (_, i) => admitted(`s${i}`)));
  generateRecommendations(store);
  const first = picks()[0]!;
  const app = await createApp({ dataDir: dir, scheduler: false });
  try {
    const post = (path: string, payload: object, cookie = '') =>
      app.inject({ method: 'POST', url: `/api/recommendations/${path}`, payload, headers: { cookie } });
    const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'test-only-password' } });
    const cookie = setup.headers['set-cookie'] as string;
    const body = { albumIds: [first], reason: 'not_interested' };
    expect((await post('dismiss', body)).statusCode).toBe(401);
    expect((await post('dismiss', { albumIds: [], reason: 'not_interested' }, cookie)).statusCode).toBe(400);

    const overview = (await app.inject({ url: '/api/personal/overview', headers: { cookie } })).json();
    expect(overview.upNext).toHaveLength(4);
    const done = (await post('dismiss', body, cookie)).json();
    expect(done.albums).toMatchObject([{ id: first, listeningStatus: 'skipped' }]);
    expect(done.recommendation.items.map(({ album }: { album: Album }) => album.id)).not.toContain(first);
    expect(done.upNext).toHaveLength(3);
    expect((await post('dismiss/undo', { undoToken: 'stale' }, cookie)).statusCode).toBe(409);
    const undone = (await post('dismiss/undo', { undoToken: done.undoToken }, cookie)).json();
    expect(undone.recommendation.items[0].album.id).toBe(first);

    const seen = (albumIds: string[], as = cookie) =>
      app.inject({ method: 'POST', url: '/api/albums/seen', payload: { albumIds }, headers: { cookie: as } });
    expect((await seen([first], '')).statusCode).toBe(401);
    expect((await seen([])).statusCode).toBe(400);
    expect((await seen([first])).json()).toEqual({ ok: true });
    store.setValue('albums-seen', JSON.stringify({ [first]: '2020-01-01' }));
    const library = (await app.inject({ url: '/api/albums', headers: { cookie } })).json() as Album[];
    expect(library.filter(({ seenBefore }) => seenBefore).map(({ id }) => id)).toEqual([first]);
    const later = (await app.inject({ url: '/api/personal/overview', headers: { cookie } })).json();
    expect(later.recommendations[0].items.map(({ album }: { album: Album }) => album.id)).not.toContain(first);
  } finally {
    await app.close();
  }
});

describe('one album listed twice', () => {
  const page = 'https://rateyourmusic.com/release/album/nova-blue/mountain/';
  const rym = { sources: [observe('rym', 3.9, { url: page })] };
  const mountain = admitted('a', { artist: 'Nova / Blue', title: 'Mountain', sources: [...rym.sources, observe('aoty', 86)] });
  const twin = admitted('b', { ...rym, artist: 'Nova', title: 'Mountain By Nova & Blue', format: 'Unknown' });

  it('becomes one when both records point to the same page, and keeps the answer given on either', () => {
    for (const given of ['skipped', 'liked'] as const) {
      const { albums, mergedCount } = dedupeCollaborativeAlbums([{ ...mountain, listeningStatus: 'unheard' }, { ...twin, listeningStatus: given }]);
      expect(mergedCount).toBe(1);
      expect(albums).toEqual([expect.objectContaining({ id: 'a', title: 'Mountain', listeningStatus: given })]);
    }
    expect(dedupeCollaborativeAlbums([{ ...mountain, listeningStatus: 'liked' }, twin]).albums[0]!.listeningStatus).toBe('liked');
  });

  it('stays two for another artist, another page or another edition', () => {
    for (const other of [
      { artist: 'Someone Else' }, { format: 'EP' as const },
      { sources: [observe('rym', 3.9, { url: 'https://rateyourmusic.com/release/album/nova/other/' })] }
    ]) expect(dedupeCollaborativeAlbums([mountain, { ...twin, ...other }]).mergedCount).toBe(0);
    // A list page is shared by many albums.
    for (const url of ['https://rateyourmusic.com/charts/top/album/2026/', 'https://pitchfork.com/reviews/albums/?page=2']) {
      const listed = { sources: [observe('rym', 3.9, { url })] };
      expect(dedupeCollaborativeAlbums([{ ...mountain, ...listed }, { ...twin, ...listed }]).mergedCount).toBe(0);
    }
  });

  it('is cleaned up once when the app starts', async () => {
    save([mountain, twin, admitted('c')]);
    await (await createApp({ dataDir: dir, scheduler: false })).close();
    expect(store.albums().map(({ id }) => id).sort()).toEqual(['a', 'c']);
  });
});

it('does not take "Various Artists" for an artist the user likes', () => {
  const compilation = (name: string, artist: string, extra: Partial<Album> = {}) =>
    admitted(name, { artist, genres: [`Genre ${name}`], ...extra });
  save([compilation('liked', 'Various Artists'), compilation('liked-zh', '群星'), compilation('next', 'Various Artists'), compilation('next-zh', '群星'),
    admitted('fan', { genres: ['Genre fan'] }), admitted('fan2', { artist: 'Artist fan', genres: ['Genre fan2'] })]);
  for (const id of ['liked', 'liked-zh', 'fan']) {
    store.setUserAlbumState(id, { listeningStatus: 'liked' }, (album) => recordAlbumFeedback(store, album, 'liked'));
  }

  const taste = computeTasteData(store);
  expect([...taste.artistScoreMap.keys()]).toEqual(['artistfan']);
  const reasons = Object.fromEntries(generateRecommendations(store).items.map(({ album, reasons }) => [album.id, reasons.join()]));
  expect(reasons.fan2).toContain('常听 Artist fan');
  for (const id of ['next', 'next-zh']) {
    expect(reasons[id]).toBeTruthy();
    expect(reasons[id]).not.toMatch(/常听|Various|群星/);
  }
});
