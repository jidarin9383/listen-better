import { lookup } from 'node:dns/promises';
import net from 'node:net';
import { load } from 'cheerio';
import { sanitizeReviewSnippet } from '../../shared/review-evidence.js';
import type { Album, CapturedStreamingLinks, ChartCapture, PatrolTarget, ReviewSnippet } from '../../shared/types.js';
import { albumId } from '../policy.js';
import { CaptureError, cleanImageUrl, extractStreamingLinks, isChallenge, normalizeBandcampUrl, parseReleaseDate } from './parsers.js';
import { cleanCapturedAlbum } from './normalize.js';
import { getSourceDefinition } from './registry.js';

const MAX_RSS_BYTES = 2 * 1024 * 1024;
const RSS_TIMEOUT_MS = 12_000;
const MAX_REDIRECTS = 3;

const clean = (value: string): string => value.replace(/\s+/g, ' ').trim();

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && parts[2] === 0) return true;
  if (a >= 224) return true; // multicast + reserved
  return false;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  const family = net.isIP(ip);
  if (family === 4) return isPrivateIpv4(ip);
  if (family !== 6) return true;

  const lower = ip.toLowerCase();
  if (lower === '::' || lower === '::1') return true;
  if (/^fc|^fd/.test(lower)) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(lower)) return true; // link-local fe80::/10
  if (/^ff/.test(lower)) return true; // multicast ff00::/8

  if (lower.startsWith('::ffff:')) {
    const tail = lower.slice('::ffff:'.length);
    if (net.isIP(tail) === 4) return isPrivateIpv4(tail);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1]!, 16);
      const lo = parseInt(hexMatch[2]!, 16);
      const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIpv4(v4);
    }
    return true;
  }
  return false;
}

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home.arpa')) {
    return true;
  }
  if (!host.includes('.') && net.isIP(host) === 0) return true;
  return false;
}

export interface SafeUrlOptions {
  skipDns?: boolean;
}

export async function assertSafePublicUrl(rawUrl: string, options?: SafeUrlOptions): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new CaptureError('无效的网页或订阅源 URL');
  }

  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new CaptureError('仅支持 HTTP/HTTPS 公开网址');
  }
  if (u.username || u.password) {
    throw new CaptureError('URL 不允许包含用户名或密码');
  }

  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new CaptureError('安全策略阻止访问内网、回环或保留 IP 地址');
    }
    return u;
  }

  if (isBlockedHostname(host)) {
    throw new CaptureError('安全策略阻止访问本地或内网域名');
  }

  if (!options?.skipDns) {
    let records: Array<{ address: string }>;
    try {
      records = await lookup(host, { all: true, verbatim: true });
    } catch {
      throw new CaptureError(`无法解析目标域名: ${host}`);
    }
    if (!records.length || records.some((r) => isPrivateOrReservedIp(r.address))) {
      throw new CaptureError('安全策略阻止解析到内网或保留地址的域名');
    }
  }

  return u;
}

const PREFIX_PATTERNS = [
  /^album\s+of\s+the\s+day\s*[:：\-–—]\s*/i,
  /^album\s+of\s+the\s+week\s*[:：\-–—]\s*/i,
  /^(?:lead\s+|premature\s+evaluation|album\s+)?reviews?\s*[:：\-–—]\s*/i,
  /^premature\s+evaluation\s*[:：\-–—]\s*/i
];

function stripEditorialPrefix(raw: string): string {
  let s = clean(raw);
  for (const re of PREFIX_PATTERNS) {
    s = s.replace(re, '').trim();
  }
  return s;
}

