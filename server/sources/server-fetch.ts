import type { LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { Readable } from 'node:stream';
import { load } from 'cheerio';
import { EnvHttpProxyAgent } from 'undici';
import type { ChartCapture, PatrolSelectorConfig, PatrolTarget } from '../../shared/types.js';
import type { LlmClient } from '../ai/client.js';
import type { Store } from '../store.js';
import { parseCapturedPage } from './charts.js';
import { parseCustomCapturedPage } from './custom-parser.js';
import { fetchAndParseFantano } from './fantano.js';
import { fetchAndParseListenBrainzRadar } from './listenbrainz.js';
import { fetchAndParseMetacritic } from './metacritic.js';
import { CaptureError, isChallenge } from './parsers.js';
import { matchBuiltInSourceByUrl } from './registry.js';
import { fetchAndParseAngryMetalGuy, fetchAndParsePostTrash, fetchAndParseRapReviews, fetchRapReviewsDetail } from './specialists.js';
import { assertSafePublicUrl, resolvePublicAddresses } from './rss.js';

type ServerPageTarget = {
  sourceId: string;
  url: string;
  parserMode?: PatrolTarget['parserMode'];
  selectorConfig?: PatrolSelectorConfig;
};

export type AdapterFetchOptions = {
  fetchImpl?: typeof fetch;
  skipDns?: boolean;
  timeoutMs?: number;
};

type ServerFetchOptions = AdapterFetchOptions & {
  store?: Store;
  llm?: LlmClient;
};

const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const RSS_ONLY_DETAIL_ERROR = '该来源通过 RSS 采集乐评，不支持单独抓取专辑详情页';
const CHALLENGE_SELECTOR =
  '#challenge-form, #challenge-running, #cf-challenge-running, #challenge-stage, .cf-browser-verification, #cf-wrapper, script[src*="/orchestrate/chl_"]';

interface SafePublicResponseOptions {
  headers: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  fetchImpl?: typeof fetch;
  skipDns?: boolean;
  format?: 'html' | 'rss';
  allowUrl?: (url: URL) => boolean;
}

async function readPage(response: Response, maxBytes: number, sizeError: string): Promise<string> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new CaptureError(sizeError);
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new CaptureError(sizeError);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function resolveBeforeDeadline(host: string, signal: AbortSignal): Promise<LookupAddress[]> {
  signal.throwIfAborted();
  let rejectOnAbort: () => void = () => {};
  const deadline = new Promise<never>((_, reject) => {
    rejectOnAbort = () => reject(signal.reason);
    signal.addEventListener('abort', rejectOnAbort, { once: true });
  });
  try {
    return await Promise.race([resolvePublicAddresses(host), deadline]);
  } finally {
    signal.removeEventListener('abort', rejectOnAbort);
  }
}

function pinnedLookup(addresses: LookupAddress[]): LookupFunction {
  return (_host, options, callback) => {
    const matches = options.family ? addresses.filter(({ family }) => family === options.family) : addresses;
    const first = matches[0];
    if (!first) {
      callback(new CaptureError('目标域名没有可用的已校验地址'), '');
      return;
    }
    if (options.all) callback(null, matches);
    else callback(null, first.address, first.family);
  };
}

function proxyEndpoint(value: string): { host: string; port?: number } {
  const normalized = value.toLowerCase();
  if (isIP(normalized) === 6) return { host: normalized };
  const portMatch = /:(\d+)$/.exec(normalized);
  const host = (portMatch ? normalized.slice(0, portMatch.index) : normalized)
    .replace(/^\[|\]$/g, '').replace(/\.$/, '');
  return { host, port: portMatch ? Number(portMatch[1]) : undefined };
}

function ipv4Number(host: string): number {
  return host.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

export function shouldBypassProxy(hostname: string | URL, noProxy?: string): boolean {
  const { host, port } = typeof hostname === 'string'
    ? proxyEndpoint(hostname)
    : { host: proxyEndpoint(hostname.hostname).host, port: Number(hostname.port || (hostname.protocol === 'https:' ? 443 : 80)) };
  return (noProxy ?? '').split(/[,\s]+/).some((entry) => {
    if (!entry) return false;
    const { host: pattern, port: rulePort } = proxyEndpoint(entry);
    if (rulePort !== undefined && rulePort !== port) return false;
    if (pattern === '*' || pattern === host) return true;
    if (pattern.startsWith('.')) return host === pattern.slice(1) || host.endsWith(pattern);
    const [network, prefix, extra] = pattern.split('/');
    if (extra !== undefined || !network || !prefix || !/^\d{1,2}$/.test(prefix) ||
        Number(prefix) > 32 || isIP(host) !== 4 || isIP(network) !== 4) return false;
    const blockSize = 2 ** (32 - Number(prefix));
    return Math.floor(ipv4Number(host) / blockSize) === Math.floor(ipv4Number(network) / blockSize);
  });
}

export function publicProxyOptions(url: URL): { httpProxy?: string; httpsProxy?: string; noProxy: string } | undefined {
  const allProxy = process.env.all_proxy || process.env.ALL_PROXY;
  const httpProxy = process.env.http_proxy || process.env.HTTP_PROXY || allProxy;
  const httpsProxy = process.env.https_proxy || process.env.HTTPS_PROXY || allProxy;
  const activeProxy = url.protocol === 'https:' ? (httpsProxy || httpProxy) : httpProxy;
  if (!activeProxy || shouldBypassProxy(url, process.env.no_proxy || process.env.NO_PROXY)) return undefined;
  return { httpProxy, httpsProxy, noProxy: '' };
}

const PUBLIC_REQUEST_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'
]);

