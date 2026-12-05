import { dedupeCollaborativeAlbums, isEditorialOnlyAlbum, primaryArtistNorm } from '../capture.js';
import { decide, todayInTimezone } from '../policy.js';
import { origins, normalizeIdentity } from '../sources/parsers.js';
import type { Album } from '../../shared/types.js';
import type { Store } from '../store.js';
import { canonicalizeGenre, fetchMusicBrainz } from './enrichment.js';

const CACHE_TTL_MS = 7 * 86_400_000;
const REQUEST_TIMEOUT_MS = 8_000;
const WIKIDATA_SPARQL_URL = 'https://query.wikidata.org/sparql';
const USER_AGENT = 'ListenBetter/0.3.0 (+https://github.com/jidarin9383/listen-better)';

function shouldLookupExternalUrls(store: Store, legacySourcesEnabled: boolean): boolean {
  if (store.getValue('extension-token') !== null) return true;
  const rawTargets = store.getValue('patrol-targets');
  // Preserve lookups for older stores that have not saved patrol targets.
  if (rawTargets === null) return legacySourcesEnabled;
  try {
    const targets = JSON.parse(rawTargets) as unknown;
    return Array.isArray(targets) && targets.some(
      (target) => target?.enabled === true && (target.sourceId === 'rym' || target.sourceId === 'aoty')
    );
  } catch {
    return false;
  }
}

export interface CorroborateOptions {
  maxCatalogLookups?: number;
  maxWikidataUrls?: number;
  catalogDelayMs?: number;
  maxMusicBrainzLookups?: number;
  musicBrainzDelayMs?: number;
  maxLastfmLookups?: number;
  lastfmDelayMs?: number;
  lastfmApiKey?: string | null;
  fetchImpl?: typeof fetch;
  now?: Date;
}

export interface CorroborationStats {
  mergedDuplicates: number;
  datesOrFormatsFilled: number;
  pitchforkMatched: number;
  newlySelectedCount: number;
  archivedOutOfWindowCount: number;
  directUrlsResolved: number;
  musicBrainzMatched?: number;
  reissuesFiltered?: number;
  tagsEnriched?: number;
  lastfmMatched?: number;
}

interface CacheEntry<T = unknown> {
  status: string;
  payload: T;
  updatedAt: string;
}

interface ItunesAlbumRow {
  artistName?: string;
  collectionName?: string;
  collectionType?: string;
  trackCount?: number;
  releaseDate?: string;
  artworkUrl100?: string;
}

interface DeezerSearchRow {
  id?: number;
  title?: string;
  record_type?: string;
  nb_tracks?: number;
  cover_medium?: string;
  cover_big?: string;
  artist?: { name?: string };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const stripEditionSuffix = (s: string): string =>
  s.replace(/\s*(?:\((?:explicit|deluxe[^)]*|remaster(?:ed)?[^)]*|anniversary[^)]*)\)|\[(?:explicit|deluxe[^\]]*)\]|-\s*(?:ep|single))$/i, '').trim();

const REISSUE_TITLE_RE = /\b(?:reissue|remaster(?:ed)?|anniversary|expanded edition)\b/i;

function primaryArtistRaw(artist: string): string {
  return artist.split(/\s*(?:&|\/|;|\bwith\b|\band\b|\bfeat\.?|\bft\.?)\s*/i)[0]?.trim() ?? artist;
}

function titleMatchesLoose(candidate: string | undefined, targetTitle: string): boolean {
  if (!candidate) return false;
  const target = normalizeIdentity(targetTitle);
  const cand = normalizeIdentity(candidate);
  if (!target || !cand) return false;
  if (cand === target) return true;
  const cleanTarget = normalizeIdentity(stripEditionSuffix(targetTitle));
  const cleanCand = normalizeIdentity(stripEditionSuffix(candidate));
  return Boolean(cleanTarget && cleanCand && cleanCand === cleanTarget);
}

function artistMatchesLoose(candidate: string | undefined, targetArtist: string): boolean {
  if (!candidate) return false;
  const target = normalizeIdentity(targetArtist);
  const cand = normalizeIdentity(candidate);
  if (!target || !cand) return false;
  if (cand === target) return true;
  const pTarget = primaryArtistNorm(targetArtist);
  const pCand = primaryArtistNorm(candidate);
  return pTarget.length >= 2 && (cand === pTarget || pCand === pTarget);
}

