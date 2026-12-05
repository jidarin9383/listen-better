import { describe, expect, it, vi } from 'vitest';
import { isCanonicalSourceDetailUrl } from '../server/links.js';
import { CaptureError } from '../server/sources/parsers.js';
import { matchBuiltInSourceByUrl } from '../server/sources/registry.js';
import { fetchAndParseServerPage, fetchServerAlbumDetail } from '../server/sources/server-fetch.js';
import {
  fetchAndParseRapReviews, parseAngryMetalGuyFeed, parsePostTrashFeed,
  parseRapReviewsDetail, parseRapReviewsFeed
} from '../server/sources/specialists.js';

const amgFeed = 'https://www.angrymetalguy.com/category/reviews/feed/';
const rapFeed = 'https://www.rapreviews.com/feed/';
const rapDetail = 'https://www.rapreviews.com/2026/11/side-street/';
const postFeed = 'https://post-trash.com/news?format=rss';

function feed(...items: string[]) {
  return `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
    <channel><title>Review feed</title>${items.join('')}</channel></rss>`;
}

function item(title: string, url: string, categories: string[] = [], body = '') {
  return `<item><title><![CDATA[${title}]]></title><link><![CDATA[${url}]]></link>
    ${categories.map((category) => `<category><![CDATA[${category}]]></category>`).join('')}
    <content:encoded><![CDATA[${body}]]></content:encoded></item>`;
}

describe('Angry Metal Guy', () => {
  it('preserves internal dashes, prefers a valid body rating and sanitizes genre tags', () => {
    const url = 'https://www.angrymetalguy.com/night-forge-review/';
    const capture = parseAngryMetalGuyFeed(feed(item('Iron Choir – Night Forge – Part II Review', url,
      ['Reviews', '2026', 'Nov26', '3.5', 'Iron Choir', 'Night Forge – Part II', 'Black Metal', 'Black Metal', 'Doom Metal'],
      '<p>Rating: <b>4.0</b>/5.0</p>')), amgFeed);
    expect(capture.albums).toEqual([expect.objectContaining({
      artist: 'Iron Choir', title: 'Night Forge – Part II', genres: ['Black Metal', 'Doom Metal'],
      sources: [expect.objectContaining({ score: 4, scale: 5, url, collectionMethod: 'server-fetch',
        rawGenres: ['Black Metal', 'Doom Metal'], tagEvidenceLevel: 'album' })]
    })]);
  });

  it('uses a valid category fallback and ignores roundups, missed-releases columns and missing scores', () => {
    const url = 'https://www.angrymetalguy.com/embers-review/';
    const capture = parseAngryMetalGuyFeed(feed(
      item('Iron Choir – Embers Review', url, ['4.5'], '<p>Rating: 9.0/5.0</p>'),
      item('November Roundup – Staff Picks Review', url, ['4.0']),
      item('[Things You Might Have Missed] – November Review', url, ['4.0']),
      item('Iron Choir – Dust Review', url, ['2026'])
    ), amgFeed);
    expect(capture.albums.map(({ title, sources }) => [title, sources[0]?.score])).toEqual([['Embers', 4.5]]);
    expect(capture.albums[0]).toMatchObject({
      genres: ['Metal'], sources: [expect.objectContaining({ rawGenres: ['Metal'], tagEvidenceLevel: 'media-prior' })]
    });
  });

  it.each([
    '<html>Unavailable</html>',
    '<rss><channel></rss>',
    '<rss><channel>',
    '<rss><channel><title>Metal & Rock</title></channel></rss>'
  ])('rejects invalid RSS %s', (xml) => {
    expect(() => parseAngryMetalGuyFeed(xml, amgFeed)).toThrow(CaptureError);
  });
});