function requestErrorDetail(error: unknown): string {
  if (error && typeof error === 'object') {
    const outer = error as { code?: unknown; cause?: { code?: unknown } };
    for (const code of [outer.cause?.code, outer.code]) {
      if (typeof code !== 'string') continue;
      if (PUBLIC_REQUEST_CODES.has(code)) return code;
      if (/^(?:ERR_TLS_|ERR_SSL_|CERT_)/.test(code)) return 'TLS 连接失败';
      if (code === 'UND_ERR_PRX_TLS' || code === 'UND_ERR_PROXY_TUNNEL') return '代理连接失败';
    }
  }
  return 'fetch failed';
}

function requestPinned(
  url: URL,
  addresses: LookupAddress[],
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<Response> {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    // Keep the hostname in the URL for HTTP Host and TLS verification. Each connection uses only checked IPs.
    const req = request(url, {
      agent: false,
      headers: { ...headers, 'Accept-Encoding': 'identity' },
      lookup: pinnedLookup(addresses),
      signal
    }, (incoming) => {
      const status = incoming.statusCode ?? 500;
      const responseHeaders = new Headers();
      for (const [name, values] of Object.entries(incoming.headersDistinct)) {
        for (const value of values ?? []) responseHeaders.append(name, value);
      }
      const bodyless = [204, 205, 304].includes(status);
      if (bodyless) incoming.resume();
      const body = bodyless ? null : Readable.toWeb(incoming, {
        strategy: { highWaterMark: 64 * 1024, size: (chunk: Uint8Array) => chunk.byteLength }
      }) as ReadableStream<Uint8Array>;
      resolve(new Response(body, { status, headers: responseHeaders }));
    });
    req.once('error', reject);
    req.end();
  });
}

export async function fetchSafePublicResponse(url: string, options: SafePublicResponseOptions): Promise<{
  status: number;
  ok: boolean;
  body: string;
  url: string;
}> {
  const { timeoutMs, maxBytes, headers, fetchImpl, skipDns } = options;
  const rss = options.format === 'rss';
  const label = rss ? 'RSS' : '网页';
  const sizeError = `${rss ? 'RSS 响应体积' : '网页响应'}超过 ${maxBytes / (1024 * 1024)} MB 上限`;
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    let nextUrl = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      signal.throwIfAborted();
      const currentUrl = await assertSafePublicUrl(nextUrl, { skipDns: true });
      if (options.allowUrl && !options.allowUrl(currentUrl)) {
        throw new CaptureError(`${label} 网址不属于该内置来源`);
      }
      const host = currentUrl.hostname.replace(/^\[|\]$/g, '');
      const proxyOptions = fetchImpl ? undefined : publicProxyOptions(currentUrl);
      const addresses = !proxyOptions && !skipDns && !isIP(host) ? await resolveBeforeDeadline(host, signal) : [];
      signal.throwIfAborted();

      // Proxy routing is decided above. The dispatcher must never silently fall back to an unpinned direct connection.
      const dispatcher = proxyOptions ? new EnvHttpProxyAgent(proxyOptions) : undefined;

      try {
        const requestOptions: RequestInit & { dispatcher?: EnvHttpProxyAgent } = {
          method: 'GET', redirect: 'manual', signal, headers, ...(dispatcher ? { dispatcher } : {})
        };
        const response = fetchImpl || dispatcher || skipDns
          ? await (fetchImpl ?? fetch)(currentUrl.href, requestOptions)
          : await requestPinned(currentUrl, addresses, headers, signal);

        const redirect = rss
          ? response.status >= 300 && response.status < 400
          : [301, 302, 303, 307, 308].includes(response.status);
        if (redirect) {
          const location = response.headers.get('location');
          await response.body?.cancel().catch(() => {});
          if (!location || hop === MAX_REDIRECTS) {
            const status = rss ? response.status : `HTTP ${response.status}`;
            throw new CaptureError(`${label} 重定向次数过多或缺少 Location (${status})`);
          }
          nextUrl = new URL(location, currentUrl).href;
          continue;
        }

        const discardBody = !rss && isChallenge('', response.status);
        if (discardBody) await response.body?.cancel().catch(() => {});
        return {
          status: response.status,
          ok: response.ok,
          body: discardBody ? '' : await readPage(response, maxBytes, sizeError),
          url: currentUrl.href
        };
      } finally {
        await dispatcher?.destroy().catch(() => {});
      }
    }
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new CaptureError(`${rss ? 'RSS ' : '网页'}请求超时 (${timeoutMs} ms)`);
    }
    if (error instanceof CaptureError) throw error;
    const detail = requestErrorDetail(error);
    throw new CaptureError(`${rss ? 'RSS ' : '网页'}请求失败 (${detail})`);
  }
  throw new CaptureError(`${label} 请求未能完成`);
}

