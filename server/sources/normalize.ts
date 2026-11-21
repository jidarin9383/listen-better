import type { Album } from '../../shared/types.js';
import { albumId } from '../policy.js';
import { normalizeIdentity } from './parsers.js';
import { getSourceDefinition } from './registry.js';

const EDITORIAL_SOURCE_IDS = new Set([
  'pitchfork',
  'bandcamp_daily',
  'stereogum',
  'the_quietus'
]);

const EDITORIAL_PREFIX_PATTERNS = [
  /^album\s+of\s+the\s+day\s*[:：\-–—]\s*/i,
  /^album\s+of\s+the\s+week\s*[:：\-–—]\s*/i,
  /^reissue\s+of\s+the\s+week\s*[:：\-–—]\s*/i,
  /^(?:lead\s+|premature\s+evaluation|album\s+)?reviews?\s*[:：\-–—]\s*/i,
  /^premature\s+evaluation\s*[:：\-–—]\s*/i
];

function stripOuterQuotes(raw: string): string {
  const s = cleanText(raw);
  if (s.length >= 2) {
    if ((s.startsWith('“') && s.endsWith('”')) || (s.startsWith('"') && s.endsWith('"'))) {
      return cleanText(s.slice(1, -1));
    }
    if ((s.startsWith('‘') && s.endsWith('’')) || (s.startsWith("'") && s.endsWith("'"))) {
      return cleanText(s.slice(1, -1));
    }
  }
  return s;
}

const TRAILING_REVIEW_TAG_RE =
  /\s*(?:\((?:album\s+review|review|out\s+now)\)|\[(?:album\s+review|review|out\s+now)\])\s*$/i;