describe('RapReviews', () => {
  it('accepts album and EP reviews while excluding singles, news and missing links', () => {
    const capture = parseRapReviewsFeed(feed(
      item('Dust Lines :: Side Street', rapDetail, ['Review']),
      item('Red Thread :: Echo', rapDetail, ['Reviews', 'EP']),
      item('Dust Lines :: Lead Track', rapDetail, ['Single', 'Review']),
      item('Dust Lines :: Tour', rapDetail, ['News']),
      item('Dust Lines :: No link', '', ['Review'])
    ), rapFeed);
    for (const album of capture.albums) {
      expect(album.genres).toEqual(['Hip Hop']);
      expect(album.sources[0]).toMatchObject({ rawGenres: ['Hip Hop'], tagEvidenceLevel: 'media-prior' });
    }
    expect(capture.albums.map(({ artist, title, format, sources }) =>
      [artist, title, format, sources[0]?.score, sources[0]?.detailCaptured])).toEqual([
      ['Dust Lines', 'Side Street', 'LP', null, false],
      ['Red Thread', 'Echo', 'EP', null, false]
    ]);
  });

  it.each([
    ['structured', '<div itemprop="reviewRating"><meta itemprop="ratingValue" content="8.5"></div>', 8.5],
    ['ratingValue without a wrapper', '<meta itemprop="ratingValue" content="8.5">', 8.5],
    ['standalone rating in the review body', '<article><span itemprop="ratingValue">8.5</span></article>', 8.5],
    ['plain text', '<p>TOTAL Vibes: 8 of 10</p>', 8]
  ])('extracts the %s rating', (_case, rating, score) => {
    const capture = parseRapReviewsDetail(`<h1>Dust Lines :: Side Street</h1>${rating}`, rapDetail);
    expect(capture.albums).toEqual([expect.objectContaining({
      artist: 'Dust Lines', title: 'Side Street',
      sources: [expect.objectContaining({ score, scale: 10, detailCaptured: true })]
    })]);
  });

  it('reports a missing or invalid rating without creating a scored album', () => {
    for (const rating of ['', '<p>TOTAL Vibes: 11 of 10</p>']) {
      expect(parseRapReviewsDetail(`<h1>Dust Lines :: Side Street</h1>${rating}`, rapDetail))
        .toMatchObject({ albums: [], warnings: [expect.any(String)] });
    }
  });

  it('retains feed observations when one detail fails and scores the next review', async () => {
    const nextDetail = 'https://rapreviews.com/2026/11/echo/';
    const fetchImpl = vi.fn<typeof fetch>(async (url) => {
      switch (String(url)) {
        case rapFeed: return new Response(feed(
          item('Dust Lines :: Side Street', rapDetail, ['Review']),
          item('Red Thread :: Echo', nextDetail, ['Review']),
          item('Unknown :: Offsite', 'https://example.com/2026/11/offsite/', ['Review'])
        ));
        case rapDetail: return new Response(null, { status: 503 });
        case nextDetail: return new Response('<h1>Red Thread :: Echo</h1><p>TOTAL Vibes: 9/10</p>');
        default: throw new Error('Unexpected request');
      }
    });
    const capture = await fetchAndParseRapReviews(rapFeed, { fetchImpl, skipDns: true, detailDelayMs: 0 });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([rapFeed, rapDetail, nextDetail]);
    expect(capture.albums.map(({ title, sources }) => [title, sources[0]?.score])).toEqual([
      ['Side Street', null], ['Echo', 9]
    ]);
    expect(capture.albums[1]?.sources[0]).toMatchObject({ sourcePageUrl: rapFeed, url: nextDetail, detailCaptured: true });
    expect(capture.warnings).toEqual([expect.stringContaining(rapDetail)]);
  });

  it('fetches one RapReviews detail through the public server adapter', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response('<h1>Dust Lines :: Side Street</h1><p>TOTAL Vibes: 8 of 10</p>'));
    const capture = await fetchServerAlbumDetail('rapreviews', rapDetail, { fetchImpl, skipDns: true });
    expect(capture.albums[0]?.sources[0]).toMatchObject({ score: 8, collectionMethod: 'server-fetch', url: rapDetail });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('User-Agent')).toMatch(/^ListenBetter\//);
  });
});

