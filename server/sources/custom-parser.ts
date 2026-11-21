import { load } from 'cheerio';
import { z } from 'zod';
import { sanitizeReviewSnippet } from '../../shared/review-evidence.js';
import type { Album, ChartCapture, PatrolSelectorConfig, ReviewSnippet } from '../../shared/types.js';
import { getAiApiKey, getAiSettings, type LlmClient } from '../ai/client.js';
import { albumId } from '../policy.js';
import type { Store } from '../store.js';
import { parseCapturedPage } from './charts.js';
import { cleanCapturedAlbum } from './normalize.js';
import { CaptureError, cleanImageUrl, extractStreamingLinks, isChallenge, parseReleaseDate } from './parsers.js';
import { customSourceIdForUrl, getSourceDefinition, matchBuiltInSourceByUrl } from './registry.js';
import { parseRssFeed } from './rss.js';

const clean = (value: string): string => value.replace(/\s+/g, ' ').trim();

const INTERSTITIAL_SELECTOR =
  '#challenge-form, #challenge-running, #cf-challenge-running, #challenge-stage, .cf-browser-verification, #challenge-error-text, #challenge-body-text, #cf-wrapper';
const TURNSTILE_SELECTOR =
  '#turnstile-wrapper, .cf-turnstile, iframe[src*="challenges.cloudflare.com"], input[name="cf-turnstile-response"]';
const CHALLENGE_ERROR = '当前页面仍需要验证，请在独立浏览器中完成后再收录';

function splitArtistTitle(raw: string): { artist: string; title: string } | null {
  const s = clean(raw);
  for (const sep of [' — ', ' – ', ' - ', ' | ']) {
    const idx = s.indexOf(sep);
    if (idx > 0) {
      const artist = clean(s.slice(0, idx));
      const title = clean(s.slice(idx + sep.length));
      if (artist && title) return { artist, title };
    }
  }
  const byMatch = /^(.+?)\s+by\s+(.+?)$/i.exec(s);
  if (byMatch) {
    return { artist: clean(byMatch[2]!), title: clean(byMatch[1]!) };
  }
  return null;
}

function parseOptionalScore(rawText: string): { score: number | null; scale: number } {
  const s = clean(rawText).replace(',', '.');
  if (!s) return { score: null, scale: 10 };
  const slashMatch = /(\d+(?:\.\d+)?)\s*\/\s*(5|10|100)\b/.exec(s);
  if (slashMatch) {
    const score = Number(slashMatch[1]);
    const scale = Number(slashMatch[2]);
    if (Number.isFinite(score) && score >= 0 && score <= scale) {
      return { score: Math.round(score * 100) / 100, scale };
    }
  }
  const numMatch = /\b(\d+(?:\.\d+)?)\b/.exec(s);
  if (numMatch) {
    const score = Number(numMatch[1]);
    if (Number.isFinite(score) && score >= 0 && score <= 100) {
      const scale = score > 10 ? 100 : 10;
      return { score: Math.round(score * 100) / 100, scale };
    }
  }
  return { score: null, scale: 10 };
}

