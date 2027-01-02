import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvHttpProxyAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findAlbumPreview, PreviewFinder } from '../server/previews.js';
import { Store } from '../server/store.js';
import type { Album } from '../shared/types.js';

const apple = 'https://audio-ssl.itunes.apple.com/a.m4a';
const song = (artistName: string, collectionName: string, trackName: string, previewUrl = apple) =>
  ({ artistName, collectionName, trackName, previewUrl });

/** Answers by host, and by path for Deezer, which takes two questions. */
function catalogs({ itunes = [] as object[], albums = [] as object[], tracks = [] as object[], track = {} as object } = {}) {
  const asked: string[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    asked.push(`${url.hostname}${url.pathname}`);
    const body = url.hostname === 'itunes.apple.com' ? { results: itunes }
      : url.pathname === '/search/album' ? { data: albums }
        : url.pathname.startsWith('/track/') ? track : { data: tracks };
    return new Response(JSON.stringify(body));
  });
  return { asked, fetchImpl: fetchImpl as unknown as typeof fetch };
}

describe('finding an excerpt', () => {
  it('takes the title track of the right album, or else the first track', async () => {
    const itunes = [
      song('Somebody Else', 'Blue', 'Blue'), song('Nova', 'Blue (Live)', 'Blue'),
      song('Nova', 'Blue', 'Opening'), song('Nova', 'Blue', 'Blue'), song('Nova', 'Blue', 'No sound', '')
    ];
    expect(await findAlbumPreview({ artist: 'Nova', title: 'Blue' }, catalogs({ itunes }).fetchImpl)).toEqual({ url: apple, track: 'Blue' });
    expect(await findAlbumPreview({ artist: 'Nova', title: 'Blue' }, catalogs({ itunes: itunes.slice(0, 3) }).fetchImpl))
      .toEqual({ url: apple, track: 'Opening' });
  });

  it.each([
    ['青葉市子 / Ichiko Aoba', 'Luminescent', 'Ichiko Aoba', 'Luminescent'],
    ['heavensouls', 'cantu of the sower EP', 'heavensouls', 'cantu of the sower'],
    ['Aesop Rock', 'Trouble Mountain By Aesop Rock & Blockhead', 'Aesop Rock', 'Trouble Mountain'],
    ['Joshua Redman', 'If Ever (we play)', 'Joshua Redman', 'If Ever (we play) [feat. Chris Potter & Kevin Hays]']
  ])('recognizes %s — %s under its other spelling', async (artist, title, artistName, collectionName) => {
    const { fetchImpl } = catalogs({ itunes: [song(artistName, collectionName, 'One')] });
    expect(await findAlbumPreview({ artist, title }, fetchImpl)).toEqual({ url: apple, track: 'One' });
  });

  it('asks Deezer when Apple has nothing, never accepts audio from elsewhere, and tells "none" from "could not ask"', async () => {
    const album = { artist: 'Nova', title: 'Blue' };
    const deezer = {
      albums: [{ id: 7, title: 'Blue', artist: { name: 'Nova' } }],
      tracks: [{ id: 1, title: 'A', rank: 5, preview: 'https://evil.example/a.mp3' }, { id: 2, title: 'B', rank: 1, preview: 'https://cdnt-preview.dzcdn.net/b.mp3' }]
    };
    expect(await findAlbumPreview(album, catalogs(deezer).fetchImpl))
      .toEqual({ url: 'https://cdnt-preview.dzcdn.net/b.mp3', track: 'B', deezerId: 2 });
    expect(await findAlbumPreview(album, catalogs({ itunes: [song('Nova', 'Blue', 'Blue', 'https://evil.example/x.m4a')] }).fetchImpl)).toBeNull();
    await expect(findAlbumPreview(album, (async () => new Response('', { status: 403 })) as typeof fetch)).rejects.toThrow('403');
  });

  it('uses the configured proxy for Deezer only, and none without one', async () => {
    const deezer = {
      albums: [{ id: 7, title: 'Blue', artist: { name: 'Nova' } }],
      tracks: [{ id: 2, title: 'B', preview: 'https://cdnt-preview.dzcdn.net/b.mp3' }]
    };
    const proxied = async () => {
      const { fetchImpl } = catalogs(deezer);
      expect(await findAlbumPreview({ artist: 'Nova', title: 'Blue' }, fetchImpl)).toMatchObject({ deezerId: 2 });
      return vi.mocked(fetchImpl).mock.calls.map(([url, options]) =>
        [new URL(String(url)).hostname, (options as { dispatcher?: unknown }).dispatcher instanceof EnvHttpProxyAgent]);
    };
    for (const key of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY']) vi.stubEnv(key, '');
    try {
      vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:8080');
      expect(await proxied()).toEqual([['itunes.apple.com', false], ['api.deezer.com', true], ['api.deezer.com', true]]);
      vi.stubEnv('HTTPS_PROXY', '');
      expect(await proxied()).toEqual([['itunes.apple.com', false], ['api.deezer.com', false], ['api.deezer.com', false]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('remembering excerpts', () => {
  let dir: string;
  let store: Store;
  const album = { id: 'a', artist: 'Nova', title: 'Blue' } as Album;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lb-preview-'));
    store = new Store(dir);
  });
  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('asks once per album, and remembers that there is none', async () => {
    const found = catalogs({ itunes: [song('Nova', 'Blue', 'Blue')] });
    const finder = new PreviewFinder(store, found.fetchImpl);
    await Promise.all([finder.find(album), finder.find(album)]);
    expect((await finder.find(album))!.track).toBe('Blue');
    expect(found.asked).toHaveLength(1);

    const none = catalogs();
    const other = { ...album, id: 'b', title: 'Red' };
    const empty = new PreviewFinder(store, none.fetchImpl);
    expect([await empty.find(other), await empty.find(other)]).toEqual([null, null]);
    expect(none.asked).toEqual(['itunes.apple.com/search', 'api.deezer.com/search/album']);
    expect(empty.missingIds()).toEqual(new Set(['b']));
  });

  it('asks again after a failure and renews a Deezer address once it has run out', async () => {
    let down = true;
    const deezer = catalogs({
      albums: [{ id: 7, title: 'Blue', artist: { name: 'Nova' } }],
      tracks: [{ id: 2, title: 'B', preview: 'https://cdnt-preview.dzcdn.net/old.mp3' }],
      track: { id: 2, title: 'B', preview: 'https://cdnt-preview.dzcdn.net/new.mp3' }
    });
    const finder = new PreviewFinder(store, ((input: string) => down ? Promise.reject(new Error('offline')) : deezer.fetchImpl(input)) as typeof fetch);
    await expect(finder.find(album)).rejects.toThrow('offline');
    expect(finder.missingIds().size).toBe(0);
    down = false;
    expect((await finder.find(album))!.url).toContain('old.mp3');
    vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ['Date'] });
    expect((await finder.find(album))!.url).toContain('new.mp3');
    expect(deezer.asked.at(-1)).toBe('api.deezer.com/track/2');
  });

  it('prepares the next albums one at a time and skips the ones it knows', async () => {
    vi.useFakeTimers();
    const { fetchImpl, asked } = catalogs({ itunes: [song('Nova', 'Blue', 'Blue')] });
    const finder = new PreviewFinder(store, fetchImpl);
    await finder.find(album);
    finder.prepare([album, { ...album, id: 'b' }, { ...album, id: 'c' }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(asked).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(4000);
    expect(asked).toHaveLength(3);
    finder.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(asked).toHaveLength(3);
  });
});
