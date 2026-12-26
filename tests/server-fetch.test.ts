import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { EnvHttpProxyAgent } from 'undici';
import { fetchAndParseServerPage, fetchSafePublicResponse, shouldBypassProxy } from '../server/sources/server-fetch.js';

vi.mock('node:dns/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:dns/promises')>(),
  lookup: vi.fn()
}));

vi.mock('node:http', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:http')>(),
  request: vi.fn()
}));

const lookupAll = vi.mocked(lookup as (host: string, options: LookupAllOptions) => Promise<LookupAddress[]>);

afterEach(() => {
  lookupAll.mockReset();
  vi.mocked(request).mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([false, true])('pins validated direct addresses before redirecting (proxy configured: %s)', async (proxyConfigured) => {
  const directUrl = 'http://direct.example/chart';
  const proxyUrl = 'https://music.douban.com/chart';
  for (const key of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY']) {
    vi.stubEnv(key, '');
  }
  if (proxyConfigured) {
    vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:8080');
    vi.stubEnv('NO_PROXY', 'direct.example');
  }
  const address = { address: '93.184.215.14', family: 4 };
  lookupAll.mockResolvedValue([address]);
  const fetchStub = vi.fn<typeof fetch>().mockResolvedValue(new Response(chart));
  vi.stubGlobal('fetch', fetchStub);
  const pinned = vi.fn();
  const incoming = Object.assign(new PassThrough(), {
    statusCode: proxyConfigured ? 302 : 200,
    headersDistinct: proxyConfigured ? { location: [proxyUrl] } : {}
  });
  const outgoing = Object.assign(new EventEmitter(), {
    end: () => {
      const [url, options, respond] = vi.mocked(request).mock.calls[0]!;
      const lookupOptions = options as import('node:http').RequestOptions;
      lookupOptions.lookup!((url as unknown as URL).hostname, { all: true }, pinned);
      (respond as (response: unknown) => void)(incoming);
      incoming.end(proxyConfigured ? '' : chart);
    }
  });
  vi.mocked(request).mockReturnValue(outgoing as unknown as import('node:http').ClientRequest);

  await expect(fetchSafePublicResponse(directUrl, { headers: {}, timeoutMs: 1_000, maxBytes: 10_000 }))
    .resolves.toMatchObject({ body: chart, url: proxyConfigured ? proxyUrl : directUrl });
  expect(lookup).toHaveBeenCalledExactlyOnceWith('direct.example', { all: true, verbatim: true });
  expect(pinned).toHaveBeenCalledExactlyOnceWith(null, [address]);
  if (proxyConfigured) {
    expect(fetchStub).toHaveBeenCalledExactlyOnceWith(proxyUrl, expect.objectContaining({ dispatcher: expect.any(EnvHttpProxyAgent) }));
  } else {
    expect(fetchStub).not.toHaveBeenCalled();
  }
});

const target = { sourceId: 'douban', url: 'https://music.douban.com/chart' };
const chart = '<ul class="chart-list"><li><p class="entry"><a href="/subject/39013477/">Superstar (EP)</a> / A2O SOUL</p></li></ul>';

it.each([
  ['music.douban.com:443', '*', true],
  ['music.douban.com:8443', 'ignore.example,MUSIC.DOUBAN.COM:8443', true],
  ['music.douban.com:443', 'MUSIC.DOUBAN.COM:8443', false],
  [new URL('https://music.douban.com'), 'music.douban.com:443', true],
  [new URL('http://music.douban.com'), 'music.douban.com:443', false],
  ['douban.com', '.douban.com', true],
  ['music.douban.com', '.douban.com', true],
  ['notdouban.com', '.douban.com', false],
  ['music.douban.com', 'douban.com', false],
  ['[2001:4860::1]:443', '[2001:4860::1]', true],
  ['192.0.2.44:443', '192.0.2.0/24', true],
  ['192.0.3.44', '192.0.2.0/24', false],
  ['192.0.2.129', '192.0.2.128/25', true],
  ['192.0.2.129', '192.0.2.128/33', false],
  ['192.168.100.8', '192.168.100.0/24', true],
  ['192.168.101.8', '192.168.100.0/24', false]
] as const)('matches NO_PROXY for %s against %s', (host, noProxy, bypass) => {
  expect(shouldBypassProxy(host, noProxy)).toBe(bypass);
});

it('uses HTTPS_PROXY without consulting local DNS, then checks DNS on a NO_PROXY redirect', async () => {
  vi.stubEnv('https_proxy', '');
  vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:8080');
  vi.stubEnv('no_proxy', '');
  vi.stubEnv('NO_PROXY', '.direct.example');
  lookupAll.mockResolvedValue([{ address: '::1', family: 6 }]);
  const fetchStub = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(chart))
    .mockResolvedValueOnce(new Response(null, {
      status: 302, headers: { location: 'https://album.direct.example/chart' }
    }));
  vi.stubGlobal('fetch', fetchStub);

  await expect(fetchAndParseServerPage(target)).resolves.toMatchObject({ albums: [expect.anything()] });
  expect(lookup).not.toHaveBeenCalled();
  expect(fetchStub).toHaveBeenCalledWith(target.url, expect.objectContaining({ dispatcher: expect.any(EnvHttpProxyAgent) }));
  await expect(fetchAndParseServerPage(target)).rejects.toThrow(/内网或保留地址/);
  expect(lookup).toHaveBeenCalledExactlyOnceWith('album.direct.example', { all: true, verbatim: true });
  expect(fetchStub).toHaveBeenCalledTimes(2);
});

it.each([
  ['ECONNRESET', 'ECONNRESET'],
  ['ERR_TLS_TEST_CANARY', 'TLS 连接失败'],
  ['UNLISTED_TEST_CANARY', 'fetch failed'],
  [undefined, 'fetch failed']
])('only exposes a safe diagnostic for network code %s', async (code, diagnostic) => {
  const sensitiveText = 'socket closed\nTEST_CREDENTIAL_CANARY';
  const cause = Object.assign(new Error(sensitiveText), { code });
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError(sensitiveText, { cause }));
  const result = fetchAndParseServerPage(target, { fetchImpl, skipDns: true });

  await expect(result).rejects.toHaveProperty('message', `网页请求失败 (${diagnostic})`);
  await expect(result).rejects.not.toHaveProperty('cause');
});