async function fetchJson<T>(fetchImpl: typeof fetch, url: string): Promise<T | null> {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'follow' });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function inferItunesFormat(item: ItunesAlbumRow): Album['format'] | null {
  const name = item.collectionName ?? '';
  if (REISSUE_TITLE_RE.test(name)) return 'Reissue';
  if (/-\s*ep\b|\bep$/i.test(name)) return 'EP';
  if (/-\s*single\b/i.test(name)) return null;
  const count = item.trackCount ?? 0;
  if (count > 0 && count <= 3) return null;
  if (item.collectionType === 'Album' && count >= 4) return 'LP';
  return count >= 6 ? 'LP' : null;
}

async function lookupItunesMetadata(
  album: Album,
  fetchImpl: typeof fetch
): Promise<{ releaseDate: string; format: Album['format']; coverUrl?: string } | null> {
  const q = encodeURIComponent(`${album.artist} ${album.title}`);
  const data = await fetchJson<{ results?: ItunesAlbumRow[] }>(
    fetchImpl,
    `https://itunes.apple.com/search?term=${q}&entity=album&limit=8`
  );
  const candidates = (data?.results ?? [])
    .filter((r) => titleMatchesLoose(r.collectionName, album.title) && artistMatchesLoose(r.artistName, album.artist))
    .map((r) => ({
      row: r,
      format: inferItunesFormat(r),
      exactTitle: normalizeIdentity(r.collectionName ?? '') === normalizeIdentity(album.title),
      isReissue: REISSUE_TITLE_RE.test(r.collectionName ?? '')
    }))
    .filter((x) => x.format !== null);

  if (!candidates.length) return null;
  candidates.sort(
    (a, b) =>
      Number(a.isReissue) - Number(b.isReissue) ||
      Number(b.exactTitle) - Number(a.exactTitle) ||
      (a.row.releaseDate ?? '').localeCompare(b.row.releaseDate ?? '')
  );
  const best = candidates[0]!;
  const releaseDate = best.row.releaseDate?.slice(0, 10) ?? '';
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(releaseDate) ? releaseDate : '';
  const coverUrl = best.row.artworkUrl100?.replace(/\/100x100bb\./, '/300x300bb.');
  return { releaseDate: validDate, format: best.format!, ...(coverUrl ? { coverUrl } : {}) };
}

async function lookupDeezerMetadata(
  album: Album,
  fetchImpl: typeof fetch,
  delayMs: number
): Promise<{ releaseDate: string; format: Album['format']; coverUrl?: string } | null> {
  const q = encodeURIComponent(`artist:"${primaryArtistRaw(album.artist)}" album:"${album.title}"`);
  const data = await fetchJson<{ data?: DeezerSearchRow[] }>(
    fetchImpl,
    `https://api.deezer.com/search/album?q=${q}&limit=8`
  );
  const candidates = (data?.data ?? []).filter(
    (r) =>
      titleMatchesLoose(r.title, album.title) &&
      artistMatchesLoose(r.artist?.name, album.artist) &&
      r.record_type !== 'single'
  );
  if (!candidates.length) return null;
  const best = candidates[0]!;
  let releaseDate = '';
  let recordType = best.record_type ?? '';
  if (best.id && !album.releaseDate) {
    if (delayMs > 0) await sleep(delayMs);
    const detail = await fetchJson<{ release_date?: string; record_type?: string }>(
      fetchImpl,
      `https://api.deezer.com/album/${best.id}`
    );
    if (detail?.release_date && /^\d{4}-\d{2}-\d{2}$/.test(detail.release_date)) releaseDate = detail.release_date;
    if (detail?.record_type) recordType = detail.record_type;
  }
  const format: Album['format'] = REISSUE_TITLE_RE.test(best.title ?? '')
    ? 'Reissue'
    : recordType === 'ep'
      ? 'EP'
      : recordType === 'album' || (best.nb_tracks ?? 0) >= 6
        ? 'LP'
        : 'Unknown';
  const coverUrl = best.cover_medium || best.cover_big;
  if (!releaseDate && format === 'Unknown') return null;
  return { releaseDate, format, ...(coverUrl ? { coverUrl } : {}) };
}

