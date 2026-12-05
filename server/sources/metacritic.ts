import { load } from 'cheerio';
import type { Album, ChartCapture } from '../../shared/types.js';
import { albumId } from '../policy.js';
import { cleanText } from './normalize.js';
import { CaptureError, cleanImageUrl } from './parsers.js';
import { fetchSafePublicJson, type AdapterFetchOptions } from './server-fetch.js';

const NOISE = /\b(?:box\s+set|complete\s+recordings|live\s+(?:recordings|at|in)|original\s+(?:motion\s+picture\s+)?soundtrack|ost)\b/i;
const NOISE_LABEL = /\(\s*(?:live|soundtrack)\s*\)|\[\s*(?:live|soundtrack)\s*\]|\s+[-–—]\s*(?:live|soundtrack)$/i;
const REISSUE = /\b(?:reissue|remaster(?:ed)?|anniversary|deluxe\s+edition|collector'?s\s+edition|expanded\s+edition|super\s+deluxe)\b/i;

type MusicItem = {
  type?: unknown;
  artists?: unknown;
  title?: unknown;
  releaseDate?: unknown;
  criticScoreSummary?: { score?: unknown; reviewCount?: unknown };
  genres?: unknown;
  image?: { bucketPath?: unknown };
  description?: unknown;
  slug?: unknown;
  artistSlug?: unknown;
};

function namedEntries(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => typeof entry?.name === 'string' && entry.name.trim() ? [entry.name.trim()] : []);
}

function safeSlug(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\p{L}\p{N}_-]+$/u.test(value.trim())
    ? encodeURIComponent(value.trim())
    : undefined;
}

export function parseMetacriticMusicResponse(
  payload: unknown,
  pageUrl: string,
  options?: { now?: Date; maxAgeDays?: number }
): ChartCapture {
  const now = options?.now ?? new Date();
  const observedAt = now.toISOString();
  const earliest = new Date(Date.parse(observedAt.slice(0, 10)) - (options?.maxAgeDays ?? 150) * 86_400_000);
  const data = payload && typeof payload === 'object' && 'data' in payload ? payload.data : null;
  if (!data || typeof data !== 'object' || !('items' in data) || !Array.isArray(data.items)) {
    throw new CaptureError('Metacritic 接口返回结构已变化（缺少 data.items 数组），请检查接口兼容性');
  }
  const items: (MusicItem | null)[] = data.items;
  if (items.length > 0 && !items.some((item) => item?.type === 'music-album')) {
    throw new CaptureError('Metacritic 接口条目结构异常（未识别到 music-album），请检查接口兼容性');
  }
  const albums = new Map<string, Album>();

  for (const item of items) {
    if (item?.type !== 'music-album') continue;
    const artist = namedEntries(item.artists).join(' & ');
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    if (!artist || !title || NOISE.test(title) || NOISE_LABEL.test(title)) continue;

    const releaseDate = item.releaseDate;
    if (typeof releaseDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) continue;
    const released = new Date(releaseDate);
    if (!Number.isFinite(released.getTime()) || released.toISOString().slice(0, 10) !== releaseDate || released < earliest) continue;

    const score = item.criticScoreSummary?.score;
    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 100) continue;
    const id = albumId(artist, title);
    if (albums.has(id)) continue;

    const reviewCount = item.criticScoreSummary?.reviewCount;
    const votes = typeof reviewCount === 'number' && Number.isInteger(reviewCount) && reviewCount >= 0 ? reviewCount : null;
    const path = item.image?.bucketPath;
    const coverUrl = typeof path === 'string' && /^\/(?!\/)/.test(path) && !/\.\.|%2e|[\\?#\s]/i.test(path)
      ? cleanImageUrl(`https://www.metacritic.com/a/img/catalog${path}`)
      : undefined;
    const slug = safeSlug(item.slug);
    const artistSlug = safeSlug(item.artistSlug);
    const url = slug ? `https://www.metacritic.com/music/${slug}/${artistSlug ? `${artistSlug}/` : ''}` : pageUrl;
    let editorialSummary: string | undefined;
    if (typeof item.description === 'string') {
      const $ = load(item.description);
      $('script,style,noscript').remove();
      editorialSummary = cleanText($.root().text()).slice(0, 320) || undefined;
    }

    albums.set(id, {
      id, artist, title, releaseDate, coverUrl,
      format: REISSUE.test(title) ? 'Reissue' : /\bEP\b/i.test(title) ? 'EP' : 'LP',
      genres: [...new Set(namedEntries(item.genres))],
      excluded: false,
      sources: [{
        source: 'metacritic', score, scale: 100, votes, criticScore: score, criticVotes: votes,
        url, observedAt, status: 'ok', collectionMethod: 'server-fetch', sourcePageUrl: pageUrl,
        detailCaptured: true, editorialSummary
      }]
    });
    if (albums.size === 60) break;
  }
  const warnings = items.length && !albums.size
    ? ['Metacritic 已识别到 music-album 条目，但没有条目通过字段、发行日期或专辑类型筛选']
    : [];
  return { source: 'metacritic', pageUrl, observedAt, albums: [...albums.values()], warnings };
}

export async function fetchAndParseMetacritic(
  url: string,
  options?: AdapterFetchOptions & { now?: Date }
): Promise<ChartCapture> {
  const now = options?.now ?? new Date();
  const year = String(now.getUTCFullYear() - (now.getUTCMonth() < 3 ? 1 : 0));
  let target: URL;
  try {
    target = new URL(url.replace(/\{year\}|%7Byear%7D/gi, year));
  } catch (error) {
    throw new CaptureError('Metacritic 目标网址无效', { cause: error });
  }
  if (!target.searchParams.has('releaseYearMin')) target.searchParams.set('releaseYearMin', year);
  const { payload, pageUrl } = await fetchSafePublicJson(target.href, {
    ...options, maxBytes: 4 * 1024 * 1024
  });
  return parseMetacriticMusicResponse(payload, pageUrl, { now });
}
