import { setTimeout as sleep } from 'node:timers/promises';
import type { Store } from '../store.js';
import { isCompilationCredit, normalizeIdentity } from '../sources/parsers.js';
import { fetchSafePublicJson } from '../sources/server-fetch.js';
import { fetchMusicBrainz } from './enrichment.js';
import { splitArtistNorms } from './profile.js';

const USER_AGENT = 'ListenBetter/0.3.0';
const ALGORITHM = 'session_based_days_7500_session_300_contribution_5_threshold_10_limit_100_filter_True_skip_30';
const SIMILAR_URL = 'https://labs.api.listenbrainz.org/similar-artists/json';
const MAX_SIMILAR = 60;
const DAY_MS = 86_400_000;
const DEFAULT_DELAY_MS = 1100;
/** MusicBrainz often answers 503 when it is busy, several times in a row, so one or two tries are not enough. */
const MAX_ATTEMPTS = 6;
/** A longer Retry-After is a request to stay away, not to queue up. */
const MAX_RETRY_AFTER_SECONDS = 30;
/** How long each lookup result stays valid before it is tried again. */
const REFRESH_DAYS: Record<string, number> = { ok: 60, empty: 30, not_found: 30, error: 1 };
const MBID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface SimilarArtist {
  norm: string;
  /** Strength relative to the closest neighbour, 0-1. */
  strength: number;
}

export interface SimilarArtistOptions {
  fetchImpl?: typeof fetch;
  skipDns?: boolean;
  maxArtists?: number;
  delayMs?: number;
  now?: Date;
  /** Checked between lookups so shutdown does not wait for the whole batch. */
  isStopped?: () => boolean;
}

export function primaryArtist(artist: string): string {
  return artist.split(/\s*(?:\/|;|\bwith\b|\bfeat\.?|\bft\.?)\s*|\s+&\s+/i)[0]?.trim() || artist.trim();
}

export function readSimilarArtists(store: Store): Map<string, SimilarArtist[]> {
  const rows = store.database
    .prepare("SELECT artist_norm, similar_json FROM artist_similarity WHERE similar_json <> '[]'")
    .all() as { artist_norm: string; similar_json: string }[];
  const result = new Map<string, SimilarArtist[]>();
  for (const row of rows) {
    try {
      result.set(row.artist_norm, JSON.parse(row.similar_json) as SimilarArtist[]);
    } catch {
      // A malformed cache row contributes no similarity evidence.
    }
  }
  return result;
}

export function parseSimilarArtists(payload: unknown): SimilarArtist[] {
  if (!Array.isArray(payload)) return [];
  const strengths = new Map<string, number>();
  for (const entry of payload as ({ name?: unknown; score?: unknown } | null)[]) {
    if (typeof entry?.name !== 'string' || typeof entry.score !== 'number' || !(entry.score > 0)) continue;
    const norm = normalizeIdentity(entry.name);
    if (norm) strengths.set(norm, Math.max(strengths.get(norm) ?? 0, entry.score));
  }
  const top = Math.max(0, ...strengths.values());
  return [...strengths]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_SIMILAR)
    .map(([norm, score]) => ({ norm, strength: Number(Math.sqrt(score / top).toFixed(4)) }));
}

/** Repeats a MusicBrainz request while the service is busy, waiting longer each time. */
async function fetchWhenAvailable(url: string, options: SimilarArtistOptions): Promise<Response> {
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  for (let attempt = 1; ; attempt++) {
    const response = await fetchMusicBrainz(options.fetchImpl ?? fetch, url, delayMs, USER_AGENT);
    if (response.status !== 503 || attempt >= MAX_ATTEMPTS || options.isStopped?.()) return response;
    const retryAfter = Number(response.headers.get('retry-after')) || 0;
    if (retryAfter > MAX_RETRY_AFTER_SECONDS) return response;
    await response.body?.cancel();
    await sleep(Math.max(attempt * delayMs, retryAfter * 1000));
    if (options.isStopped?.()) return response;
  }
}