function resolveItemUrl(href: string | undefined, pageUrl: string): string {
  if (!href) return pageUrl;
  try {
    const u = new URL(href, pageUrl);
    if ((u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password) {
      u.hash = '';
      return u.href;
    }
  } catch {
    // Fallback below
  }
  return pageUrl;
}

function parseBySelectors(
  $: ReturnType<typeof load>,
  pageUrl: string,
  sourceId: string,
  config: PatrolSelectorConfig,
  observedAt: string
): { albums: Album[]; warnings: string[] } {
  const warnings: string[] = [];
  const rows = $(config.itemSelector).toArray();
  if (rows.length > 60) warnings.push('本次只收录当前页面的前 60 个条目');

  const sourceDef = getSourceDefinition(sourceId);
  const byKey = new Map<string, Album>();

  for (const el of rows.slice(0, 60)) {
    const node = $(el);
    const titleNode = node.find(config.titleSelector).first();
    const rawTitle = clean((titleNode.length ? titleNode : node.is(config.titleSelector) ? node : $()).text());
    let title = rawTitle;
    let artist = config.artistSelector ? clean(node.find(config.artistSelector).first().text()) : '';

    if (!artist && title) {
      const split = splitArtistTitle(title);
      if (split) {
        artist = split.artist;
        title = split.title;
      }
    }
    if (!artist || !title) continue;

    const scoreRaw = config.scoreSelector ? clean(node.find(config.scoreSelector).first().text()) : '';
    const { score, scale } = parseOptionalScore(scoreRaw);

    const linkHref =
      (config.linkSelector
        ? node.find(config.linkSelector).first().attr('href') || node.find(config.linkSelector).find('a[href]').first().attr('href')
        : undefined) ||
      titleNode.attr('href') ||
      titleNode.find('a[href]').first().attr('href') ||
      titleNode.closest('a[href]').attr('href') ||
      node.find('a[href]').first().attr('href');
    const url = resolveItemUrl(linkHref, pageUrl);
    const id = albumId(artist, title);
    const dedupKey = url !== pageUrl ? url : id;
    if (byKey.has(dedupKey)) continue;

    const summaryRaw = config.summarySelector ? clean(node.find(config.summarySelector).first().text()) : '';
    const editorialSummary = summaryRaw ? summaryRaw.slice(0, 260) : undefined;
    const reviewSnippets: ReviewSnippet[] = [];
    if (summaryRaw.length >= 15) {
      const snippet = sanitizeReviewSnippet(
        { ...(sourceDef ? { publication: sourceDef.name } : {}), text: summaryRaw.slice(0, 320), kind: 'critic' },
        sourceId
      );
      if (snippet) reviewSnippets.push(snippet);
    }

    const coverEl = node.find('img').first();
    const coverUrl = cleanImageUrl(coverEl.attr('data-src') || coverEl.attr('src'), );
    const resolvedCover = coverUrl ?? (() => {
      const rawSrc = coverEl.attr('data-src') || coverEl.attr('src');
      if (!rawSrc) return undefined;
      try {
        return cleanImageUrl(new URL(rawSrc, pageUrl).href);
      } catch {
        return undefined;
      }
    })();

    const capturedLinks = extractStreamingLinks($, node);
    byKey.set(dedupKey, {
      id,
      artist,
      title,
      releaseDate: '',
      format: /\bEP\b/i.test(title) ? 'EP' : 'LP',
      ...(resolvedCover ? { coverUrl: resolvedCover } : {}),
      genres: [],
      ...(capturedLinks ? { capturedLinks } : {}),
      excluded: false,
      sources: [
        {
          source: sourceId,
          url,
          score,
          scale,
          votes: null,
          ...(score === null ? { editorialPick: true } : {}),
          ...(editorialSummary ? { editorialSummary } : {}),
          ...(reviewSnippets.length ? { reviewSnippets } : {}),
          observedAt,
          status: 'ok',
          collectionMethod: 'browser-capture',
          sourcePageUrl: pageUrl
        }
      ]
    });
  }

  return { albums: [...byKey.values()], warnings };
}

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  return v !== undefined && v !== null ? [v] : [];
}

function readLdNames(val: unknown): string[] {
  const out: string[] = [];
  for (const item of asArray(val)) {
    if (typeof item === 'string' && clean(item)) {
      out.push(clean(item));
    } else if (item && typeof item === 'object') {
      const name = (item as { name?: unknown }).name;
      if (typeof name === 'string' && clean(name)) out.push(clean(name));
    }
  }
  return out;
}

function isLdType(node: Record<string, unknown>, target: string): boolean {
  const types = asArray(node['@type']).map((x) => String(x).toLowerCase());
  return types.some((t) => t === target.toLowerCase() || t.endsWith(`/${target.toLowerCase()}`));
}

