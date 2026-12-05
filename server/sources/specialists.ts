import { setTimeout as delay } from 'node:timers/promises';
import { load } from 'cheerio';
import type { Album, ChartCapture } from '../../shared/types.js';
import { albumId } from '../policy.js';
import { cleanText } from './normalize.js';
import { CaptureError, cleanImageUrl } from './parsers.js';
import { matchBuiltInSourceByUrl } from './registry.js';
import { fetchSafePublicResponse, type AdapterFetchOptions } from './server-fetch.js';

const USER_AGENT = 'ListenBetter/0.3.0 (+https://github.com/jidarin9383/listen-better)';
const HOSTS = {
  angry_metal_guy: 'angrymetalguy.com',
  rapreviews: 'rapreviews.com',
  post_trash: 'post-trash.com'
};
const PUBLICATIONS = {
  angry_metal_guy: 'Angry Metal Guy',
  rapreviews: 'RapReviews',
  post_trash: 'Post-Trash'
};
type Specialist = keyof typeof HOSTS;

const TITLE_QUOTES = new Map([
  ['「', '」'], ['『', '』'], ['《', '》'], ['“', '”'], ['‘', '’'], ['"', '"'], ["'", "'’"]
]);

function articleUrl(raw: string, source: Specialist, upgradeHttp = false): string | undefined {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.port || url.hostname.replace(/^www\./, '') !== HOSTS[source]) return;
    if (upgradeHttp && url.protocol === 'http:') url.protocol = 'https:';
    if (url.protocol !== 'https:') return;
    url.hash = '';
    return url.href;
  } catch {
    return undefined;
  }
}