it('validates each redirect before requesting it and resolves relative public redirects', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/chart?current=1' } }))
    .mockResolvedValueOnce(new Response(chart));
  const capture = await fetchAndParseServerPage(target, { fetchImpl, skipDns: true });
  expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.redirect])).toEqual([
    [target.url, 'manual'], [target.url + '?current=1', 'manual']
  ]);
  expect(capture.albums[0]?.sources[0]).toMatchObject({
    collectionMethod: 'server-fetch', sourcePageUrl: target.url
  });
});

it('blocks a non-public redirect before making another request', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValue(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/' } }));
  await expect(fetchAndParseServerPage(target, { fetchImpl, skipDns: true })).rejects.toThrow(/安全策略/);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});

it('stops after three redirect hops', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () =>
    new Response(null, { status: 302, headers: { location: '/chart' } }));
  await expect(fetchAndParseServerPage(target, { fetchImpl, skipDns: true })).rejects.toThrow(/重定向/);
  expect(fetchImpl).toHaveBeenCalledTimes(4);
});

it.each([true, false])('caps the response and cancels the stream (Content-Length present: %s)', async (declared) => {
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(4 * 1024 * 1024));
      controller.enqueue(new Uint8Array(1));
    },
    cancel
  });
  const response = new Response(body, { headers: declared ? { 'content-length': '4194305' } : {} });
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
  await expect(fetchAndParseServerPage(target, { fetchImpl, skipDns: true })).rejects.toThrow(/4 MB/);
  expect(cancel).toHaveBeenCalledOnce();
});

it('reports timeout when the response body stalls after the headers', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => new Response(new ReadableStream({
    start(controller) {
      const signal = init!.signal!;
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    }
  })));
  await expect(fetchAndParseServerPage(target, { fetchImpl, skipDns: true, timeoutMs: 25 }))
    .rejects.toThrow(/超时.*25/);
});