const EDITION_SUFFIX_RE =
  /\s*(?:\((?:explicit(?:\s+version)?|deluxe(?:\s+edition)?|expanded(?:\s+edition)?|special\s+edition|collector'?s?\s+edition|anniversary(?:\s+edition)?|remaster(?:ed)?(?:\s+\d{4})?|bonus\s+track\s+version|lp|ep|cd|vinyl|digital)\)|\[(?:explicit|deluxe(?:\s+edition)?|expanded(?:\s+edition)?|remaster(?:ed)?(?:\s+\d{4})?|lp|ep|cd|vinyl)\]|\s+-\s+(?:ep|single|remaster(?:ed)?(?:\s+\d{4})?))+\s*$/i;

const NON_GENRE_EXACT_RE =
  /^(?:album of the (?:day|week)|reissue of the week|reviews?|album reviews?|music reviews?|news|features?|interviews?|columns?|lists?|best new (?:music|albums?)|premature evaluation|uncategorized|general|music|album|lp|ep|single|vinyl|cd|audio cd|digital|import|专辑|黑胶|数字|迷你专辑)$/i;

const NON_ALBUM_ARTICLE_RE =
  /\b(?:unveil(?:s|ed)?|announce(?:s|d)?|tour dates?|festival(?:s)?|interview(?:s)?|obituary|playlist(?:s)?|mixtape roundup|favourite albums?|albums? of the year|best albums? of|month in|rock music for|underground medicine|reissue of the week|tracks? of the week|songs? of the week|premieres?|new video|listen to|stream new|watch now)\b/i;

const COLUMN_PREFIX_RE = /^(?:feedbacker|underground medicine)\b/i;
const COLUMN_SITE_ARTIST_RE = /^(?:the quietus|bandcamp daily|stereogum|pitchfork|various writers|tba|unknown)$/i;

export function cleanText(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanArtistName(raw: string): string {
  let s = cleanText(raw)
    .replace(/^表演者[:：]\s*/i, '')
    .replace(/^by\s+/i, '');
  s = s.replace(/[,:：\-–—]+$/, '').trim();
  s = stripOuterQuotes(s);
  s = s.replace(/[,:：\-–—]+$/, '').trim();
  return s;
}

export function cleanAlbumTitle(raw: string): string {
  let s = cleanText(raw);
  for (const re of EDITORIAL_PREFIX_PATTERNS) {
    s = s.replace(re, '').trim();
  }
  s = s.replace(TRAILING_REVIEW_TAG_RE, '').trim();
  s = s.replace(/[,:：\-–—]+$/, '').trim();
  s = stripOuterQuotes(s);
  s = s.replace(/[,:：\-–—]+$/, '').trim();
  return s;
}

export function canonicalMatchTitle(title: string): string {
  let s = cleanAlbumTitle(title);
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s.replace(EDITION_SUFFIX_RE, '').trim();
  }
  return normalizeIdentity(s || cleanAlbumTitle(title));
}

export function isEditorialSource(sourceId: string): boolean {
  if (EDITORIAL_SOURCE_IDS.has(sourceId)) return true;
  return getSourceDefinition(sourceId)?.role === 'editorial';
}

export function isLikelyNonAlbumArticle(artist: string, title: string, url?: string): boolean {
  const cleanA = cleanText(artist);
  const cleanT = cleanText(title);
  if (!cleanA && !cleanT) return true;
  if (cleanT.length > 130 || cleanA.length > 100) return true;
  if (cleanA && COLUMN_SITE_ARTIST_RE.test(cleanA)) return true;

  let decodedUrl = url ?? '';
  if (decodedUrl) {
    try {
      decodedUrl = decodeURIComponent(decodedUrl);
    } catch {
      // Keep raw URL on malformed percent-encoding
    }
  }
  const urlSlugText = decodedUrl ? cleanText(decodedUrl.replace(/[-_/]+/g, ' ')) : '';
  const combined = `${cleanA} ${cleanT} ${urlSlugText}`;
  if (NON_ALBUM_ARTICLE_RE.test(combined)) return true;
  if (COLUMN_PREFIX_RE.test(cleanT) || (cleanA && COLUMN_PREFIX_RE.test(cleanA))) return true;
  if (/#\d+\b/.test(cleanT) && !/\b(?:vol\.?|part|pt\.?|chapter)\b/i.test(cleanT)) return true;
  return false;
}

export function normalizeGenres(rawGenres: string[], artist?: string, title?: string): string[] {
  const artistNorm = artist ? normalizeIdentity(cleanArtistName(artist)) : '';
  const titleNorm = title ? normalizeIdentity(cleanAlbumTitle(title)) : '';
  const out: string[] = [];
  const seen = new Set<string>();

  for (const raw of rawGenres) {
    const g = cleanText(raw);
    if (!g || g.length > 48) continue;
    if (/^\d{4}$/.test(g)) continue;
    if (NON_GENRE_EXACT_RE.test(g)) continue;
    const norm = normalizeIdentity(g);
    if (!norm) continue;
    if (artistNorm && norm === artistNorm) continue;
    if (titleNorm && norm === titleNorm) continue;
    const key = g.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(g);
    if (out.length >= 8) break;
  }

  return out;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function cleanEditorialSummary(summary: string, artist: string, title: string): string {
  let s = cleanText(summary);
  if (!s) return '';
  for (const re of EDITORIAL_PREFIX_PATTERNS) {
    s = s.replace(re, '').trim();
  }
  const cleanA = cleanArtistName(artist);
  const cleanT = cleanAlbumTitle(title);
  if (cleanA && cleanT) {
    const aRe = escapeRegex(cleanA);
    const tRe = escapeRegex(cleanT);
    const sep = `[\\s,:：\\-–—·/]+`;
    const candidates = [
      new RegExp(`^${aRe}${sep}${tRe}(?:${sep}|\\.\\s*)`, 'i'),
      new RegExp(`^${tRe}${sep}(?:by\\s+)?${aRe}(?:${sep}|\\.\\s*)`, 'i')
    ];
    for (const pattern of candidates) {
      const stripped = s.replace(pattern, '').trim();
      if (stripped !== s && stripped.length >= 15) {
        s = stripped;
        break;
      }
    }
  }
  return s;
}

export function cleanCapturedAlbum(album: Album): Album | null {
  const rawTitle = cleanText(album.title);
  const artist = cleanArtistName(album.artist);
  const title = cleanAlbumTitle(rawTitle);
  if (!artist || !title) return null;

  const isAllEditorialOrScoreless =
    album.sources.length > 0 &&
    album.sources.every((s) => s.score === null || Boolean(s.editorialPick) || isEditorialSource(s.source));

  if (
    isAllEditorialOrScoreless &&
    album.sources.every((s) => s.score === null || Boolean(s.editorialPick)) &&
    isLikelyNonAlbumArticle(artist, rawTitle, album.sources[0]?.url)
  ) {
    return null;
  }

  let format = album.format;
  if (/\breissue(?:\s+of\s+the\s+week)?\b/i.test(rawTitle) && format !== 'Reissue') {
    format = 'Reissue';
  }

  const genres = normalizeGenres(album.genres ?? [], artist, title);
  const sources = album.sources.map((s) => {
    const nextSummary = s.editorialSummary ? cleanEditorialSummary(s.editorialSummary, artist, title) : undefined;
    const nextSnippets = s.reviewSnippets?.map((sn, idx) =>
      idx === 0 && sn.kind === 'critic'
        ? { ...sn, text: cleanEditorialSummary(sn.text, artist, title) || sn.text }
        : sn
    );
    return {
      ...s,
      ...(nextSummary ? { editorialSummary: nextSummary } : {}),
      ...(nextSnippets ? { reviewSnippets: nextSnippets } : {})
    };
  });

  return {
    ...album,
    id: albumId(artist, title),
    artist,
    title,
    format,
    genres,
    sources
  };
}