async function findArtistMbid(name: string, norm: string, options: SimilarArtistOptions): Promise<string | null> {
  const query = encodeURIComponent(`artist:"${name.replace(/["\\]/g, ' ')}"`);
  const response = await fetchWhenAvailable(`https://musicbrainz.org/ws/2/artist?query=${query}&fmt=json&limit=3`, options);
  if (!response.ok) throw new Error(`MusicBrainz HTTP ${response.status}`);
  const payload = await response.json() as { artists?: { id?: unknown; name?: unknown; score?: unknown }[] };
  const exact = (payload.artists ?? []).filter((artist) =>
    typeof artist.name === 'string' && normalizeIdentity(artist.name) === norm && Number(artist.score) >= 90);
  // Two equally named artists cannot be told apart by name alone.
  if (exact.length !== 1 || typeof exact[0]!.id !== 'string' || !MBID.test(exact[0]!.id)) return null;
  return exact[0]!.id;
}

/** Fetches public similar-artist data for catalog artists that have none yet or whose cache expired. */
export async function refreshSimilarArtists(
  store: Store,
  options: SimilarArtistOptions = {}
): Promise<{ looked: number; resolved: number; failed: number }> {
  const db = store.database;
  const now = options.now ?? new Date();
  const cached = new Map((db.prepare('SELECT artist_norm, mbid, status, fetched_at FROM artist_similarity').all() as
    { artist_norm: string; mbid: string | null; status: string; fetched_at: string }[]).map((row) => [row.artist_norm, row]));
  const known = new Map((db.prepare("SELECT artist_norm, mbid FROM artist_metadata WHERE mbid IS NOT NULL AND status IN ('resolved', 'manual')").all() as
    { artist_norm: string; mbid: string }[]).map((row) => [row.artist_norm, row.mbid]));

  const targets = new Map<string, { name: string; priority: number }>();
  for (const album of store.albums()) {
    const rated = Boolean(album.listeningStatus && album.listeningStatus !== 'unheard');
    if (album.excluded && !rated) continue;
    const name = primaryArtist(album.artist);
    const norm = normalizeIdentity(name);
    if (!norm || isCompilationCredit(norm)) continue;
    const row = cached.get(norm);
    if (row && now.getTime() - Date.parse(row.fetched_at) < (REFRESH_DAYS[row.status] ?? 1) * DAY_MS) continue;
    const priority = rated ? 0 : album.decision?.status === 'selected' ? 1 : album.decision?.status === 'pending' ? 2 : 3;
    if (priority < (targets.get(norm)?.priority ?? Infinity)) targets.set(norm, { name, priority });
  }

  const save = db.prepare(`
    INSERT INTO artist_similarity(artist_norm, artist_name, mbid, status, similar_json, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(artist_norm) DO UPDATE SET
      mbid = COALESCE(excluded.mbid, mbid), status = excluded.status, fetched_at = excluded.fetched_at,
      similar_json = CASE WHEN excluded.status = 'error' THEN similar_json ELSE excluded.similar_json END
  `);
  const summary = { looked: 0, resolved: 0, failed: 0 };
  const queue = [...targets].sort((a, b) => a[1].priority - b[1].priority || a[0].localeCompare(b[0]));
  for (const [norm, { name }] of queue.slice(0, options.maxArtists ?? 25)) {
    if (options.isStopped?.()) break;
    summary.looked++;
    let mbid = cached.get(norm)?.mbid ?? known.get(norm) ??
      splitArtistNorms(name).map((token) => known.get(token)).find(Boolean) ?? null;
    try {
      mbid ??= await findArtistMbid(name, norm, options);
      if (!mbid) {
        save.run(norm, name, null, 'not_found', '[]', now.toISOString());
        continue;
      }
      const { payload } = await fetchSafePublicJson(
        `${SIMILAR_URL}?artist_mbids=${mbid}&algorithm=${ALGORITHM}`,
        { fetchImpl: options.fetchImpl, skipDns: options.skipDns, maxBytes: 1024 * 1024, userAgent: USER_AGENT }
      );
      const similar = parseSimilarArtists(payload);
      save.run(norm, name, mbid, similar.length ? 'ok' : 'empty', JSON.stringify(similar), now.toISOString());
      if (similar.length) summary.resolved++;
    } catch (error) {
      // An interrupted lookup says nothing about the artist, so leave it due.
      if (options.isStopped?.()) break;
      summary.failed++;
      save.run(norm, name, mbid, 'error', '[]', now.toISOString());
      if (summary.failed >= 5 && summary.resolved === 0) {
        console.warn('Similar-artist lookup paused after repeated failures:', error instanceof Error ? error.message : 'unknown error');
        break;
      }
    }
  }
  return summary;
}