// Cheerio repairs unbalanced XML. Check document structure before using its selectors.
function assertWellFormedRssXml(xml: string): void {
  const invalidEntity = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/;
  const token = /<!--(?:[^-]|-(?!-))*-->|<\?[\s\S]*?\?>|(?<cdata><!\[CDATA\[[\s\S]*?\]\]>)|<\/(?<end>[\p{L}_:][\p{L}\p{N}\p{M}_.:-]*)[\t\r\n ]*>|<(?<start>[\p{L}_:][\p{L}\p{N}\p{M}_.:-]*)(?:[\t\r\n ]+[\p{L}_:][\p{L}\p{N}\p{M}_.:-]*[\t\r\n ]*=[\t\r\n ]*(?:"[^"<]*"|'[^'<]*'))*[\t\r\n ]*(?<empty>\/?)>|(?<text>[^<]+)/uy;
  const open: string[] = [];
  let seenRoot = false;
  let index = xml.startsWith('\uFEFF') ? 1 : 0;
  const invalidXml = () => new CaptureError('RSS 响应包含畸形 XML');
  while (index < xml.length) {
    token.lastIndex = index;
    const match = token.exec(xml);
    if (!match?.groups) throw invalidXml();
    index = token.lastIndex;
    const { cdata, end, start, empty, text } = match.groups;
    if (start) {
      // The tokenizer allows ampersands in start tags only inside quoted attributes.
      if (invalidEntity.test(match[0])) throw invalidXml();
      if (!open.length) {
        if (seenRoot) throw invalidXml();
        seenRoot = true;
      }
      if (!empty) open.push(start);
    } else if (end) {
      if (open.pop() !== end) throw invalidXml();
    } else if (text) {
      if (invalidEntity.test(text) || text.includes(']]>') || (!open.length && /[^\t\r\n ]/.test(text))) {
        throw invalidXml();
      }
    } else if (cdata && !open.length) {
      throw invalidXml();
    }
  }
  if (!seenRoot || open.length) throw invalidXml();
}

function feedItems(xml: string) {
  assertWellFormedRssXml(xml);
  const $ = load(xml, { xmlMode: true });
  const channel = $.root().children('rss').children('channel');
  if (!channel.length) throw new CaptureError('响应不包含 RSS 频道');
  return channel.children('item').toArray().map((item) => {
    const el = $(item);
    return {
      headline: cleanText(el.children('title').first().text()),
      link: el.children('link').first().text().trim(),
      categories: el.children('category').map((_, tag) => cleanText($(tag).text())).get(),
      bodies: [el.children('content\\:encoded').first().text(), el.children('description').first().text()]
        .map((html) => load(html, {}, false)),
      media: el.find('media\\:content, media\\:thumbnail, enclosure[type^="image/"]')
        .map((_, image) => $(image).attr('url')).get()
    };
  });
}

function splitTitle(headline: string, separator: RegExp) {
  const match = separator.exec(headline);
  if (!match) return;
  const artist = headline.slice(0, match.index).trim();
  let title = headline.slice(match.index + match[0].length).trim();
  const closingQuotes = TITLE_QUOTES.get(title.charAt(0));
  if (title.length > 1 && closingQuotes?.includes(title.slice(-1))) {
    title = title.slice(1, -1).trim();
  }
  if (artist && title) return { artist, title };
}

function reviewSummary($: ReturnType<typeof load>, selector = 'p', allowPlainText = false) {
  const paragraphs = $(selector).map((_, node) => cleanText($(node).text())).get();
  if (!paragraphs.length && allowPlainText) paragraphs.push(cleanText($.root().text()));
  return paragraphs.find((text) => text.length >= 25 &&
    !/^(?:by\s|rating\s*[:：]|overall score\b|total vibes\b|the post\b)/i.test(text))?.slice(0, 360);
}

function imageUrl(candidates: (string | undefined)[]): string | undefined {
  for (const candidate of candidates) {
    const url = cleanImageUrl(candidate);
    if (url && !new URL(url).username && !new URL(url).password) return url;
  }
}

function feedReview(item: ReturnType<typeof feedItems>[number]) {
  return {
    summary: item.bodies.map(($) => reviewSummary($, 'p', true)).find(Boolean),
    coverUrl: imageUrl([
      ...item.media,
      ...item.bodies.flatMap(($) => $('img').map((_, image) => $(image).attr('src')).get())
    ])
  };
}

function newCapture(source: Specialist, pageUrl: string): ChartCapture {
  return { source, pageUrl, observedAt: new Date().toISOString(), albums: [], warnings: [] };
}

function addAlbum(capture: ChartCapture, source: Specialist, identity: { artist: string; title: string },
  url: string, metadata: {
    summary?: string; coverUrl?: string; genres?: string[]; ep?: boolean; score?: number;
  }): void {
  const { artist, title } = identity;
  const id = albumId(artist, title);
  if (capture.albums.some((album) => album.id === id)) return;
  const { score, summary, coverUrl, genres: explicitGenres = [], ep } = metadata;
  const genres = explicitGenres.length ? explicitGenres
    : source === 'angry_metal_guy' ? ['Metal']
    : source === 'rapreviews' ? ['Hip Hop'] : [];
  capture.albums.push({
    id, artist, title, releaseDate: '', format: ep || /\bEP\b/i.test(title) ? 'EP' : 'LP',
    coverUrl, genres, excluded: false,
    sources: [{
      source, url, observedAt: capture.observedAt, sourcePageUrl: capture.pageUrl,
      score: score ?? null, scale: source === 'angry_metal_guy' ? 5 : 10, votes: null,
      status: 'ok', collectionMethod: 'server-fetch',
      rawGenres: [...genres],
      ...(genres.length ? { tagEvidenceLevel: explicitGenres.length ? 'album' : 'media-prior' } : {}),
      detailCaptured: source !== 'rapreviews' || score !== undefined,
      ...(score !== undefined ? { criticScore: score, criticVotes: 1 } : {}),
      ...(source === 'post_trash' ? { editorialPick: true } : {}),
      ...(summary ? {
        editorialSummary: summary,
        reviewSnippets: [{ kind: 'critic', publication: PUBLICATIONS[source], score: score ?? null, text: summary }]
      } : {})
    }]
  });
}

function validScore(raw: string | undefined, scale: number): number | undefined {
  const value = raw?.trim();
  if (!value || !/^\d+(?:\.\d+)?$/.test(value)) return;
  const score = Number(value);
  if (score >= 0 && score <= scale) return score;
}

function reviewText($: ReturnType<typeof load>): string {
  $('br, p, div, section, h1, h2, h3, tr').after(' ');
  const body = $('body');
  return cleanText(body.length ? body.text() : $.root().text());
}

export function parseAngryMetalGuyFeed(xml: string, pageUrl: string): ChartCapture {
  const source = 'angry_metal_guy';
  const capture = newCapture(source, pageUrl);
  for (const item of feedItems(xml)) {
    const { headline, categories, bodies } = item;
    if (/\[Things You Might Have Missed|\b(?:Roundup|Best of|Year in Review|Top\s+)/i.test(headline)) continue;
    const identity = splitTitle(headline.replace(/\s+Review$/i, ''), /\s+[–—-]\s+/);
    const url = articleUrl(item.link, source);
    if (!identity || !url) continue;
    const bodyScore = bodies.map(($) => validScore(
      /\bRating\s*[:：]\s*(\d(?:\.\d)?)\s*\/\s*5(?:\.0)?(?!\d|\.\d)/i.exec(reviewText($))?.[1], 5
    )).find((score) => score !== undefined);
    const categoryScore = categories.filter((tag) => /^[0-5]\.[05]$/.test(tag))
      .map((tag) => validScore(tag, 5)).find((value) => value !== undefined);
    const score = bodyScore ?? categoryScore;
    if (score === undefined) continue;
    const identityTags = [identity.artist.toLowerCase(), identity.title.toLowerCase()];
    const genres = [...new Set(categories.filter((tag) =>
      !/^(?:Reviews?|Metal|\d{4}|[A-Z][a-z]{2}\d{2}|\d\.\d)$/i.test(tag) &&
      !identityTags.includes(tag.toLowerCase()) &&
      /\b(?:metal(?:core)?|rock|punk|hardcore|grind(?:core)?|sludge|doom|djent|crust|shoegaze|blackgaze|ambient|drone|noise|industrial|dungeon synth|deathcore|screamo)\b/i.test(tag)
    ))].slice(0, 4);
    addAlbum(capture, source, identity, url, { ...feedReview(item), score, genres });
  }
  return capture;
}

function rapGenreCategories(categories: string[], identity: { artist: string; title: string }): string[] {
  const identities = [identity.artist.toLowerCase(), identity.title.toLowerCase()];
  return [...new Set(categories.filter((tag) => !identities.includes(tag.toLowerCase()) &&
    /^(?:(?:(?:alternative|conscious|east coast|west coast|hardcore|industrial|instrumental|jazz|old school|southern|underground) )?(?:hip[- ]hop|rap)|boom[- ]bap|trap|drill|grime|g[- ]funk|r&b|neo[- ]soul)$/i.test(tag)
  ))];
}

export function parseRapReviewsFeed(xml: string, pageUrl: string): ChartCapture {
  const source = 'rapreviews';
  const capture = newCapture(source, pageUrl);
  for (const item of feedItems(xml)) {
    if (item.categories.some((tag) => /^Single$/i.test(tag)) ||
        !item.categories.some((tag) => /^Reviews?$/i.test(tag))) continue;
    const identity = splitTitle(item.headline, /\s*::\s*/);
    const url = articleUrl(item.link, source);
    if (!identity || !url) continue;
    addAlbum(capture, source, identity, url, {
      ...feedReview(item), ep: item.categories.some((tag) => /^EP$/i.test(tag)),
      genres: rapGenreCategories(item.categories, identity)
    });
  }
  return capture;
}

export function parseRapReviewsDetail(html: string, detailUrl: string): ChartCapture {
  const source = 'rapreviews';
  const capture = newCapture(source, detailUrl);
  const url = articleUrl(detailUrl, source);
  if (!url) throw new CaptureError('网址不是 RapReviews 的详情页');
  const $ = load(html);
  $('script, style, noscript').remove();
  const identity = [...$('h1').toArray(), ...$('title').toArray()].map((element) =>
    splitTitle(cleanText($(element).text()).replace(/\s+[-–—|]\s+RapReviews$/i, ''), /\s*::\s*/)
  ).find(Boolean);
  const ratingValue = '[itemprop="ratingValue"]';
  const review = $('[itemprop="reviewBody"], .entry-content, article, main');
  const structuredRating = $('[itemprop="reviewRating"] [itemprop="ratingValue"], .score[itemprop="ratingValue"]');
  const standaloneRating = (review.length ? review : $('body')).find(ratingValue);
  const structuredScore = [...structuredRating.toArray(), ...standaloneRating.toArray()]
    .map((element) => validScore($(element).attr('content'), 10) ?? validScore($(element).text(), 10))
    .find((score) => score !== undefined);
  const plain = reviewText($);
  const score = structuredScore ?? [
    /\bOverall Score\s*[:：]?\s*(\d+(?:\.\d+)?)(?!\d|\.\d)/i,
    /(?<![\w.+-])(\d+(?:\.\d+)?)\s*Overall Score\b/i,
    /\bTOTAL Vibes:\s*(\d+(?:\.\d+)?)\s*(?:of|\/)\s*10(?!\d|\.\d)/i
  ].map((pattern) => validScore(pattern.exec(plain)?.[1], 10)).find((value) => value !== undefined);
  if (!identity || score === undefined) {
    capture.warnings.push('RapReviews 详情页缺少专辑标识或有效评分');
    return capture;
  }
  const summary = reviewSummary($, '[itemprop="reviewBody"] p, .entry-content p, article p, main p') ??
    reviewSummary($);
  const coverUrl = imageUrl([
    $('meta[property="og:image"]').attr('content'),
    ...$('[itemprop="reviewBody"] img, .entry-content img, article img')
      .map((_, image) => $(image).attr('src')).get()
  ]);
  const structuredGenres = $('[itemprop="genre"]').map((_, element) =>
    cleanText($(element).attr('content') ?? $(element).text())
  ).get().filter(Boolean);
  const categoryGenres = rapGenreCategories(
    $('a[rel~="tag"], a[rel~="category"]').map((_, element) => cleanText($(element).text())).get(),
    identity
  );
  const genres = [...new Set([...structuredGenres, ...categoryGenres])];
  addAlbum(capture, source, identity, url, { score, summary, coverUrl, genres });
  return capture;
}

export function parsePostTrashFeed(xml: string, pageUrl: string): ChartCapture {
  const source = 'post_trash';
  const capture = newCapture(source, pageUrl);
  const suffix = /\|\s*Album\s+Review\s*$/i;
  for (const item of feedItems(xml)) {
    if (!suffix.test(item.headline) || /\bReissue\b/i.test(item.headline)) continue;
    const identity = splitTitle(item.headline.replace(suffix, ''), /\s+[-–—]\s+/);
    const url = articleUrl(item.link, source, true);
    if (!identity || !url) continue;
    addAlbum(capture, source, identity, url, feedReview(item));
  }
  return capture;
}

async function fetchSpecialist(url: string, source: Specialist, format: 'rss' | 'html', options?: AdapterFetchOptions) {
  const response = await fetchSafePublicResponse(url, {
    ...options, format, timeoutMs: options?.timeoutMs ?? 15_000, maxBytes: 4 * 1024 * 1024,
    allowUrl: (candidate) => Boolean(articleUrl(candidate.href, source)),
    headers: {
      'User-Agent': USER_AGENT,
      Accept: format === 'rss' ? 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8' : 'text/html'
    }
  });
  if (!response.ok) throw new CaptureError(`${PUBLICATIONS[source]} 请求失败 (HTTP ${response.status})`);
  return response;
}

export async function fetchAndParseAngryMetalGuy(url: string, options?: AdapterFetchOptions): Promise<ChartCapture> {
  const response = await fetchSpecialist(url, 'angry_metal_guy', 'rss', options);
  return parseAngryMetalGuyFeed(response.body, response.url);
}

export async function fetchRapReviewsDetail(url: string, options?: AdapterFetchOptions): Promise<ChartCapture> {
  const response = await fetchSpecialist(url, 'rapreviews', 'html', options);
  return parseRapReviewsDetail(response.body, response.url);
}

function mergeRapReview(feed: Album, detail: Album): Album {
  const original = feed.sources[0]!;
  const reviewed = detail.sources[0]!;
  return {
    ...feed,
    coverUrl: detail.coverUrl ?? feed.coverUrl,
    sources: [{
      ...original, ...reviewed, sourcePageUrl: original.sourcePageUrl,
      editorialSummary: reviewed.editorialSummary ?? original.editorialSummary,
      reviewSnippets: reviewed.reviewSnippets ?? original.reviewSnippets?.map((snippet) => ({
        ...snippet, score: reviewed.score
      }))
    }]
  };
}

export async function fetchAndParseRapReviews(
  url: string, options?: AdapterFetchOptions & { detailDelayMs?: number; maxDetailFetches?: number }
): Promise<ChartCapture> {
  const response = await fetchSpecialist(url, 'rapreviews', 'rss', options);
  const capture = parseRapReviewsFeed(response.body, response.url);
  let attempted = 0;
  for (const [index, album] of capture.albums.entries()) {
    if (attempted >= (options?.maxDetailFetches ?? 6)) break;
    const link = album.sources[0]!.url;
    const match = matchBuiltInSourceByUrl(link);
    if (match?.sourceId !== 'rapreviews' || match.kind !== 'detail') continue;
    const wait = options?.detailDelayMs ?? 250;
    if (attempted++ > 0 && wait > 0) await delay(wait);
    try {
      const detail = await fetchRapReviewsDetail(link, options);
      const reviewed = detail.albums[0];
      if (reviewed?.id !== album.id) throw new CaptureError(detail.warnings[0] ?? '详情与订阅的专辑标识不符');
      capture.albums[index] = mergeRapReview(album, reviewed);
    } catch {
      capture.warnings.push(`RapReviews 详情未获取有效评分：${link}`);
    }
  }
  return capture;
}

export async function fetchAndParsePostTrash(url: string, options?: AdapterFetchOptions): Promise<ChartCapture> {
  const response = await fetchSpecialist(url, 'post_trash', 'rss', options);
  return parsePostTrashFeed(response.body, response.url);
}