describe('Post-Trash', () => {
  it('does not infer Indie Rock from publication or category', () => {
    const capture = parsePostTrashFeed(feed(item('Dust Lines – Side Street | Album Review',
      'https://post-trash.com/news/2026/11/side-street-album-review', ['Indie Rock'])), postFeed);
    expect(capture.albums).toHaveLength(1);
    const album = capture.albums[0]!;
    expect(album.genres).not.toContain('Indie Rock');
    expect(album.sources[0]?.rawGenres ?? []).not.toContain('Indie Rock');
    expect(album.sources[0]?.tagEvidenceLevel).toBeUndefined();
  });

  it('strips outer quotation marks, upgrades official HTTP links and requires the album-review suffix', () => {
    const url = 'http://post-trash.com/news/2026/11/27/glass-lake';
    const capture = parsePostTrashFeed(feed(
      item('Night Atlas – "Glass Lake" | Album Review', url),
      item('Night Atlas – “Blue Lake” | Album Review', url),
      item('Night Atlas – 「Still Lake」 | Album Review', url),
      item('Night Atlas – Green Lake | Album Review | News', url),
      item('Night Atlas – New Track | Premiere', url),
      item('Night Atlas – Old Lake (Reissue) | Album Review', url)
    ), postFeed);
    expect(capture.albums.map(({ title }) => title)).toEqual(['Glass Lake', 'Blue Lake', 'Still Lake']);
    for (const album of capture.albums) {
      expect(album.sources[0]).toMatchObject({ url: url.replace('http:', 'https:'), editorialPick: true, score: null });
    }
  });
});

describe('specialist URL validation and requests', () => {
  it.each([
    'https://example.com/2026/11/side-street/',
    'https://www.rapreviews.com.example.com/2026/11/side-street/',
    'https://user@www.rapreviews.com/2026/11/side-street/',
    'https://www.rapreviews.com:8443/2026/11/side-street/',
    'http://www.rapreviews.com/2026/11/side-street/',
    'https://127.0.0.1/2026/11/side-street/',
    'not a URL'
  ])('rejects disallowed RapReviews detail URL %s before making a request', async (url) => {
    expect(parseRapReviewsFeed(feed(item('Dust Lines :: Side Street', url, ['Review'])), rapFeed).albums).toEqual([]);
    expect(matchBuiltInSourceByUrl(url)).toBeNull();
    expect(isCanonicalSourceDetailUrl('rapreviews', url)).toBe(false);
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(fetchServerAlbumDetail('rapreviews', url, { fetchImpl, skipDns: true })).rejects.toThrow(CaptureError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  const sources = [
    ['angry_metal_guy', amgFeed, 'https://angrymetalguy.com/night-forge-review/'],
    ['rapreviews', rapFeed, 'https://rapreviews.com/2026/11/side-street/'],
    ['post_trash', postFeed, 'https://www.post-trash.com/news/2026/11/27/glass-lake']
  ] as const;

  it.each(sources)('accepts the official hostname alias for %s', (source, feedUrl, detailUrl) => {
    expect(matchBuiltInSourceByUrl(feedUrl)).toEqual({ sourceId: source, kind: 'chart' });
    expect(matchBuiltInSourceByUrl(detailUrl)).toEqual({ sourceId: source, kind: 'detail' });
    expect(isCanonicalSourceDetailUrl(source, detailUrl)).toBe(true);
    expect(isCanonicalSourceDetailUrl(source, feedUrl)).toBe(false);
    expect(isCanonicalSourceDetailUrl(source, null)).toBe(false);
  });

  it.each(sources)('identifies %s requests and rejects cross-host redirects', async (source, url) => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, {
      status: 302, headers: { Location: 'https://example.com/reviews/' }
    }));
    await expect(fetchAndParseServerPage({ sourceId: source, url, parserMode: 'builtin' }, { fetchImpl, skipDns: true })).rejects.toThrow(CaptureError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe('manual');
    expect(new Headers(fetchImpl.mock.calls[0]?.[1]?.headers).get('User-Agent')).toMatch(/^ListenBetter\//);
  });

  it('checks detail redirects before issuing a second request', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(null, {
      status: 302, headers: { Location: 'https://example.com/2026/11/side-street/' }
    }));
    await expect(fetchServerAlbumDetail('rapreviews', rapDetail, { fetchImpl, skipDns: true })).rejects.toThrow(CaptureError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ['angry_metal_guy', 'https://www.angrymetalguy.com/night-forge-review/'],
  ['post_trash', 'https://post-trash.com/news/2026/11/27/glass-lake']
] as const)('rejects %s detail requests before fetching', async (source, url) => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('<html></html>'));
  const options = { fetchImpl, skipDns: true };
  await expect(fetchServerAlbumDetail(source, url, options)).rejects.toThrow(CaptureError);
  expect(fetchImpl).not.toHaveBeenCalled();
  await expect(fetchAndParseServerPage({ sourceId: source, url, parserMode: 'builtin' }, options))
    .rejects.toThrow(CaptureError);
  expect(fetchImpl).not.toHaveBeenCalled();
});