const LASTFM_KEY = 'lastfm-api-key';
const MB_RELEASE_GROUP_URL = 'https://musicbrainz.org/ws/2/release-group/';
const MB_GROUP_SOURCE = /^https:\/\/musicbrainz\.org\/release-group\/([0-9a-f-]{36})\/?$/i;
const EXCLUDED_MB_SECONDARY_TYPE = /^(?:compilation|live|remix|soundtrack|spokenword|interview|dj-mix|mixtape\/street)$/i;
const COMMUNITY_TAG_NOISE = /^(?:\d{4}|seen live|albums? i (?:own|have)|favou?rites?|my music|spotify|under \d+ listeners|\d+ albums(?: you must hear.*)?|(?:best|top) (?:\d+ )?albums(?: of .*?)?)$/i;
const MILLISECONDS_PER_DAY = 86_400_000;

interface LastfmKeyStatus {
  configured: boolean;
  source: 'store' | 'env' | 'none';
}

export function getLastfmApiKeyStatus(store: Store): LastfmKeyStatus {
  if (store.getValue(LASTFM_KEY)?.trim()) return { configured: true, source: 'store' };
  if (process.env.LASTFM_API_KEY?.trim()) return { configured: true, source: 'env' };
  return { configured: false, source: 'none' };
}

export function getLastfmApiKey(store: Store): string | null {
  return store.getValue(LASTFM_KEY)?.trim() || process.env.LASTFM_API_KEY?.trim() || null;
}

export function saveLastfmApiKey(store: Store, input: { apiKey?: string; clear?: boolean }): LastfmKeyStatus {
  const key = input.apiKey?.trim();
  if (input.clear) store.deleteValue(LASTFM_KEY);
  else if (key) store.setValue(LASTFM_KEY, key);
  return getLastfmApiKeyStatus(store);
}

interface CommunityTag {
  name?: string;
  count?: number | string;
}

interface MusicBrainzGroup {
  id?: string;
  title?: string;
  score?: number;
  'artist-credit'?: { name?: string; artist?: { name?: string }; joinphrase?: string }[];
  'primary-type'?: string;
  'secondary-types'?: string[];
  'first-release-date'?: string;
  genres?: CommunityTag[];
  tags?: CommunityTag[];
}

function dateBounds(raw?: string): { first: number; last: number; exact?: string } | null {
  if (typeof raw !== 'string' || !/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(raw) || raw.startsWith('0000')) return null;
  const month = raw.length === 4 ? `${raw}-01` : raw.slice(0, 7);
  const start = raw.length === 10 ? raw : `${month}-01`;
  const first = Date.parse(`${start}T00:00:00Z`);
  if (!Number.isFinite(first) || new Date(first).toISOString().slice(0, 10) !== start) return null;
  if (raw.length === 10) return { first, last: first, exact: raw };
  if (raw.length === 4) return { first, last: Date.parse(`${raw}-12-31T00:00:00Z`) };
  const nextMonth = new Date(first);
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  return { first, last: nextMonth.getTime() - MILLISECONDS_PER_DAY };
}

function albumOrEp(group: MusicBrainzGroup): boolean {
  return group['primary-type'] === 'Album' || group['primary-type'] === 'EP';
}