function parseJsonLdAlbums(
  rawScripts: string[],
  pageUrl: string,
  sourceId: string,
  observedAt: string
): Album[] {
  const nodes: Record<string, unknown>[] = [];
  const walk = (item: unknown): void => {
    if (!item || typeof item !== 'object') return;
    if (Array.isArray(item)) {
      item.forEach(walk);
      return;
    }
    const rec = item as Record<string, unknown>;
    nodes.push(rec);
    if (rec['@graph']) walk(rec['@graph']);
    if (rec.itemListElement) walk(rec.itemListElement);
    if (rec.mainEntity) walk(rec.mainEntity);
    if (rec.item && typeof rec.item === 'object') walk(rec.item);
  };

  for (const raw of rawScripts) {
    try {
      walk(JSON.parse(raw));
    } catch {
      // Ignore invalid JSON-LD script blocks
    }
  }

  const byKey = new Map<string, Album>();
  const sourceDef = getSourceDefinition(sourceId);

  for (const rec of nodes) {
    let albumObj: Record<string, unknown> | null = null;
    let ratingObj: Record<string, unknown> | null = null;
    let reviewBody = '';

    if (isLdType(rec, 'Review')) {
      const reviewed = rec.itemReviewed;
      if (reviewed && typeof reviewed === 'object' && !Array.isArray(reviewed)) {
        albumObj = reviewed as Record<string, unknown>;
      } else {
        albumObj = rec;
      }
      if (rec.reviewRating && typeof rec.reviewRating === 'object') {
        ratingObj = rec.reviewRating as Record<string, unknown>;
      }
      if (typeof rec.reviewBody === 'string') reviewBody = clean(rec.reviewBody);
      else if (typeof rec.description === 'string') reviewBody = clean(rec.description);
    } else if (isLdType(rec, 'MusicAlbum')) {
      albumObj = rec;
      if (rec.aggregateRating && typeof rec.aggregateRating === 'object') {
        ratingObj = rec.aggregateRating as Record<string, unknown>;
      }
      if (typeof rec.description === 'string') reviewBody = clean(rec.description);
    }

    if (!albumObj) continue;
    const title = typeof albumObj.name === 'string' ? clean(albumObj.name) : '';
    const artist = readLdNames(albumObj.byArtist ?? albumObj.creator).join(' / ');
    if (!artist || !title) continue;

    let score: number | null = null;
    let scale = 10;
    let votes: number | null = null;
    if (ratingObj) {
      const rawVal = Number(ratingObj.ratingValue);
      const rawBest = Number(ratingObj.bestRating);
      if (Number.isFinite(rawVal) && rawVal >= 0) {
        scale = Number.isFinite(rawBest) && rawBest > 0 ? rawBest : rawVal > 10 ? 100 : 10;
        if (rawVal <= scale) score = Math.round(rawVal * 100) / 100;
      }
      const rawCount = Number(ratingObj.ratingCount ?? ratingObj.reviewCount);
      if (Number.isFinite(rawCount) && rawCount >= 0) votes = Math.round(rawCount);
    }

    const url = resolveItemUrl(
      typeof (albumObj.url ?? rec.url) === 'string' ? String(albumObj.url ?? rec.url) : undefined,
      pageUrl
    );
    const id = albumId(artist, title);
    const key = url !== pageUrl ? url : id;
    if (byKey.has(key)) continue;

    const releaseRaw = typeof (albumObj.datePublished ?? rec.datePublished) === 'string'
      ? String(albumObj.datePublished ?? rec.datePublished)
      : '';
    const releaseDate = parseReleaseDate(releaseRaw);
    const genres = asArray(albumObj.genre)
      .filter((g): g is string => typeof g === 'string')
      .map((g) => clean(g))
      .filter(Boolean)
      .slice(0, 6);
    const rawImg = albumObj.image ?? rec.image;
    const imgUrlStr =
      typeof rawImg === 'string'
        ? rawImg
        : rawImg && typeof rawImg === 'object' && typeof (rawImg as { url?: unknown }).url === 'string'
          ? (rawImg as { url: string }).url
          : undefined;
    const coverUrl = imgUrlStr ? cleanImageUrl(resolveItemUrl(imgUrlStr, pageUrl)) : undefined;

    const reviewSnippets: ReviewSnippet[] = [];
    if (reviewBody.length >= 15) {
      const snippet = sanitizeReviewSnippet(
        { ...(sourceDef ? { publication: sourceDef.name } : {}), text: reviewBody.slice(0, 320), kind: 'critic' },
        sourceId
      );
      if (snippet) reviewSnippets.push(snippet);
    }

    byKey.set(key, {
      id,
      artist,
      title,
      releaseDate,
      format: /\bEP\b/i.test(title) ? 'EP' : 'LP',
      ...(coverUrl ? { coverUrl } : {}),
      genres,
      excluded: false,
      sources: [
        {
          source: sourceId,
          url,
          score,
          scale,
          votes,
          ...(score === null ? { editorialPick: true } : {}),
          ...(reviewBody ? { editorialSummary: reviewBody.slice(0, 260) } : {}),
          ...(reviewSnippets.length ? { reviewSnippets } : {}),
          observedAt,
          status: 'ok',
          collectionMethod: 'browser-capture',
          sourcePageUrl: pageUrl
        }
      ]
    });
  }

  return [...byKey.values()];
}