export async function fetchSafePublicJson(
  url: string,
  options: AdapterFetchOptions & { maxBytes: number; userAgent?: string }
): Promise<{ payload: unknown; pageUrl: string }> {
  const { userAgent, ...fetchOptions } = options;
  const response = await fetchSafePublicResponse(url, {
    ...fetchOptions,
    timeoutMs: options.timeoutMs ?? 15_000,
    headers: { Accept: 'application/json', ...(userAgent ? { 'User-Agent': userAgent } : {}) }
  });
  if (!response.ok) throw new CaptureError(`JSON 请求失败 (HTTP ${response.status})`);
  try {
    return { payload: JSON.parse(response.body) as unknown, pageUrl: response.url };
  } catch (error) {
    throw new CaptureError('服务端响应不是合法 JSON', { cause: error });
  }
}

async function fetchPage(url: string, options?: ServerFetchOptions): Promise<string> {
  const response = await fetchSafePublicResponse(url, {
    fetchImpl: options?.fetchImpl,
    skipDns: options?.skipDns,
    timeoutMs: options?.timeoutMs ?? 15_000,
    maxBytes: MAX_PAGE_BYTES,
    headers: {
      Accept: 'text/html, application/xhtml+xml;q=0.9, */*;q=0.8',
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    }
  });

  if (isChallenge('', response.status)) {
    throw new CaptureError(`网页受到站点验证或限流保护 (challenge, HTTP ${response.status})`);
  }
  const $ = load(response.body);
  const hasChallengeMarkup = $(CHALLENGE_SELECTOR).length > 0;
  $('script,style,noscript').remove();
  if (hasChallengeMarkup || isChallenge($.root().text().replace(/\s+/g, ' ').trim(), response.status)) {
    throw new CaptureError(`站点返回验证页面 (challenge, HTTP ${response.status})`);
  }
  if (!response.ok) throw new CaptureError(`网页请求失败 (HTTP ${response.status})`);
  return response.body;
}

function markServerCapture(capture: ChartCapture, pageUrl: string): ChartCapture {
  for (const album of capture.albums) {
    for (const observation of album.sources) {
      observation.collectionMethod = 'server-fetch';
      observation.sourcePageUrl = pageUrl;
    }
  }
  return capture;
}

export async function fetchAndParseServerPage(
  target: ServerPageTarget,
  options?: ServerFetchOptions
): Promise<ChartCapture> {
  const { sourceId, url, parserMode, selectorConfig } = target;
  if ((sourceId === 'angry_metal_guy' || sourceId === 'post_trash') &&
      matchBuiltInSourceByUrl(url)?.kind === 'detail') {
    throw new CaptureError(RSS_ONLY_DETAIL_ERROR);
  }
  if (parserMode !== 'selector' && parserMode !== 'ai_extract') {
    switch (sourceId) {
      case 'metacritic': return fetchAndParseMetacritic(url, options);
      case 'fantano': return fetchAndParseFantano(url, options);
      case 'angry_metal_guy': return fetchAndParseAngryMetalGuy(url, options);
      case 'rapreviews': return matchBuiltInSourceByUrl(url)?.kind === 'detail'
        ? fetchServerAlbumDetail(sourceId, url, options)
        : fetchAndParseRapReviews(url, options);
      case 'post_trash': return fetchAndParsePostTrash(url, options);
      case 'listenbrainz': return fetchAndParseListenBrainzRadar(url, options?.store, options);
    }
  }
  const html = await fetchPage(url, options);
  const useBuiltIn = parserMode === 'builtin' ||
    (parserMode !== 'selector' && parserMode !== 'ai_extract' && matchBuiltInSourceByUrl(url));
  const capture = useBuiltIn
    ? parseCapturedPage(sourceId, html, url)
    : await parseCustomCapturedPage(html, url, { sourceId, parserMode, selectorConfig, store: options?.store, llm: options?.llm });
  return markServerCapture(capture, url);
}

export async function fetchServerAlbumDetail(
  sourceId: string,
  detailUrl: string,
  options?: ServerFetchOptions
): Promise<ChartCapture> {
  if (sourceId === 'angry_metal_guy' || sourceId === 'post_trash') {
    throw new CaptureError(RSS_ONLY_DETAIL_ERROR);
  }
  const match = matchBuiltInSourceByUrl(detailUrl);
  if (match?.kind !== 'detail' || match.sourceId !== sourceId) {
    throw new CaptureError('网址不是该内置来源的专辑详情页');
  }
  const capture = sourceId === 'rapreviews'
    ? await fetchRapReviewsDetail(detailUrl, options)
    : parseCapturedPage(sourceId, await fetchPage(detailUrl, options), detailUrl);
  if (capture.albums.length !== 1) throw new CaptureError('详情页未解析到单张专辑');
  return markServerCapture(capture, detailUrl);
}