function escapeLucenePhrase(value: string): string {
  return value.replace(/[\u0000-\u001f]/g, ' ').replace(/["\\]/g, '\\$&').trim();
}

function createMusicBrainzBatch(fetchImpl: typeof fetch, delayMs: number) {
  const failureLimit = 2;
  let consecutiveFailures = 0;
  let rateLimited = false;

  return {
    get stopped() {
      return rateLimited || consecutiveFailures >= failureLimit;
    },
    async read<T>(url: string): Promise<T | null | undefined> {
      try {
        const response = await fetchMusicBrainz(fetchImpl, url, delayMs, USER_AGENT, REQUEST_TIMEOUT_MS);
        if (response.status === 429) {
          rateLimited = true;
        } else if (response.status === 404) {
          consecutiveFailures = 0;
          return null;
        } else if (response.ok) {
          const result = (await response.json()) as T | null;
          consecutiveFailures = 0;
          return result ?? undefined;
        } else if (response.status >= 500) {
          consecutiveFailures++;
        }
      } catch {
        consecutiveFailures++;
      }
      return undefined;
    }
  };
}

function sourceDescriptors(album: Album): string[] {
  return album.sources.flatMap((source) => source.descriptors ?? []);
}

async function lookupMusicBrainz(
  album: Album, batch: ReturnType<typeof createMusicBrainzBatch>
): Promise<{ group: MusicBrainzGroup; cacheable: boolean } | null | undefined> {
  const lookup = (id: string) => batch.read<MusicBrainzGroup>(
    `${MB_RELEASE_GROUP_URL}${encodeURIComponent(id)}?inc=genres+tags&fmt=json`
  );
  const mbid = album.sources.map((source) => source.url?.match(MB_GROUP_SOURCE)?.[1]).find(Boolean);
  if (mbid) {
    const group = await lookup(mbid);
    if (!group) return group;
    return group['primary-type'] === 'Single' ? null : { group, cacheable: true };
  }

  const title = escapeLucenePhrase(stripEditionSuffix(album.title));
  const artist = escapeLucenePhrase(album.artist);
  const query = encodeURIComponent(`releasegroup:"${title}" AND artist:"${artist}"`);
  const result = await batch.read<{ 'release-groups'?: MusicBrainzGroup[] }>(
    `${MB_RELEASE_GROUP_URL}?query=${query}&limit=5&fmt=json`
  );
  if (!result) return result;
  if (!Array.isArray(result['release-groups'])) return undefined;

  const exactTitle = (group: MusicBrainzGroup) => normalizeIdentity(group.title ?? '') === normalizeIdentity(album.title);
  const matches = result['release-groups'].filter((group) => {
    if (typeof group?.title !== 'string' || !Array.isArray(group['artist-credit'])) return false;
    const credit = group['artist-credit'].map((entry) => `${entry?.name ?? entry?.artist?.name ?? ''}${entry?.joinphrase ?? ''}`).join('');
    return group['primary-type'] !== 'Single' &&
      (typeof group.score === 'number' && Number.isFinite(group.score) && group.score >= 85) &&
      titleMatchesLoose(group.title, album.title) && artistMatchesLoose(credit, album.artist);
  });
  matches.sort((a, b) =>
    Number(albumOrEp(b)) - Number(albumOrEp(a)) ||
    Number(exactTitle(b)) - Number(exactTitle(a)) ||
    (dateBounds(a['first-release-date'])?.first ?? Infinity) - (dateBounds(b['first-release-date'])?.first ?? Infinity)
  );

  const group = matches[0];
  if (!group) return null;
  const descriptorCount = (album.descriptors?.length ?? 0) + sourceDescriptors(album).length;
  if (typeof group.id === 'string' && group.id && !group.genres?.length && !group.tags?.length &&
      (!album.genres.length || descriptorCount < 8)) {
    const detail = await lookup(group.id);
    if (detail === undefined) return { group, cacheable: false };
    if (detail) return { group: { ...group, genres: detail.genres, tags: detail.tags }, cacheable: true };
  }
  return { group, cacheable: true };
}

function cleanCommunityTags(rows: CommunityTag[], album: Album, secret?: string): string[] {
  const identities = new Set([album.artist, primaryArtistRaw(album.artist), album.title, stripEditionSuffix(album.title)].map(normalizeIdentity));
  const tags = new Map<string, string>();
  for (const row of rows) {
    if (typeof row?.name !== 'string' || (secret && row.name.toLowerCase().includes(secret.toLowerCase()))) continue;
    const raw = row.name.trim().replace(/\s+/g, ' ').toLowerCase();
    const genre = canonicalizeGenre(raw);
    const key = normalizeIdentity(genre ?? '');
    if (genre && key && !identities.has(normalizeIdentity(raw)) && !identities.has(key) &&
        !COMMUNITY_TAG_NOISE.test(raw) && !tags.has(key)) {
      tags.set(key, genre.toLowerCase());
    }
  }
  return [...tags.values()];
}

function appendTags(existing: string[], incoming: string[], limit: number, alreadyPresent: string[] = []): string[] {
  const seen = new Set([...existing, ...alreadyPresent].map(normalizeIdentity));
  const combined = [...existing];
  for (const value of incoming) {
    if (seen.size >= limit || combined.length >= limit) break;
    const key = normalizeIdentity(value);
    if (!seen.has(key)) {
      seen.add(key);
      combined.push(value);
    }
  }
  return combined;
}

function applyCommunityTags(album: Album, tags: string[], genreLimit: number, fillGenres: boolean, fillDescriptors: boolean): boolean {
  const descriptors = album.descriptors ?? [];
  const genres = fillGenres
    ? appendTags(album.genres, tags.map(canonicalizeGenre).filter((tag): tag is string => tag !== null), genreLimit)
    : album.genres;
  const nextDescriptors = fillDescriptors
    ? appendTags(descriptors, tags.filter((tag) => tag.length <= 40), 8, sourceDescriptors(album))
    : descriptors;
  if (genres.length === album.genres.length && nextDescriptors.length === descriptors.length) return false;
  if (genres.length > album.genres.length) album.genres = genres;
  if (nextDescriptors.length > descriptors.length) album.descriptors = nextDescriptors;
  return true;
}

async function lookupLastfmTags(album: Album, apiKey: string, fetchImpl: typeof fetch): Promise<string[] | null> {
  const params = new URLSearchParams({
    method: 'album.gettoptags',
    artist: primaryArtistRaw(album.artist),
    album: album.title,
    autocorrect: '1',
    api_key: apiKey,
    format: 'json'
  });
  try {
    const response = await fetchImpl(`https://ws.audioscrobbler.com/2.0/?${params}`, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      redirect: 'error'
    });
    if (!response.ok) return null;
    const data = await response.json() as { error?: unknown; toptags?: { tag?: CommunityTag[] } };
    const rows = data?.toptags?.tag;
    if (data?.error || !Array.isArray(rows)) return null;
    return cleanCommunityTags(rows.filter((tag, index) =>
      tag?.count == null ? index < 8 : Number(tag.count) >= 15
    ), album, apiKey);
  } catch {
    // Fetch errors may include the request URL and must stay private.
    return null;
  }
}

export async function autoCorroborateAlbums(
  store: Store,
  options: CorroborateOptions = {}
): Promise<CorroborationStats> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString();
  const maxCatalogLookups = options.maxCatalogLookups ?? 45;
  const maxWikidataUrls = options.maxWikidataUrls ?? 25;
  const catalogDelayMs = options.catalogDelayMs ?? 150;
  const maxMusicBrainzLookups = options.maxMusicBrainzLookups ?? (options.maxCatalogLookups === 0 ? 0 : 15);
  const maxLastfmLookups = options.maxLastfmLookups ?? (options.maxCatalogLookups === 0 ? 0 : 15);
  const lastfmApiKey = options.lastfmApiKey === undefined ? getLastfmApiKey(store) : options.lastfmApiKey?.trim();
  const tagsEnriched = new Set<string>();
  let musicBrainzMatched = 0;
  let reissuesFiltered = 0;
  let lastfmMatched = 0;

  const settings = store.settings();
  const today = todayInTimezone(settings.schedule.timezone, now);
  const db = store.database;

  // Read existing fresh cache entries before any async HTTP work
  const existingCache = new Map<string, CacheEntry>();
  const cacheRows = db.prepare('SELECT cache_key, status, payload_json, updated_at FROM catalog_cache').all() as {
    cache_key: string;
    status: string;
    payload_json: string;
    updated_at: string;
  }[];
  for (const row of cacheRows) {
    try {
      existingCache.set(row.cache_key, {
        status: row.status,
        payload: JSON.parse(row.payload_json),
        updatedAt: row.updated_at
      });
    } catch {
      // Ignore malformed cache row
    }
  }
  const isCachedFresh = (key: string, ttlMs = CACHE_TTL_MS): CacheEntry | null => {
    const entry = existingCache.get(key);
    if (!entry) return null;
    const at = Date.parse(entry.updatedAt);
    return Number.isFinite(at) && nowMs - at < ttlMs ? entry : null;
  };
  const pendingCacheWrites = new Map<string, { status: string; payload: unknown }>();

  const originalAlbums = store.albums();
  const prevStatusById = new Map<string, string>(
    originalAlbums.map((a) => [a.id, a.decision?.status ?? decide(a, settings, today).status])
  );

  // Stage 1: Merge collaborative artist variants of the same release
  const deduped = dedupeCollaborativeAlbums(originalAlbums);
  let albums = deduped.albums;
  let mergedDuplicates = deduped.mergedCount;
  let dirtyAlbums = mergedDuplicates > 0;

  const datesOrFormatsFilled = new Set<string>();
  const initialMetadata = new Map(albums.map(({ id, releaseDate, format }) => [id, { releaseDate, format }]));
  let directUrlsResolved = 0;

  // Public catalog (iTunes Search + Deezer fallback) releaseDate, cover & format corroboration
  const catalogTargets = albums
    .filter(
      (a) =>
        !a.excluded && a.format !== 'Reissue' &&
        (!a.releaseDate || a.format === 'Unknown' || (isEditorialOnlyAlbum(a) && !isCachedFresh(`cat_verified:${a.id}`))) &&
        !isCachedFresh(`cat_miss:${a.id}`)
    )
    .sort((a, b) => {
      const da = decide(a, settings, today);
      const dbDec = decide(b, settings, today);
      return (
        dbDec.qualifyingSources.length - da.qualifyingSources.length ||
        Number(dbDec.status === 'pending') - Number(da.status === 'pending')
      );
    })
    .slice(0, maxCatalogLookups);

  for (let i = 0; i < catalogTargets.length; i++) {
    if (i > 0 && catalogDelayMs > 0) await sleep(catalogDelayMs);
    const alb = catalogTargets[i]!;
    let meta = await lookupItunesMetadata(alb, fetchImpl);
    if (!meta || (!alb.releaseDate && !meta.releaseDate) || (alb.format === 'Unknown' && meta.format === 'Unknown')) {
      if (catalogDelayMs > 0) await sleep(catalogDelayMs);
      const dz = await lookupDeezerMetadata(alb, fetchImpl, catalogDelayMs);
      if (dz) {
        meta = {
          releaseDate: meta?.releaseDate || dz.releaseDate,
          format: meta?.format && meta.format !== 'Unknown' ? meta.format : dz.format,
          coverUrl: meta?.coverUrl || dz.coverUrl
        };
      }
    }

    let filled = false;
    if (meta) {
      if (!alb.releaseDate && meta.releaseDate) {
        alb.releaseDate = meta.releaseDate;
        filled = true;
      } else if (isEditorialOnlyAlbum(alb) && meta.releaseDate && alb.releaseDate && alb.releaseDate !== meta.releaseDate) {
        const diffDays = Math.abs(Date.parse(`${meta.releaseDate}T00:00:00Z`) - Date.parse(`${alb.releaseDate}T00:00:00Z`)) / 86_400_000;
        if (Number.isFinite(diffDays) && diffDays <= 90) {
          alb.releaseDate = meta.releaseDate;
          filled = true;
        }
      }
      if (alb.format === 'Unknown' && meta.format !== 'Unknown') {
        alb.format = meta.format;
        filled = true;
      }
      if (meta.coverUrl && !alb.coverUrl) {
        alb.coverUrl = meta.coverUrl;
        dirtyAlbums = true;
      }
      pendingCacheWrites.set(`cat_verified:${alb.id}`, { status: 'ok', payload: {} });
    }
    if (filled) {
      datesOrFormatsFilled.add(alb.id);
      dirtyAlbums = true;
    } else if (!meta) {
      pendingCacheWrites.set(`cat_miss:${alb.id}`, { status: 'not_found', payload: {} });
    }
  }

  const mbPriority = (album: Album): number => {
    const original = initialMetadata.get(album.id);
    if (!original?.releaseDate || original.format === 'Unknown') return 0;
    if (!album.genres.length || (!album.descriptors?.length && !sourceDescriptors(album).length)) return 1;
    const status = decide(album, settings, today).status;
    return status === 'out_of_window' ? 3 : 2;
  };
  const mbTargets = albums
    .filter((a) => !a.excluded && a.format !== 'Reissue' && !isCachedFresh(`mb_rg:${a.id}`))
    .map((album) => ({ album, priority: mbPriority(album) }))
    .sort((a, b) => a.priority - b.priority)
    .slice(0, Math.max(0, maxMusicBrainzLookups));

  const mbBatch = createMusicBrainzBatch(fetchImpl, options.musicBrainzDelayMs ?? 1150);
  for (const { album } of mbTargets) {
    if (mbBatch.stopped) break;
    const key = `mb_rg:${album.id}`;
    const match = await lookupMusicBrainz(album, mbBatch);
    if (match === undefined) continue;
    if (match === null) {
      pendingCacheWrites.set(key, { status: 'not_found', payload: {} });
      continue;
    }

    const { group, cacheable } = match;
    musicBrainzMatched++;
    const firstRelease = dateBounds(group['first-release-date']);
    const currentRelease = dateBounds(album.releaseDate);
    const isReissue = (Array.isArray(group['secondary-types']) &&
      group['secondary-types'].some((type) => EXCLUDED_MB_SECONDARY_TYPE.test(type))) ||
      Boolean(firstRelease && currentRelease && currentRelease.first - firstRelease.last > 180 * MILLISECONDS_PER_DAY);
    const previousDate = album.releaseDate;
    const previousFormat = album.format;
    const original = initialMetadata.get(album.id);
    if (firstRelease?.exact && (!original?.releaseDate || isReissue)) album.releaseDate = firstRelease.exact;
    if (isReissue) {
      album.format = 'Reissue';
      reissuesFiltered++;
    } else if (original?.format === 'Unknown' && albumOrEp(group)) {
      album.format = group['primary-type'] === 'EP' ? 'EP' : 'LP';
    }
    if (album.releaseDate !== previousDate || (album.format !== previousFormat && !isReissue)) datesOrFormatsFilled.add(album.id);

    const rows = [group.genres, group.tags].flatMap((list) => Array.isArray(list) ? list : []);
    const tags = cleanCommunityTags(rows.filter((row) => Number(row?.count) >= 1)
      .sort((a, b) => Number(b.count) - Number(a.count)), album);
    if (applyCommunityTags(album, tags, 6, true, true)) tagsEnriched.add(album.id);
    if (album.releaseDate !== previousDate || album.format !== previousFormat || tagsEnriched.has(album.id)) dirtyAlbums = true;
    if (cacheable) {
      pendingCacheWrites.set(key, {
        status: 'ok',
        payload: { id: group.id, firstReleaseDate: firstRelease ? group['first-release-date'] : undefined,
          primaryType: group['primary-type'], secondaryTypes: group['secondary-types'], tags }
      });
    }
  }

  if (datesOrFormatsFilled.size > 0) {
    const postDeduped = dedupeCollaborativeAlbums(albums);
    if (postDeduped.mergedCount > 0) {
      albums = postDeduped.albums;
      mergedDuplicates += postDeduped.mergedCount;
      dirtyAlbums = true;
    }
  }

  if (lastfmApiKey && maxLastfmLookups > 0) {
    const lastfmTargets = albums.filter((a) =>
      !a.excluded && a.format !== 'Reissue' &&
      (!a.genres.length || (!a.descriptors?.length && !sourceDescriptors(a).length)) &&
      !isCachedFresh(`lfm_tags:${a.id}`)
    ).slice(0, maxLastfmLookups);
    const delay = options.lastfmDelayMs ?? 250;
    for (const [index, album] of lastfmTargets.entries()) {
      if (index > 0 && delay > 0) await sleep(delay);
      const tags = await lookupLastfmTags(album, lastfmApiKey, fetchImpl);
      if (!tags) continue;
      pendingCacheWrites.set(`lfm_tags:${album.id}`, { status: tags.length ? 'ok' : 'not_found', payload: { tags } });
      if (!tags.length) continue;
      lastfmMatched++;
      if (applyCommunityTags(album, tags, 4, !album.genres.length, !album.descriptors?.length && !sourceDescriptors(album).length)) {
        tagsEnriched.add(album.id);
        dirtyAlbums = true;
      }
    }
  }

  // Wikidata direct RYM (P8392) / AOTY (P7067) release URL lookup for 1-source pending & editorial discovery picks
  const includeExternalUrls = shouldLookupExternalUrls(store, settings.sources.rym || settings.sources.aoty);
  const urlTargets = (includeExternalUrls ? albums : [])
    .filter((a) => {
      if (a.excluded) return false;
      const d = decide(a, settings, today);
      return (
        d.status === 'pending' &&
        (d.qualifyingSources.length >= 1 || a.sources.some((s) => s.editorialPick)) &&
        !isCachedFresh(`ext_urls:${a.id}`)
      );
    })
    .sort((a, b) => {
      const da = decide(a, settings, today);
      const dbDec = decide(b, settings, today);
      return dbDec.qualifyingSources.length - da.qualifyingSources.length;
    })
    .slice(0, maxWikidataUrls);

  if (urlTargets.length > 0) {
    const titleToAlbums = new Map<string, Album[]>();
    const titleLiterals = new Set<string>();
    for (const a of urlTargets) {
      const cleanTitle = a.title.replace(/[\u0000-\u001f]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"').trim();
      if (!cleanTitle) continue;
      titleLiterals.add(`"${cleanTitle}"@en`);
      const arr = titleToAlbums.get(normalizeIdentity(cleanTitle)) ?? [];
      arr.push(a);
      titleToAlbums.set(normalizeIdentity(cleanTitle), arr);
    }

    if (titleLiterals.size > 0) {
      const query = `SELECT ?title ?item ?rymRel ?aotyId ?artistLabel WHERE { VALUES ?title { ${[...titleLiterals].join(' ')} } ?item rdfs:label ?title . OPTIONAL { ?item wdt:P8392 ?rymRel . } OPTIONAL { ?item wdt:P7067 ?aotyId . } OPTIONAL { ?item wdt:P175 ?artist . ?artist rdfs:label ?artistLabel . FILTER(LANG(?artistLabel) = "en") } FILTER(BOUND(?rymRel) || BOUND(?aotyId)) }`;
      try {
        const res = await fetchImpl(WIKIDATA_SPARQL_URL, {
          method: 'POST',
          headers: {
            'User-Agent': USER_AGENT,
            Accept: 'application/sparql-results+json',
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
          },
          body: new URLSearchParams({ query }).toString(),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
        });
        if (res.ok) {
          const body = (await res.json()) as {
            results?: {
              bindings?: Record<string, { value?: string }>[];
            };
          };
          const resolvedIds = new Set<string>();
          for (const b of body.results?.bindings ?? []) {
            const titleVal = b.title?.value?.trim();
            const artistVal = b.artistLabel?.value?.trim();
            if (!titleVal || !artistVal) continue;
            const matching = (titleToAlbums.get(normalizeIdentity(titleVal)) ?? []).filter((a) => artistMatchesLoose(artistVal, a.artist));
            for (const a of matching) {
              const rymRel = b.rymRel?.value?.trim();
              const aotyId = b.aotyId?.value?.trim();
              const rymUrl = rymRel ? `${origins.rym}/release/${rymRel.replace(/^\/+/, '').replace(/\/?$/, '/')}` : undefined;
              const aotyUrl = aotyId ? `${origins.aoty}/album/${aotyId.replace(/^\/+/, '')}` : undefined;
              if (rymUrl || aotyUrl) {
                const prev = (pendingCacheWrites.get(`ext_urls:${a.id}`)?.payload as { rymUrl?: string; aotyUrl?: string } | undefined) ?? {};
                pendingCacheWrites.set(`ext_urls:${a.id}`, {
                  status: 'ok',
                  payload: { rymUrl: prev.rymUrl || rymUrl, aotyUrl: prev.aotyUrl || aotyUrl }
                });
                if (!resolvedIds.has(a.id)) {
                  resolvedIds.add(a.id);
                  directUrlsResolved++;
                }
              }
            }
          }
          for (const a of urlTargets) {
            if (!pendingCacheWrites.has(`ext_urls:${a.id}`)) {
              pendingCacheWrites.set(`ext_urls:${a.id}`, { status: 'not_found', payload: {} });
            }
          }
        }
      } catch {
        // Ignore Wikidata timeout; other stages still persist cleanly
      }
    }
  }

  // Recompute policy decisions and commit atomically
  let newlySelectedCount = 0;
  let archivedOutOfWindowCount = 0;
  for (const a of albums) {
    const prev = prevStatusById.get(a.id);
    const next = decide(a, settings, today);
    a.decision = next;
    if (prev !== 'selected' && next.status === 'selected') newlySelectedCount++;
    if (!['out_of_window', 'format_conflict', 'excluded'].includes(prev ?? '') && ['out_of_window', 'format_conflict'].includes(next.status)) {
      archivedOutOfWindowCount++;
    }
  }

  store.transaction(() => {
    if (dirtyAlbums) {
      store.saveAlbums(albums);
      store.setValue('latest-preview', '');
    } else if (albums.some((a) => prevStatusById.get(a.id) !== a.decision?.status)) {
      store.saveAlbums(albums);
    }

    db.prepare("DELETE FROM catalog_cache WHERE cache_key GLOB 'lfm_tags:*' AND updated_at <= ?")
      .run(new Date(nowMs - CACHE_TTL_MS).toISOString());
    const upsertCache = db.prepare(`
      INSERT INTO catalog_cache(cache_key, status, payload_json, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        status = excluded.status,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at
    `);
    for (const [key, val] of pendingCacheWrites) {
      upsertCache.run(key, val.status, JSON.stringify(val.payload), nowIso);
    }
  });

  return {
    mergedDuplicates,
    datesOrFormatsFilled: datesOrFormatsFilled.size,
    pitchforkMatched: 0, // Legacy API field. Pitchfork evidence now arrives via capture.
    newlySelectedCount,
    archivedOutOfWindowCount,
    directUrlsResolved,
    musicBrainzMatched,
    reissuesFiltered,
    tagsEnriched: tagsEnriched.size,
    lastfmMatched
  };
}
