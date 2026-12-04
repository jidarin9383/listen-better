import { expect, it, vi } from 'vitest';
import { fetchAndParseServerPage } from '../server/sources/server-fetch.js';

const target = { sourceId: 'douban', url: 'https://music.douban.com/chart' };
const chart = '<ul class="chart-list"><li><p class="entry"><a href="/subject/39013477/">Superstar (EP)</a> / A2O SOUL</p></li></ul>';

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
