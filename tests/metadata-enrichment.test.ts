import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { autoCorroborateAlbums } from '../server/personal/corroborate.js';
import { decide } from '../server/policy.js';
import { Store } from '../server/store.js';
import type { Album } from '../shared/types.js';

const now = new Date('2026-12-01T00:00:00Z');
const week = 7 * 86_400_000;
const mbid = '01234567-89ab-cdef-0123-456789abcdef';
const key = 'test-only-lastfm-key';
const album = (overrides: Partial<Album> = {}): Album => ({
  id: 'album', title: 'A Record', artist: 'A Band', releaseDate: '2026-11-15',
  format: 'LP', genres: [], sources: [], excluded: false, ...overrides
});
const direct = album({
  sources: [{
    source: 'listenbrainz', url: `https://musicbrainz.org/release-group/${mbid}`,
    score: null, scale: 0, votes: null, observedAt: now.toISOString(), status: 'ok'
  }]
});
const group = (overrides: Record<string, unknown> = {}) => ({
  id: mbid, title: direct.title, score: 85, 'artist-credit': [{ name: direct.artist }],
  'primary-type': 'Album', 'first-release-date': direct.releaseDate,
  genres: [{ name: 'dream pop', count: 2 }], ...overrides
});

let dir: string;
let store: Store;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'listen-better-metadata-'));
  store = new Store(dir);
  vi.stubEnv('LASTFM_API_KEY', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const run = (fetchImpl: typeof fetch, options: Parameters<typeof autoCorroborateAlbums>[1] = {}) =>
  autoCorroborateAlbums(store, {
    now, fetchImpl, maxCatalogLookups: 0, maxWikidataUrls: 0,
    maxMusicBrainzLookups: 15, musicBrainzDelayMs: 0, maxLastfmLookups: 15, lastfmDelayMs: 0,
    ...options
  });
const cache = () => store.database.prepare(
  'SELECT cache_key, status, payload_json, updated_at FROM catalog_cache ORDER BY cache_key'
).all();

describe('MusicBrainz release groups', () => {
  it('uses the ListenBrainz MBID, fills metadata, and caches for exactly seven days', async () => {
    store.saveAlbums([album({ ...direct, releaseDate: '', format: 'Unknown' })]);
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json(group()));
    await run(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(`https://musicbrainz.org/ws/2/release-group/${mbid}?inc=genres+tags&fmt=json`);
    expect(new Headers(init?.headers).get('User-Agent')).toMatch(/^ListenBetter\/.+https:\/\/github\.com\//);
    expect(store.albums()[0]).toMatchObject({ releaseDate: direct.releaseDate, format: 'LP', genres: ['Dream Pop'] });
    expect(cache()).toMatchObject([{ cache_key: 'mb_rg:album', status: 'ok' }]);
    await run(fetchMock, { now: new Date(+now + week - 1) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await run(fetchMock, { now: new Date(+now + week) });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('searches quoted Lucene phrases, rejects low scores, Singles and wrong artists, and fetches missing tags', async () => {
    const title = 'Question: "Rain" + \\ [Night]?';
    store.saveAlbums([album({ title, format: 'Unknown' })]);
    const match = group({ title, 'primary-type': 'EP', genres: [] });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ 'release-groups': [
        { ...match, score: 84, 'primary-type': 'Album', 'secondary-types': ['Live'] },
        { ...match, score: 99, 'primary-type': 'Single' },
        { ...match, score: 99, 'artist-credit': [{ name: 'Other Band' }], 'secondary-types': ['Live'] },
        match
      ] }))
      .mockResolvedValueOnce(Response.json(group()));
    await run(fetchMock);
    const search = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(search.searchParams.get('query')).toBe(String.raw`releasegroup:"Question: \"Rain\" + \\ [Night]?" AND artist:"A Band"`);
    expect(new URL(String(fetchMock.mock.calls[1]?.[0])).pathname).toContain(mbid);
    expect(store.albums()[0]).toMatchObject({ format: 'EP', genres: ['Dream Pop'] });
  });

  it('rejects search candidates with missing, non-numeric, or non-finite scores', async () => {
    store.saveAlbums([album()]);
    const matches = [undefined, null, '99', {}].map((score) => group({
      score, 'secondary-types': ['Live']
    }));
    const nonFinite = JSON.stringify(group({ score: 'positive-infinity', 'secondary-types': ['Live'] }))
      .replace('"positive-infinity"', '1e999');
    await run(async () => new Response(
      `{"release-groups":[${[...matches.map((match) => JSON.stringify(match)), nonFinite].join(',')}]}`
    ));
    expect(store.albums()[0]?.format).toBe('LP');
  });

  it.each([
    ['2026-05-18', 'Reissue'], ['2026-05-19', 'LP'],
    ['2026-04', 'Reissue'], ['2026-05', 'LP'], ['2025', 'Reissue'], ['2026', 'LP']
  ] as const)('uses conservative bounds for %s', async (firstReleaseDate, format) => {
    store.saveAlbums([direct]);
    await run(async () => Response.json(group({ 'first-release-date': firstReleaseDate })));
    const enriched = store.albums()[0]!;
    expect(enriched.format).toBe(format);
    expect(decide(enriched, store.settings(), '2026-12-01').status).toBe(format === 'Reissue' ? 'format_conflict' : 'pending');
  });

  it.each(['Compilation', 'Live', 'Remix', 'Soundtrack'])('excludes %s releases', async (secondaryType) => {
    store.saveAlbums([direct]);
    await run(async () => Response.json(group({ 'secondary-types': [secondaryType] })));
    expect(store.albums()[0]).toMatchObject({ format: 'Reissue', decision: { status: 'format_conflict' } });
  });

  it('filters and deduplicates tags while preserving precise RYM and AOTY metadata', async () => {
    const sources = (['rym', 'aoty'] as const).map((source) => ({
      source, score: 4, scale: 5, votes: 500, url: `https://example.test/${source}`,
      observedAt: now.toISOString(), status: 'ok' as const, descriptors: ['lush']
    }));
    store.saveAlbums([album({ sources, genres: ['Art Pop'], descriptors: ['ethereal'] })]);
    const tags = ['  DREAM   POP ', 'Dream Pop', '2026', 'seen live', 'A Band', 'A Record', 'lush'];
    await run(async () => Response.json({ 'release-groups': [
      group({ tags: tags.map((name) => ({ name, count: 3 })) })
    ] }));
    const enriched = store.albums()[0]!;
    expect(enriched.genres).toContain('Art Pop');
    expect(enriched.descriptors).toEqual(['ethereal', 'dream pop']);
    expect(enriched.sources.map((source) => source.descriptors)).toEqual([['lush'], ['lush']]);
    expect(cache()[0]?.payload_json).not.toMatch(/seen live|2026"[,\]]|a band|a record/);
  });

  it.each(['HTTP 503', 'network rejection', 'timeout', 'HTTP 429'] as const)(
    'bounds same-batch requests on %s and leaves the failure uncached', async (failure) => {
      store.saveAlbums(Array.from({ length: 5 }, (_, index) => album({
        id: `album-${index}`, title: `Record ${index}`
      })));
      const fetchMock = vi.fn<typeof fetch>(async () => {
        if (failure === 'network rejection') throw new TypeError('fetch failed');
        if (failure === 'timeout') throw new DOMException('timed out', 'TimeoutError');
        return new Response(null, { status: failure === 'HTTP 429' ? 429 : 503 });
      });
      await run(fetchMock);
      expect(cache()).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(failure === 'HTTP 429' ? 1 : 2);
    }
  );

  it('caches a genuine 404 and breaks the streak of transient failures', async () => {
    const other = album({ id: 'other', title: 'Another Record' });
    store.saveAlbums([
      album({ id: 'first-failure', title: 'First Failure' }),
      direct,
      album({ id: 'second-failure', title: 'Second Failure' }),
      other
    ]);
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ 'release-groups': [group({ title: other.title })] }));
    await run(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(cache()).toMatchObject([
      { cache_key: 'mb_rg:album', status: 'not_found' },
      { cache_key: 'mb_rg:other', status: 'ok' }
    ]);
  });

  it('keeps verified metadata and retries uncached details after a transient error', async () => {
    store.saveAlbums([album({ releaseDate: '', format: 'Unknown' })]);
    const search = () => Response.json({ 'release-groups': [group({ genres: [], 'primary-type': 'EP' })] });
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(search())
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(search())
      .mockResolvedValueOnce(Response.json(group()));
    await run(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(store.albums()[0]).toMatchObject({ releaseDate: direct.releaseDate, format: 'EP', genres: [] });
    expect(cache()).toEqual([]);

    await run(fetchMock);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(store.albums()[0]).toMatchObject({ releaseDate: direct.releaseDate, format: 'EP', genres: ['Dream Pop'] });
    expect(cache()).toMatchObject([{ cache_key: 'mb_rg:album', status: 'ok' }]);
  });

  it('spaces requests through the production fetch path by at least one second', async () => {
    store.saveAlbums([album(), album({ id: 'another', title: 'Another Record' })]);
    const starts: number[] = [];
    const fetchMock = vi.fn<typeof fetch>(async () => {
      starts.push(performance.now());
      return Response.json({ 'release-groups': [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    await run(fetchMock);
    expect(starts).toHaveLength(2);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1000);
  });
});

describe('Last.fm community tags and settings', () => {
  it('does not make requests with no configured key', async () => {
    store.saveAlbums([album()]);
    const fetchMock = vi.fn<typeof fetch>();
    await run(fetchMock, { maxMusicBrainzLookups: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches only tags, sanitizes cache contents, and leaves quality decisions unchanged', async () => {
    const original = album();
    store.saveAlbums([original]);
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
      image: [{ '#text': 'https://example.test/cover' }],
      toptags: { tag: [
        { name: 'dream pop', count: 40 }, { name: 'DREAM POP', count: 25 },
        { name: 'seen live', count: 60 }, { name: '2025', count: 55 },
        { name: 'rare', count: 14 }, { name: key.toUpperCase(), count: 99 }
      ] }
    }));
    const options = { maxMusicBrainzLookups: 0, lastfmApiKey: key };
    await run(fetchMock, options);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.host).toBe('ws.audioscrobbler.com');
    expect(parsed.searchParams.get('method')).toBe('album.gettoptags');
    expect(parsed.searchParams.get('api_key')).toBe(key);
    expect(init?.redirect).toBe('error');
    const enriched = store.albums()[0]!;
    expect(enriched).toMatchObject({ genres: ['Dream Pop'], descriptors: ['dream pop'], sources: [] });
    expect(decide(enriched, store.settings(), '2026-12-01')).toEqual(decide(original, store.settings(), '2026-12-01'));
    expect(cache()).toMatchObject([{ cache_key: 'lfm_tags:album', status: 'ok', payload_json: '{"tags":["dream pop"]}' }]);

    // Restore missing metadata so the cache, rather than target eligibility, controls the retry.
    store.saveAlbums([original]);
    await run(fetchMock, { ...options, now: new Date(+now + week - 1) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await run(fetchMock, { ...options, now: new Date(+now + week) });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await run(fetchMock, { maxMusicBrainzLookups: 0, now: new Date(+now + 2 * week) });
    expect(cache()).toEqual([]);
  });

  it.each(['fetch exception', 'API error'] as const)('does not log or cache secrets in a %s', async (failure) => {
    store.saveAlbums([album()]);
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stats = await run(async (url) => {
      if (failure === 'fetch exception') throw new Error(String(url));
      return Response.json({ error: 10, message: key });
    }, { maxMusicBrainzLookups: 0, lastfmApiKey: key });
    expect(stats.lastfmMatched).toBe(0);
    expect(JSON.stringify([stats, cache(), info.mock.calls, warn.mock.calls, error.mock.calls])).not.toContain(key);
    expect(cache()).toEqual([]);
  });

  it('requires an authenticated cookie and exposes only none, store, or env status', async () => {
    const app = await createApp({ dataDir: dir, scheduler: false });
    const url = '/api/metadata/lastfm';
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'test-password-only' } });
      expect(setup.statusCode).toBe(200);
      const cookie = String(setup.headers['set-cookie']).split(';')[0]!;
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ method: 'PUT', url, payload: { apiKey: key } })).statusCode).toBe(401);
      const get = () => app.inject({ url, headers: { cookie } });
      const put = (payload: object) => app.inject({ method: 'PUT', url, headers: { cookie }, payload });
      expect((await get()).json()).toEqual({ configured: false, source: 'none' });
      vi.stubEnv('LASTFM_API_KEY', 'test-only-env-key');
      expect((await get()).json()).toEqual({ configured: true, source: 'env' });
      expect((await put({ apiKey: ` ${key} ` })).json()).toEqual({ configured: true, source: 'store' });
      expect((await get()).json()).toEqual({ configured: true, source: 'store' });
      const invalid = await put({ apiKey: key.repeat(100) });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.body).not.toContain(key);
      expect((await put({ clear: true })).json()).toEqual({ configured: true, source: 'env' });
      vi.stubEnv('LASTFM_API_KEY', '');
      expect((await get()).json()).toEqual({ configured: false, source: 'none' });
    } finally {
      await app.close();
    }
  });
});
