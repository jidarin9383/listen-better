import { EnvHttpProxyAgent } from 'undici';
import { artistMatches, titleMatches } from './covers.js';
import { publicProxyOptions } from './sources/server-fetch.js';
import type { Store } from './store.js';
import type { Album } from '../shared/types.js';

const REQUEST_TIMEOUT_MS = 8000;
const DAY_MS = 86_400_000;
/** A record that neither catalog has yet may turn up soon. */
const KEEP_MS = { ok: 14 * DAY_MS, missing: DAY_MS } as const;
/** Apple allows about 20 questions a minute; the user's own clicks need some of them. */
const PREPARE_GAP_MS = 4000;
/** Deezer signs its audio addresses for 15 minutes. */
const DEEZER_URL_MS = 10 * 60_000;

export interface AlbumPreview {
  /** An official 30-second excerpt. */
  url: string;
  track: string;
  /** Needed to ask Deezer for a new address. */
  deezerId?: number;
}

interface ItunesSong {
  artistName?: string;
  collectionArtistName?: string;
  collectionName?: string;
  trackName?: string;
  previewUrl?: string;
}
interface DeezerTrack { id: number; title?: string; rank?: number; preview?: string }
interface DeezerAlbum { id: number; title?: string; artist?: { name?: string } }

const isAudioAt = (url: string | undefined, domain: string): url is string => {
  if (!url) return false;
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && hostname.endsWith(`.${domain}`);
  } catch {
    return false;
  }
};

async function getJson<T>(url: string, fetchImpl: typeof fetch, dispatcher?: EnvHttpProxyAgent): Promise<T> {
  const options: RequestInit & { dispatcher?: EnvHttpProxyAgent } = {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(dispatcher ? { dispatcher } : {})
  };
  const response = await fetchImpl(url, options);
  if (!response.ok) throw new Error(`${new URL(url).hostname} answered ${response.status}`);
  const body = await response.json() as T & { error?: { message?: string } };
  // Deezer reports errors, such as too many requests, with status 200.
  if (body.error) throw new Error(body.error.message ?? 'Request refused');
  return body;
}

/** Some networks block Deezer, so it is asked through the configured proxy, if any. Apple is always asked directly. */
async function getDeezer<T>(path: string, fetchImpl: typeof fetch): Promise<T> {
  const url = new URL(path, 'https://api.deezer.com');
  const proxy = publicProxyOptions(url);
  const dispatcher = proxy && new EnvHttpProxyAgent(proxy);
  try {
    return await getJson<T>(url.href, fetchImpl, dispatcher);
  } finally {
    await dispatcher?.destroy();
  }
}

/** The ways one album may be written: with its translation, "EP" or artist attached, or without. */
function spellings({ artist, title }: Pick<Album, 'artist' | 'title'>) {
  const clean = (values: string[]) => [...new Set(values.map((value) => value.trim()).filter(Boolean))];
  const artists = clean([artist, ...artist.split(/\s+\/\s+/)]);
  const byArtist = title.toLowerCase().lastIndexOf(` by ${artist.toLowerCase()}`);
  const titles = clean([title, title.replace(/\s+EP$/i, ''), byArtist > 0 ? title.slice(0, byArtist) : '']);
  return {
    query: `${artists[1] ?? artists[0] ?? ''} ${titles.at(-1) ?? ''}`,
    isTitle: (found?: string) => {
      const plain = found?.replace(/\s*[[(]feat\.?\s[^\])]*[\])]/gi, '');
      return titles.some((name) => titleMatches(plain, name));
    },
    isArtist: (found?: string) => artists.some((name) => artistMatches(found, name))
  };
}

async function askApple(album: Pick<Album, 'artist' | 'title'>, fetchImpl: typeof fetch): Promise<AlbumPreview | null> {
  const { query, isTitle, isArtist } = spellings(album);
  const { results = [] } = await getJson<{ results?: ItunesSong[] }>(
    `https://itunes.apple.com/search?${new URLSearchParams({ term: query, entity: 'song', limit: '50' })}`, fetchImpl);
  const songs = results.filter((song) => isAudioAt(song.previewUrl, 'itunes.apple.com') &&
    isTitle(song.collectionName) && (isArtist(song.artistName) || isArtist(song.collectionArtistName)));
  const song = songs.find(({ trackName }) => isTitle(trackName)) ?? songs[0];
  return song ? { url: song.previewUrl!, track: song.trackName ?? '' } : null;
}