const aiExtractSchema = z.object({
  albums: z
    .array(
      z.object({
        artist: z.string().trim().min(1).max(160),
        title: z.string().trim().min(1).max(200),
        url: z.string().trim().max(400).nullable().optional(),
        score: z.number().min(0).max(100).nullable().optional(),
        scale: z.number().min(1).max(100).nullable().optional(),
        releaseDate: z.string().trim().max(32).nullable().optional(),
        genres: z.array(z.string().trim().min(1).max(50)).max(5).optional(),
        summary: z.string().trim().max(260).nullable().optional()
      })
    )
    .max(30)
});

function buildPageOutlineForAi($: ReturnType<typeof load>, pageUrl: string): string {
  const lines: string[] = [];
  $('a[href]').each((_, a) => {
    const el = $(a);
    const txt = clean(el.text());
    const href = el.attr('href');
    if (txt && href && txt.length >= 2 && txt.length <= 140) {
      el.text(`${txt} [href:${resolveItemUrl(href, pageUrl)}]`);
    }
  });
  const bodyText = clean($('main, article, body').first().text() || $.root().text());
  lines.push(bodyText);
  return lines.join('\n').slice(0, 12_000);
}

export interface CustomParseOptions {
  sourceId?: string;
  parserMode?: 'builtin' | 'rss' | 'selector' | 'ai_extract';
  selectorConfig?: PatrolSelectorConfig;
  store?: Store;
  llm?: LlmClient;
}

