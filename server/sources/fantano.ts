import { load } from 'cheerio';
import type { Album, ChartCapture } from '../../shared/types.js';
import { albumId } from '../policy.js';
import { cleanText } from './normalize.js';
import { CaptureError, cleanImageUrl } from './parsers.js';
import { fetchSafePublicResponse, type AdapterFetchOptions } from './server-fetch.js';

const REVIEW = /\b(?:ALBUM|EP|MIXTAPE)\s+REVIEW\b/i;
const SCORE_LINE = /^(?:(?:score|rating)\s*[:=–—-]\s*)?(\d+(?:\.\d+)?)\s*\/\s*10[.!]?$/i;
const NOT_GOOD_LINE = /^(?:(?:score|rating)\s*[:=–—-]\s*)?NOT\s+GOOD[.!]?$/i;

function reviewLines(description: string): string[] {
  return description.split(/\r?\n/).map((line) => line.trim()).filter((line) =>
    line &&
      !/https?:\/\/|www\./i.test(line) &&
      !/^(?:\[?\d{1,2}:\d{2}\b|@|#|(?:follow|subscribe|support|join|watch|listen)\b)/i.test(line) &&
      !/^[=*_–—-]+$/.test(line) &&
      !/^(?:videos? edited by|y'all know this is just my opinion|(?:least )?fav(?:orite)? tracks?)\b/i.test(line) &&
      !/\s\/\s\d{4}\s\/\s/.test(line) &&
      !/^(?:socials?|twitter|instagram|tiktok|facebook|patreon|twitch|merch|discord|sponsor(?:ed|ship|s)?|promo(?:tion)?)\b/i.test(line)
  );
}

function isNotGoodRating(line: string): boolean {
  return NOT_GOOD_LINE.test(line) ||
    (line === line.toUpperCase() && /^THIS\s+.+\s+IS\s+NOT\s+GOOD[.!]?$/.test(line));
}

function watchUrl(href: string | undefined, videoId: string): string | undefined {
  if (href) {
    try {
      const url = new URL(href);
      if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
    } catch {
      // Fall back to the video ID when the alternate link is invalid.
    }
  }
  return /^[\w-]+$/.test(videoId) ? `https://www.youtube.com/watch?v=${videoId}` : undefined;
}

export function parseFantanoFeed(xml: string, pageUrl: string): ChartCapture {
  const $ = load(xml, { xmlMode: true });
  const observedAt = new Date().toISOString();
  const albums = new Map<string, Album>();
  for (const entry of $('entry').toArray()) {
    const el = $(entry);
    const headline = el.children('title').first().text().trim();
    const review = REVIEW.exec(headline);
    if (!review || /\bCLASSIC\b/i.test(headline)) continue;
    const label = headline.slice(0, review.index).trim().replace(/[(/\[–—-]+$/, '').trim();
    const identity = /^(.+?)\s+[-—–]\s+(.+)$/.exec(label);
    const artist = identity?.[1]?.trim();
    const title = identity?.[2]?.trim();
    if (!artist || !title) continue;

    const lines = reviewLines(el.find('media\\:description').first().text());
    const numericScore = lines.map((line) => SCORE_LINE.exec(line)?.[1])
      .find((value) => value !== undefined && /^(?:10|[0-9])$/.test(value));
    const notGood = numericScore === undefined && lines.some(isNotGoodRating);
    if (numericScore === undefined && !notGood) continue;
    const score = notGood ? 2 : Number(numericScore);
    const url = watchUrl(el.children('link[rel="alternate"]').first().attr('href'), el.children('yt\\:videoId').first().text().trim());
    if (!url) continue;

    const id = albumId(artist, title);
    if (albums.has(id)) continue;
    const summary = cleanText(lines.filter((line) => !SCORE_LINE.test(line) && !isNotGoodRating(line)).join(' ')).slice(0, 300);
    albums.set(id, {
      id, artist, title, releaseDate: '',
      format: /\bEP\s+REVIEW\b/i.test(headline) ? 'EP' : 'LP',
      coverUrl: cleanImageUrl(el.find('media\\:thumbnail').first().attr('url')),
      genres: [], excluded: false,
      sources: [{
        source: 'fantano', score, scale: 10, votes: null, criticScore: score, criticVotes: 1,
        url, observedAt, status: 'ok', collectionMethod: 'server-fetch', sourcePageUrl: pageUrl,
        detailCaptured: true,
        ...(notGood ? { notes: 'The Needle Drop: NOT GOOD' } : {}),
        ...(summary ? { editorialSummary: summary } : {}),
        ...(summary.length >= 40 ? {
          reviewSnippets: [{ kind: 'critic', publication: 'The Needle Drop', score, text: summary }]
        } : {})
      }]
    });
  }
  return {
    source: 'fantano', pageUrl, observedAt, albums: [...albums.values()],
    warnings: $('feed').length ? [] : ['响应不包含 Atom 订阅']
  };
}

export async function fetchAndParseFantano(url: string, options?: AdapterFetchOptions): Promise<ChartCapture> {
  const response = await fetchSafePublicResponse(url, {
    ...options, format: 'rss', timeoutMs: options?.timeoutMs ?? 15_000, maxBytes: 4 * 1024 * 1024,
    headers: { Accept: 'application/atom+xml, application/xml;q=0.9' }
  });
  if (!response.ok) throw new CaptureError(`Fantano 请求失败 (HTTP ${response.status})`);
  const capture = parseFantanoFeed(response.body, response.url);
  if (capture.warnings.length) throw new CaptureError(capture.warnings[0]);
  return capture;
}