async function askDeezer(album: Pick<Album, 'artist' | 'title'>, fetchImpl: typeof fetch): Promise<AlbumPreview | null> {
  const { query, isTitle, isArtist } = spellings(album);
  const { data: albums = [] } = await getDeezer<{ data?: DeezerAlbum[] }>(
    `/search/album?${new URLSearchParams({ q: query, limit: '10' })}`, fetchImpl);
  const match = albums.find(({ title, artist }) => isTitle(title) && isArtist(artist?.name));
  if (!match) return null;
  const { data: tracks = [] } = await getDeezer<{ data?: DeezerTrack[] }>(
    `/album/${match.id}/tracks?limit=50`, fetchImpl);
  const playable = tracks.filter(({ preview }) => isAudioAt(preview, 'dzcdn.net'))
    .sort((a, b) => (b.rank ?? 0) - (a.rank ?? 0));
  const track = playable.find(({ title }) => isTitle(title)) ?? playable[0];
  return track ? { url: track.preview!, track: track.title ?? '', deezerId: track.id } : null;
}

/**
 * Finds a free official excerpt of an album: its title track, or else its best-known one.
 * Returns null when neither catalog has the album, and throws when that could not be settled.
 */
export async function findAlbumPreview(
  album: Pick<Album, 'artist' | 'title'>, fetchImpl: typeof fetch = fetch
): Promise<AlbumPreview | null> {
  if (!album.artist.trim() || !album.title.trim()) return null;
  let failure: unknown;
  for (const ask of [askApple, askDeezer]) {
    try {
      const preview = await ask(album, fetchImpl);
      if (preview) return preview;
    } catch (error) {
      failure = error;
    }
  }
  if (failure) throw failure;
  return null;
}

/** Looks each album up once and remembers the answer. */
export class PreviewFinder {
  private readonly inFlight = new Map<string, Promise<AlbumPreview | null>>();
  private queue: Album[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly store: Store, private readonly fetchImpl: typeof fetch = fetch) {}

  find(album: Album): Promise<AlbumPreview | null> {
    let pending = this.inFlight.get(album.id);
    if (!pending) {
      pending = this.lookUp(album).finally(() => this.inFlight.delete(album.id));
      this.inFlight.set(album.id, pending);
    }
    return pending;
  }

  /** Looks albums up one by one in the background, so that playing starts at once when they are shown. */
  prepare(albums: Album[]): void {
    const settled = new Set((this.store.database
      .prepare("SELECT cache_key, status, updated_at FROM catalog_cache WHERE cache_key LIKE 'preview:%'")
      .all() as { cache_key: string; status: keyof typeof KEEP_MS; updated_at: string }[])
      .filter(({ status, updated_at }) => Date.now() - Date.parse(updated_at) < KEEP_MS[status])
      .map(({ cache_key }) => cache_key));
    const ids = new Set(albums.map(({ id }) => id));
    this.queue = [...albums, ...this.queue.filter(({ id }) => !ids.has(id))].filter(({ id }) => !settled.has(`preview:${id}`));
    if (!this.timer) this.prepareNext(0);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
  }

  /** Albums known to have no excerpt anywhere. */
  missingIds(): Set<string> {
    const rows = this.store.database
      .prepare("SELECT cache_key FROM catalog_cache WHERE cache_key LIKE 'preview:%' AND status = 'missing' AND updated_at > ?")
      .all(new Date(Date.now() - KEEP_MS.missing).toISOString()) as { cache_key: string }[];
    return new Set(rows.map(({ cache_key }) => cache_key.slice('preview:'.length)));
  }

  private prepareNext(delayMs: number): void {
    this.timer = setTimeout(() => {
      const album = this.queue.shift();
      if (!album) {
        this.timer = null;
        return;
      }
      // A failed lookup is simply tried again when the user asks for it.
      void this.find(album).catch(() => {}).finally(() => { if (this.timer) this.prepareNext(PREPARE_GAP_MS); });
    }, delayMs);
    this.timer.unref?.();
  }

  private async lookUp(album: Album): Promise<AlbumPreview | null> {
    const row = this.store.database
      .prepare('SELECT status, payload_json, updated_at FROM catalog_cache WHERE cache_key = ?')
      .get(`preview:${album.id}`) as { status: keyof typeof KEEP_MS; payload_json: string; updated_at: string } | undefined;
    const age = row ? Date.now() - Date.parse(row.updated_at) : Infinity;
    if (row && age < KEEP_MS[row.status]) {
      if (row.status === 'missing') return null;
      const known = JSON.parse(row.payload_json) as AlbumPreview;
      if (!known.deezerId || age < DEEZER_URL_MS) return known;
      const { preview } = await getDeezer<DeezerTrack>(`/track/${known.deezerId}`, this.fetchImpl);
      if (isAudioAt(preview, 'dzcdn.net')) return this.remember(album.id, { ...known, url: preview });
    }
    return this.remember(album.id, await findAlbumPreview(album, this.fetchImpl));
  }

  private remember(albumId: string, preview: AlbumPreview | null): AlbumPreview | null {
    this.store.database.prepare(`
      INSERT INTO catalog_cache(cache_key, status, payload_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        status = excluded.status, payload_json = excluded.payload_json, updated_at = excluded.updated_at
    `).run(`preview:${albumId}`, preview ? 'ok' : 'missing', JSON.stringify(preview ?? {}), new Date().toISOString());
    return preview;
  }
}