export async function parseCustomCapturedPage(
  html: string,
  pageUrl: string,
  options?: CustomParseOptions
): Promise<ChartCapture> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(pageUrl);
  } catch {
    throw new CaptureError('无效的网页地址');
  }
  if ((parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') || parsedUrl.username || parsedUrl.password) {
    throw new CaptureError('仅支持无凭据的 HTTP/HTTPS 页面地址');
  }

  // RSS XML fallback if parserMode === 'rss' or XML payload passed directly
  if (
    options?.parserMode === 'rss' ||
    (/^\s*<\?xml\b/i.test(html) && /<(?:rss|feed)\b/i.test(html.slice(0, 800)))
  ) {
    const sid = options?.sourceId || customSourceIdForUrl(parsedUrl.href);
    return parseRssFeed(sid, html, parsedUrl.href);
  }

  // Tier 1: Built-in adapter match
  if (!options?.parserMode || options.parserMode === 'builtin') {
    const matched = matchBuiltInSourceByUrl(parsedUrl.href);
    if (matched && matched.kind !== 'rss') {
      const def = getSourceDefinition(matched.sourceId);
      if (def?.transport === 'extension') {
        return parseCapturedPage(matched.sourceId, html, parsedUrl.href);
      }
    }
  }

  const $raw = load(html);
  const jsonLdScripts = $raw('script[type="application/ld+json"]')
    .toArray()
    .map((el) => $raw(el).html() || $raw(el).text())
    .filter(Boolean);

  const $ = load(html);
  $('script,style,noscript').remove();
  if ($(INTERSTITIAL_SELECTOR).length > 0 || isChallenge($.root().text(), 200)) {
    throw new CaptureError(CHALLENGE_ERROR);
  }

  const sourceId = options?.sourceId || customSourceIdForUrl(parsedUrl.href);
  const observedAt = new Date().toISOString();

  // Tier 2a: Explicit CSS selector configuration
  if (options?.selectorConfig?.itemSelector && options?.selectorConfig?.titleSelector) {
    const res = parseBySelectors($, parsedUrl.href, sourceId, options.selectorConfig, observedAt);
    const cleaned = res.albums.map(cleanCapturedAlbum).filter((a): a is Album => a !== null);
    if (cleaned.length > 0) {
      return {
        source: sourceId,
        pageUrl: parsedUrl.href,
        observedAt,
        albums: cleaned,
        warnings: res.warnings
      };
    }
    if (options.parserMode === 'selector') {
      if ($(TURNSTILE_SELECTOR).length > 0) throw new CaptureError(CHALLENGE_ERROR);
      throw new CaptureError('按配置的 CSS 选择器未提取到专辑条目，请检查 itemSelector 与 titleSelector');
    }
  }

  // Tier 2b: Schema.org JSON-LD (MusicAlbum / Review)
  if (jsonLdScripts.length > 0) {
    const jsonLdAlbums = parseJsonLdAlbums(jsonLdScripts, parsedUrl.href, sourceId, observedAt)
      .map(cleanCapturedAlbum)
      .filter((a): a is Album => a !== null);
    if (jsonLdAlbums.length > 0) {
      return {
        source: sourceId,
        pageUrl: parsedUrl.href,
        observedAt,
        albums: jsonLdAlbums,
        warnings: []
      };
    }
  }

  // Tier 3: Optional AI structured extraction (zero score fabrication enforced)
  if (options?.parserMode === 'ai_extract') {
    if (!options.store || !options.llm) {
      throw new CaptureError('当前环境未配置 AI 提取服务');
    }
    const aiSettings = getAiSettings(options.store);
    if (!aiSettings.enabled) {
      throw new CaptureError('AI 智能提取需要先在「设置 → AI 增强」中启用 AI');
    }

    const outline = buildPageOutlineForAi($, parsedUrl.href);
    const plainText = clean($.root().text());
    const aiRes = await options.llm.completeJson({
      settings: aiSettings,
      apiKey: getAiApiKey(options.store),
      system:
        'You extract music album entries from a webpage text outline. Return strict JSON `{ "albums": [...] }`. Never invent or estimate numeric scores: set `score: null` unless a numeric rating explicitly appears on the page for that exact album.',
      user: `Source URL: ${parsedUrl.href}\n\nPage outline:\n${outline}`,
      schema: aiExtractSchema
    });

    const sourceDef = getSourceDefinition(sourceId);
    const albums: Album[] = [];
    for (const item of aiRes.albums) {
      // Zero-fabrication guard: verify returned score actually exists verbatim in page text
      let verifiedScore: number | null = null;
      let scale = item.scale ?? 10;
      if (typeof item.score === 'number' && Number.isFinite(item.score)) {
        const needle = String(item.score);
        if (plainText.includes(needle) && item.score >= 0 && item.score <= scale) {
          verifiedScore = Math.round(item.score * 100) / 100;
        }
      }
      if (verifiedScore === null) scale = 10;

      const url = resolveItemUrl(item.url ?? undefined, parsedUrl.href);
      const releaseDate = item.releaseDate ? parseReleaseDate(item.releaseDate) : '';
      const reviewSnippets: ReviewSnippet[] = [];
      if (item.summary && item.summary.length >= 15) {
        const snippet = sanitizeReviewSnippet(
          { ...(sourceDef ? { publication: sourceDef.name } : {}), text: item.summary, kind: 'critic' },
          sourceId
        );
        if (snippet) reviewSnippets.push(snippet);
      }

      albums.push({
        id: albumId(item.artist, item.title),
        artist: item.artist,
        title: item.title,
        releaseDate,
        format: /\bEP\b/i.test(item.title) ? 'EP' : 'LP',
        genres: item.genres ?? [],
        excluded: false,
        sources: [
          {
            source: sourceId,
            url,
            score: verifiedScore,
            scale,
            votes: null,
            ...(verifiedScore === null ? { editorialPick: true } : {}),
            ...(item.summary ? { editorialSummary: item.summary } : {}),
            ...(reviewSnippets.length ? { reviewSnippets } : {}),
            observedAt,
            status: 'ok',
            collectionMethod: 'browser-capture',
            sourcePageUrl: parsedUrl.href
          }
        ]
      });
    }

    const cleanedAiAlbums = albums.map(cleanCapturedAlbum).filter((a): a is Album => a !== null);
    if (cleanedAiAlbums.length > 0) {
      return {
        source: sourceId,
        pageUrl: parsedUrl.href,
        observedAt,
        albums: cleanedAiAlbums,
        warnings: ['已通过 AI 结构化提取完成识别']
      };
    }
  }

  if ($(TURNSTILE_SELECTOR).length > 0) throw new CaptureError(CHALLENGE_ERROR);
  throw new CaptureError('当前自定义页面未识别到结构化专辑数据；可配置 CSS 选择器或启用 AI 提取模式');
}