function extractArtistTitleFromHeadline(sourceId: string, rawHeadline: string): { artist: string; title: string } | null {
  const headline = clean(rawHeadline);
  if (!headline) return null;

  // Ignore pure site announcements or non-album listicles without an album cue unless generic separator hits
  const stripped = stripEditorialPrefix(headline);
  const candidate = stripped || headline;

  // Pattern 1: Artist, "Title" or Artist: "Title" or Artist "Title"
  const quoted = /^(.+?)(?:,|[:：]|\s+)?\s*[“"'‘]([^”"'’]{2,140})[”"'’](?:\s*(?:\(|\[|\||—|–|-).*)?$/.exec(candidate);
  if (quoted) {
    const artist = clean(quoted[1]!).replace(/[,:：\-–—]+$/, '').trim();
    const title = clean(quoted[2]!);
    if (artist && title && artist.length <= 120 && title.length <= 140) {
      return { artist, title };
    }
  }

  // Pattern 2: Bandcamp / Quietus / general dash delimiters: Artist — Title / Artist – Title / Artist - Title
  for (const sep of [' — ', ' – ', ' - ', ' | ']) {
    const idx = candidate.indexOf(sep);
    if (idx > 0) {
      const left = clean(candidate.slice(0, idx));
      const right = clean(candidate.slice(idx + sep.length))
        .replace(/\s*\((?:review|album review|out now)\)\s*$/i, '')
        .trim();
      if (left && right && left.length <= 100 && right.length <= 140) {
        return { artist: left, title: right };
      }
    }
  }

  // Pattern 3: Artist: Title (after editorial prefix was already stripped)
  if (sourceId !== 'the_quietus' || stripped !== headline) {
    const colonIdx = candidate.indexOf(': ');
    if (colonIdx > 1 && colonIdx < 80) {
      const left = clean(candidate.slice(0, colonIdx));
      const right = clean(candidate.slice(colonIdx + 2));
      if (left && right && !/^(?:album|review|feature|interview|best|new)/i.test(left)) {
        return { artist: left, title: right };
      }
    }
  }

  // Pattern 4: Possessive format often used in Album Of The Week / Quietus lead reviews:
  // "Artist's New Album Title" -> only when editorial prefix existed!
  if (stripped !== headline) {
    const poss = /^(.+?)[’']s\s+(.{2,120})$/.exec(candidate);
    if (poss) {
      const artist = clean(poss[1]!);
      const title = clean(poss[2]!);
      if (artist && title) return { artist, title };
    }
  }

  // Pattern 5: "Title by Artist"
  const byMatch = /^(.{2,120})\s+by\s+(.{2,80})$/i.exec(candidate);
  if (byMatch) {
    return { artist: clean(byMatch[2]!), title: clean(byMatch[1]!) };
  }

  return null;
}

function extractArtistTitleFromRichFeedItem(
  contentHtml: string,
  headline: string,
  categories: string[]
): { artist: string; title: string } | null {
  if (contentHtml) {
    const $frag = load(contentHtml);
    // WordPress feeds often HTML-encode <em>Title</em> inside an anchor's text:
    // e.g. <a href="...">Album Of The Week: DIIV &lt;em&gt;ZIRP!&lt;/em&gt;</a>
    const candidates = [
      $frag('a').first().text(),
      $frag('a').first().html() ?? '',
      $frag.root().html() ?? '',
      contentHtml
    ];
    for (const rawCandidate of candidates) {
      if (!rawCandidate || !/<(?:em|i)\b[^>]*>/i.test(rawCandidate)) continue;
      const $rich = load(`<div>${rawCandidate}</div>`);
      const italicTitle = clean($rich('em, i').last().text());
      if (!italicTitle || italicTitle.length > 140) continue;
      $rich('em, i').last().remove();
      const before = stripEditorialPrefix(clean($rich.root().text()).replace(/^(?:the post|appeared first on)\s*/i, ''));
      if (before && before.length <= 120) {
        return { artist: before, title: italicTitle };
      }
    }
  }

  const strippedHeadline = stripEditorialPrefix(headline);
  if (strippedHeadline) {
    const sortedCats = [...categories]
      .filter((c) => c && c.length >= 2 && !/^(?:album of the (?:day|week)|reviews?|news|features?)$/i.test(c))
      .sort((a, b) => b.length - a.length);
    for (const cat of sortedCats) {
      const escaped = cat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`^(${escaped})\\s+(.{2,140})$`, 'i');
      const m = re.exec(strippedHeadline);
      if (m) {
        return { artist: clean(m[1]!), title: clean(m[2]!) };
      }
    }
  }

  return null;
}

function stripHtmlSummary(rawHtml: string): string {
  if (!rawHtml) return '';
  const $frag = load(rawHtml);
  $frag('script,style,noscript').remove();
  return clean($frag.root().text());
}

function extractCoverFromHtml(rawHtml: string, baseOrigin: string): string | undefined {
  if (!rawHtml) return undefined;
  const $frag = load(rawHtml);
  const src = $frag('img').first().attr('src') || $frag('img').first().attr('data-src');
  if (!src) return undefined;
  try {
    return cleanImageUrl(new URL(src, baseOrigin).href);
  } catch {
    return cleanImageUrl(src);
  }
}

export function parseRssFeed(sourceId: string, xml: string, feedUrl: string): ChartCapture {
  const $ = load(xml, { xmlMode: true });
  const observedAt = new Date().toISOString();
  const warnings: string[] = [];
  const sourceDef = getSourceDefinition(sourceId);
  const publicationName = sourceDef?.name ?? sourceDef?.label ?? sourceId;

  const feedOrigin = (() => {
    try {
      return new URL(feedUrl).origin;
    } catch {
      return 'https://example.com';
    }
  })();

  const isAtom = $('feed > entry').length > 0 && $('channel > item, rss item').length === 0;
  const nodes = isAtom ? $('feed > entry').toArray() : $('channel > item, item').toArray();
  if (nodes.length > 40) {
    warnings.push('RSS 订阅仅解析最新的 40 个条目');
  }

  const byUrl = new Map<string, Album>();

  for (const node of nodes.slice(0, 40)) {
    const el = $(node);
    const headline = clean(el.find('title').first().text());
    let linkRaw = '';
    if (isAtom) {
      linkRaw =
        el.find('link[rel="alternate"]').attr('href') ||
        el.find('link').first().attr('href') ||
        clean(el.find('id').first().text());
    } else {
      linkRaw = clean(el.find('link').first().text()) || clean(el.find('guid').first().text());
    }
    if (!headline || !linkRaw) continue;

    let itemUrl: string;
    try {
      const parsedLink = new URL(linkRaw, feedOrigin);
      if (parsedLink.protocol !== 'https:' && parsedLink.protocol !== 'http:') continue;
      parsedLink.hash = '';
      itemUrl = parsedLink.href;
    } catch {
      continue;
    }
    if (byUrl.has(itemUrl)) continue;

    const contentHtml =
      el.find('content\\:encoded').first().text() ||
      el.find('content').first().text() ||
      el.find('description, summary').first().text() ||
      '';

    const rawCategories = el
      .find('category')
      .toArray()
      .map((cat) => clean($(cat).attr('term') || $(cat).text()))
      .filter(Boolean);

    const parsedIdentity =
      extractArtistTitleFromHeadline(sourceId, headline) ??
      extractArtistTitleFromRichFeedItem(contentHtml, headline, rawCategories);
    if (!parsedIdentity) continue;
    const { artist, title } = parsedIdentity;

    const rawPubDate = clean(
      el.find('pubDate, published, updated, dc\\:date').first().text()
    );
    const parsedTimestamp = rawPubDate ? Date.parse(rawPubDate) : NaN;
    const releaseDate = Number.isFinite(parsedTimestamp)
      ? new Date(parsedTimestamp).toISOString().slice(0, 10)
      : parseReleaseDate(rawPubDate);

    const $content = load(contentHtml || '<div></div>');
    const linksFromContent = extractStreamingLinks($content);
    let capturedLinks: CapturedStreamingLinks | undefined = linksFromContent;

    if (sourceId === 'bandcamp_daily') {
      const bcUrl = normalizeBandcampUrl(itemUrl);
      if (bcUrl) {
        capturedLinks = { ...(capturedLinks ?? {}), bandcamp: bcUrl };
      } else {
        $content('a[href]').each((_, a) => {
          if (capturedLinks?.bandcamp) return;
          const maybeBc = normalizeBandcampUrl($content(a).attr('href'));
          if (maybeBc) capturedLinks = { ...(capturedLinks ?? {}), bandcamp: maybeBc };
        });
      }
    }

    const mediaUrl =
      el.find('media\\:content, media\\:thumbnail').first().attr('url') ||
      el.find('enclosure[type^="image/"]').first().attr('url') ||
      undefined;
    const coverUrl = cleanImageUrl(mediaUrl) ?? extractCoverFromHtml(contentHtml, feedOrigin);

    const genres = [
      ...new Set(
        rawCategories
          .filter((g) => g && g.length <= 40 && !/^(?:album of the (?:day|week)|reviews?|news|features?)$/i.test(g))
      )
    ].slice(0, 6);

    const summaryFull = stripHtmlSummary(contentHtml);
    const editorialSummary = summaryFull.length >= 20 ? summaryFull.slice(0, 260) : undefined;
    const snippets: ReviewSnippet[] = [];
    if (summaryFull.length >= 20) {
      const snippet = sanitizeReviewSnippet(
        {
          publication: publicationName,
          text: summaryFull.slice(0, 360),
          kind: 'critic'
        },
        sourceId
      );
      if (snippet) snippets.push(snippet);
    }

    const cleaned = cleanCapturedAlbum({
      id: albumId(artist, title),
      artist,
      title,
      releaseDate,
      format: /\breissue\b/i.test(`${headline} ${title}`) ? 'Reissue' : /\bEP\b/i.test(title) ? 'EP' : 'LP',
      ...(coverUrl ? { coverUrl } : {}),
      genres,
      ...(capturedLinks ? { capturedLinks } : {}),
      excluded: false,
      sources: [
        {
          source: sourceId,
          url: itemUrl,
          score: null,
          scale: 10,
          votes: null,
          editorialPick: true,
          ...(editorialSummary ? { editorialSummary } : {}),
          ...(snippets.length ? { reviewSnippets: snippets } : {}),
          observedAt,
          status: 'ok',
          collectionMethod: 'rss-feed',
          sourcePageUrl: feedUrl
        }
      ]
    });
    if (cleaned) byUrl.set(itemUrl, cleaned);
  }

  return {
    source: sourceId,
    pageUrl: feedUrl,
    observedAt,
    albums: [...byUrl.values()],
    warnings
  };
}

export interface FetchRssOptions extends SafeUrlOptions {
  fetchImpl?: typeof fetch;
}

async function readResponseCapped(res: Response, maxBytes: number): Promise<string> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    throw new CaptureError(`RSS 响应体积超过 ${Math.round(maxBytes / 1024 / 1024)} MB 上限`);
  }
  if (!res.body) {
    const txt = await res.text();
    if (Buffer.byteLength(txt, 'utf8') > maxBytes) {
      throw new CaptureError('RSS 响应体积超过上限');
    }
    return txt;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new CaptureError('RSS 响应体积超过 2 MB 上限');
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function fetchAndParseRssFeed(
  target: Pick<PatrolTarget, 'sourceId' | 'url'>,
  options?: FetchRssOptions
): Promise<ChartCapture> {
  const fetchFn = options?.fetchImpl ?? fetch;
  let dispatcher: unknown = undefined;
  if (fetchFn === fetch) {
    const hasEnvProxy = Boolean(
      process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        process.env.ALL_PROXY ||
        process.env.all_proxy
    );
    if (hasEnvProxy) {
      try {
        const undici = await import('undici');
        dispatcher = new undici.EnvHttpProxyAgent();
      } catch {
        dispatcher = undefined;
      }
    }
  }
  let currentUrl = (await assertSafePublicUrl(target.url, options)).href;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const reqInit: RequestInit & { dispatcher?: unknown } = {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(RSS_TIMEOUT_MS),
      headers: {
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
        'User-Agent': 'ListenBetter-RSS-Patrol/0.4 (+https://github.com/darinji/listen-better)'
      },
      ...(dispatcher ? { dispatcher } : {})
    };
    const res = await fetchFn(currentUrl, reqInit);

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location || hop === MAX_REDIRECTS) {
        throw new CaptureError(`RSS 重定向次数过多或缺少 Location (${res.status})`);
      }
      const nextUrl = new URL(location, currentUrl).href;
      currentUrl = (await assertSafePublicUrl(nextUrl, options)).href;
      continue;
    }

    const body = await readResponseCapped(res, MAX_RSS_BYTES);
    if (!res.ok) {
      if (isChallenge(body, res.status)) {
        throw new CaptureError(`RSS 订阅受到站点验证或限流保护 (HTTP ${res.status})`);
      }
      throw new CaptureError(`RSS 请求失败 (HTTP ${res.status})`);
    }
    if (isChallenge(body, res.status)) {
      throw new CaptureError('RSS 订阅返回了验证页面，请检查地址');
    }

    return parseRssFeed(target.sourceId, body, currentUrl);
  }

  throw new CaptureError('RSS 请求未能完成');
}
