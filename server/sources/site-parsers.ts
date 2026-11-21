import { load } from 'cheerio';
import { sanitizeReviewSnippet } from '../../shared/review-evidence.js';
import type { Album, ChartCapture, ReviewSnippet } from '../../shared/types.js';
import { albumId } from '../policy.js';
import {
  CaptureError,
  cleanImageUrl,
  extractStreamingLinks,
  isChallenge,
  origins,
  parseReleaseDate,
  parseVotes
} from './parsers.js';

const INTERSTITIAL_SELECTOR =
  '#challenge-form, #challenge-running, #cf-challenge-running, #challenge-stage, .cf-browser-verification, #challenge-error-text, #challenge-body-text, #cf-wrapper';
const TURNSTILE_SELECTOR =
  '#turnstile-wrapper, .cf-turnstile, iframe[src*="challenges.cloudflare.com"], input[name="cf-turnstile-response"]';
const CHALLENGE_ERROR = '当前页面仍需要验证，请在独立浏览器中完成后再收录';

const clean = (value: string): string => value.replace(/\s+/g, ' ').trim();

function safePathname(href: string | undefined, origin: string): string {
  if (!href) return '';
  try {
    return new URL(href, origin).pathname;
  } catch {
    return '';
  }
}

function assertSiteNotChallenge($: ReturnType<typeof load>): void {
  if ($(INTERSTITIAL_SELECTOR).length > 0 || isChallenge($.root().text(), 200)) {
    throw new CaptureError(CHALLENGE_ERROR);
  }
}

function hasTurnstileWidget($: ReturnType<typeof load>): boolean {
  return $(TURNSTILE_SELECTOR).length > 0;
}

function canonicalSiteUrl(rawUrl: string, allowedHosts: string[], originFallback: string): URL {
  let u: URL;
  try {
    u = new URL(rawUrl, originFallback);
  } catch {
    throw new CaptureError('页面或专辑链接不属于受支持的来源');
  }
  if (u.protocol !== 'https:' || u.username || u.password) {
    throw new CaptureError('页面或专辑链接不属于受支持的来源');
  }
  if (!allowedHosts.includes(u.hostname.toLowerCase())) {
    throw new CaptureError('页面或专辑链接不属于受支持的来源');
  }
  u.hash = '';
  return u;
}

function inferFormat(text: string): Album['format'] {
  if (/\b(?:reissue|deluxe|anniversary|remaster(?:ed)?)\b/i.test(text)) return 'Reissue';
  if (/\bEP\b/i.test(text)) return 'EP';
  return 'LP';
}

function splitArtistTitle(raw: string): { artist: string; title: string } | null {
  const cleaned = clean(raw);
  for (const sep of [' — ', ' – ', ' - ']) {
    const idx = cleaned.indexOf(sep);
    if (idx > 0) {
      const artist = clean(cleaned.slice(0, idx));
      const title = clean(cleaned.slice(idx + sep.length));
      if (artist && title) return { artist, title };
    }
  }
  return null;
}

function boundedScore(raw: string, scale: number): number | null {
  const m = raw.replace(',', '.').match(/\b(\d+(?:\.\d+)?)\b/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0 || n > scale) return null;
  return Math.round(n * 100) / 100;
}

/* ---------------- Sputnikmusic (5.0 scale) ---------------- */

export function parseSputnikChart(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.sputnikmusic!;
  const page = canonicalSiteUrl(pageUrl, ['www.sputnikmusic.com', 'sputnikmusic.com'], baseOrigin);
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  const observedAt = new Date().toISOString();
  const warnings: string[] = [];
  const byUrl = new Map<string, Album>();

  const rows = $('tr.alt1, tr.alt2, table.best tr, .review-row, .album-row, li.album-item, div.review_row').toArray();
  const candidates =
    rows.length > 0
      ? rows
      : $('a[href]')
          .filter((_, el) => /^\/(?:review|album)\/\d+\//i.test($(el).attr('href') ?? ''))
          .map((_, el) => $(el).closest('tr, li, article, .row, div')[0] ?? el)
          .toArray();

  if (candidates.length > 60) {
    warnings.push('本次只收录当前页面的前 60 个条目');
  }

  for (const el of candidates.slice(0, 60)) {
    const row = $(el);
    try {
      const link = row
        .find('a[href]')
        .filter((_, node) => /^\/(?:review|album)\/\d+\//i.test(safePathname($(node).attr('href'), page.origin)))
        .first();
      const href = link.attr('href');
      if (!href) continue;

      const targetUrl = canonicalSiteUrl(href, ['www.sputnikmusic.com', 'sputnikmusic.com'], page.origin);
      targetUrl.search = '';
      if (byUrl.has(targetUrl.href)) continue;

      let artist = clean(row.find('.artist, .band, td.artist b, b a[href*="/bands/"]').first().text());
      let title = clean(row.find('.title, .album, .release, font.album').first().text());

      if (!artist || !title) {
        const split = splitArtistTitle(link.text());
        if (split) {
          artist = artist || split.artist;
          title = title || split.title;
        } else {
          const boldArtist = clean(row.find('b, strong').first().text());
          const linkTitle = clean(link.text());
          if (!artist && boldArtist && linkTitle && boldArtist !== linkTitle) {
            artist = boldArtist;
            title = linkTitle;
          } else if (title && !artist) {
            artist = boldArtist;
          }
        }
      }

      const rawScoreText =
        clean(row.find('.score, .rating, .avg, [data-score], font[color]').first().text()) ||
        row.find('[data-score]').attr('data-score') ||
        '';
      let score = boundedScore(rawScoreText, 5);
      if (score === null) {
        const fallbackMatch = /\b([0-4]\.\d|5\.0)\b/.exec(clean(row.text()));
        if (fallbackMatch) score = Number(fallbackMatch[1]);
      }

      if (!artist || !title || score === null) continue;

      const votesText = clean(row.find('.votes, .ratings').text() || row.text());
      const votesMatch = /(\d[\d,]*)\s*(?:ratings?|votes?)/i.exec(votesText);
      const votes = votesMatch ? parseVotes(votesMatch[1]!) : null;

      const genres = [
        ...new Set(
          row
            .find('.genre, a[href*="/genre/"]')
            .toArray()
            .map((n) => clean($(n).text()))
            .filter(Boolean)
        )
      ];
      const coverEl = row.find('img').first();
      const coverUrl = cleanImageUrl(coverEl.attr('data-src') || coverEl.attr('src'));
      const releaseDate = parseReleaseDate(clean(row.find('.date, .release-date, .year').text() || row.text()));
      const capturedLinks = extractStreamingLinks($, row);
      const format = inferFormat(`${title} ${clean(row.text())}`);

      byUrl.set(targetUrl.href, {
        id: albumId(artist, title),
        artist,
        title,
        releaseDate,
        format,
        ...(coverUrl ? { coverUrl } : {}),
        genres,
        ...(capturedLinks ? { capturedLinks } : {}),
        excluded: false,
        sources: [
          {
            source: 'sputnikmusic',
            url: targetUrl.href,
            score,
            scale: 5,
            votes,
            ...(votes !== null ? { votesDisplay: String(votes) } : {}),
            votesApproximate: false,
            observedAt,
            status: 'ok',
            collectionMethod: 'browser-capture',
            sourcePageUrl: page.href
          }
        ]
      });
    } catch {
      warnings.push('一个 Sputnikmusic 条目未能可靠识别，已跳过');
    }
  }

  if (!byUrl.size) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('未在 Sputnikmusic 页面识别到有效专辑评分，请确认页面加载完成后重试');
  }

  return {
    source: 'sputnikmusic',
    pageUrl: page.href,
    observedAt,
    albums: [...byUrl.values()],
    warnings
  };
}

export function parseSputnikDetail(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.sputnikmusic!;
  const canonicalUrl = canonicalSiteUrl(pageUrl, ['www.sputnikmusic.com', 'sputnikmusic.com'], baseOrigin);
  canonicalUrl.search = '';
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  let artist = clean($('h1 a[href*="/bands/"], .band_name, .artist').first().text());
  let title = clean($('h1 .album, h1 span, .album_name, .album-title').first().text());

  if (!artist || !title) {
    const heading = clean($('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text());
    const split = splitArtistTitle(heading.replace(/\s*\|\s*Sputnikmusic.*$/i, ''));
    if (split) {
      artist = artist || split.artist;
      title = title || split.title;
    }
  }

  const scoreText =
    $('[itemprop="ratingValue"], .rating, .score, .avg, [data-score], font[size="5"], font[size="6"]').first().attr('content') ||
    clean($('[itemprop="ratingValue"], .rating, .score, .avg, [data-score], font[size="5"], font[size="6"]').first().text()) ||
    '';
  const score = boundedScore(scoreText, 5);

  if (!artist || !title || score === null) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('当前 Sputnikmusic 专辑页未识别到有效评分，请确认页面加载完成后重试');
  }

  const votesRaw = clean($('[itemprop="ratingCount"], .votes, .ratings').text() || '');
  const votes = votesRaw ? parseVotes(votesRaw) : null;
  const coverUrl = cleanImageUrl(
    $('img.cover, .album_cover img, img[src*="cover"]').first().attr('src') || $('meta[property="og:image"]').attr('content')
  );
  const genres = [
    ...new Set(
      $('a[href*="/genre/"], .tags a, .genre')
        .toArray()
        .map((n) => clean($(n).text()))
        .filter(Boolean)
    )
  ];
  const releaseDate = parseReleaseDate(clean($('.release_date, .date, time').first().text() || $('.info, #leftColumn').text()));
  const capturedLinks = extractStreamingLinks($);
  const reviewSnippets: ReviewSnippet[] = [];
  $('.reviewbody p, [itemprop="reviewBody"] p, #leftColumn .review p, .review-text p')
    .toArray()
    .slice(0, 3)
    .forEach((p) => {
      const text = clean($(p).text());
      if (text.length < 30) return;
      const sanitized = sanitizeReviewSnippet({ text: text.slice(0, 360), kind: 'critic' }, 'sputnikmusic');
      if (sanitized) reviewSnippets.push(sanitized);
    });

  const observedAt = new Date().toISOString();
  const album: Album = {
    id: albumId(artist, title),
    artist,
    title,
    releaseDate,
    format: inferFormat(title),
    ...(coverUrl ? { coverUrl } : {}),
    genres,
    ...(capturedLinks ? { capturedLinks } : {}),
    excluded: false,
    sources: [
      {
        source: 'sputnikmusic',
        url: canonicalUrl.href,
        score,
        scale: 5,
        votes,
        ...(votes !== null ? { votesDisplay: String(votes) } : {}),
        votesApproximate: false,
        observedAt,
        status: 'ok',
        collectionMethod: 'browser-capture',
        sourcePageUrl: canonicalUrl.href,
        detailCaptured: true,
        ...(reviewSnippets.length ? { reviewSnippets } : {})
      }
    ]
  };

  return {
    source: 'sputnikmusic',
    pageUrl: canonicalUrl.href,
    observedAt,
    albums: [album],
    warnings: []
  };
}

/* ---------------- AnyDecentMusic? (10.0 scale) ---------------- */

export function parseAdmChart(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.anydecentmusic!;
  const page = canonicalSiteUrl(pageUrl, ['anydecentmusic.com', 'www.anydecentmusic.com'], baseOrigin);
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  const observedAt = new Date().toISOString();
  const warnings: string[] = [];
  const byUrl = new Map<string, Album>();

  const rows = $('.album_block, ol.album_list > li, ul.charts > li, tr.album, .chart-item, article.album, li.album').toArray();
  const candidates =
    rows.length > 0
      ? rows
      : $('a[href]')
          .filter((_, el) => /^\/album\/[^/]+/i.test(safePathname($(el).attr('href'), page.origin)))
          .map((_, el) => $(el).closest('li, tr, article, .album_block, div')[0] ?? el)
          .toArray();

  if (candidates.length > 60) {
    warnings.push('本次只收录当前页面的前 60 个条目');
  }

  for (const el of candidates.slice(0, 60)) {
    const row = $(el);
    try {
      const link = row
        .find('a[href]')
        .filter((_, node) => /^\/album\/[^/]+/i.test(safePathname($(node).attr('href'), page.origin)))
        .first();
      const href = link.attr('href');
      if (!href) continue;

      const targetUrl = canonicalSiteUrl(href, ['anydecentmusic.com', 'www.anydecentmusic.com'], page.origin);
      targetUrl.search = '';
      if (byUrl.has(targetUrl.href)) continue;

      let artist = clean(row.find('.artist, h2, .band').first().text());
      let title = clean(row.find('.title, .album_title, h3').first().text());
      if (!artist || !title) {
        const split = splitArtistTitle(link.text());
        if (split) {
          artist = artist || split.artist;
          title = title || split.title;
        }
      }

      const scoreText = clean(row.find('.score, .score_box, .rating, p.score, [data-score]').first().text());
      const score = boundedScore(scoreText, 10);
      if (!artist || !title || score === null) continue;

      const reviewCountMatch = /(\d+)\s*reviews?/i.exec(clean(row.text()));
      const criticVotes = reviewCountMatch ? Number(reviewCountMatch[1]) : null;
      const coverEl = row.find('img').first();
      const coverUrl = cleanImageUrl(coverEl.attr('data-src') || coverEl.attr('src'));
      const releaseDate = parseReleaseDate(clean(row.find('.date, .release_date, time').text() || ''));
      const genres = [
        ...new Set(
          row
            .find('.genre, .tag')
            .toArray()
            .map((n) => clean($(n).text()))
            .filter(Boolean)
        )
      ];
      const capturedLinks = extractStreamingLinks($, row);

      byUrl.set(targetUrl.href, {
        id: albumId(artist, title),
        artist,
        title,
        releaseDate,
        format: inferFormat(title),
        ...(coverUrl ? { coverUrl } : {}),
        genres,
        ...(capturedLinks ? { capturedLinks } : {}),
        excluded: false,
        sources: [
          {
            source: 'anydecentmusic',
            url: targetUrl.href,
            score,
            scale: 10,
            votes: criticVotes,
            ...(criticVotes !== null ? { votesDisplay: `${criticVotes} reviews`, criticScore: score, criticVotes } : { criticScore: score }),
            observedAt,
            status: 'ok',
            collectionMethod: 'browser-capture',
            sourcePageUrl: page.href
          }
        ]
      });
    } catch {
      warnings.push('一个 AnyDecentMusic? 条目未能可靠识别，已跳过');
    }
  }

  if (!byUrl.size) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('未在 AnyDecentMusic? 页面识别到有效聚合评分，请确认页面加载完成后重试');
  }

  return {
    source: 'anydecentmusic',
    pageUrl: page.href,
    observedAt,
    albums: [...byUrl.values()],
    warnings
  };
}

export function parseAdmDetail(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.anydecentmusic!;
  const canonicalUrl = canonicalSiteUrl(pageUrl, ['anydecentmusic.com', 'www.anydecentmusic.com'], baseOrigin);
  canonicalUrl.search = '';
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  let artist = clean($('h1 .artist, h2.artist, .album_header .artist').first().text());
  let title = clean($('h1 .title, h1 .album, .album_header .title').first().text());
  if (!artist || !title) {
    const heading = clean($('h1').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text());
    const split = splitArtistTitle(heading.replace(/\s*\|\s*AnyDecentMusic.*$/i, ''));
    if (split) {
      artist = artist || split.artist;
      title = title || split.title;
    }
  }

  const scoreRaw =
    $('[itemprop="ratingValue"], .score_box .score, .score, .rating').first().attr('content') ||
    clean($('[itemprop="ratingValue"], .score_box .score, .score, .rating').first().text());
  const score = boundedScore(scoreRaw, 10);

  if (!artist || !title || score === null) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('当前 AnyDecentMusic? 专辑页未识别到有效聚合评分，请确认页面加载完成后重试');
  }

  const reviewSnippets: ReviewSnippet[] = [];
  $('ul.reviews li, .review_row, .critic_review, tr.review')
    .toArray()
    .slice(0, 6)
    .forEach((node) => {
      const el = $(node);
      const publication = clean(el.find('.publication, .source, .magazine, strong').first().text());
      const text = clean(el.find('.quote, blockquote, p, .excerpt').first().text() || el.text());
      const cScore = boundedScore(clean(el.find('.critic_score, .score').first().text()), 10);
      if (text.length < 12) return;
      const sanitized = sanitizeReviewSnippet(
        {
          ...(publication ? { publication } : {}),
          ...(cScore !== null ? { score: cScore } : {}),
          text: text.slice(0, 300),
          kind: 'critic'
        },
        'anydecentmusic'
      );
      if (sanitized) reviewSnippets.push(sanitized);
    });

  const coverUrl = cleanImageUrl(
    $('.album_cover img, img.cover').first().attr('src') || $('meta[property="og:image"]').attr('content')
  );
  const genres = [
    ...new Set(
      $('.genre, a[href*="/genre/"]')
        .toArray()
        .map((n) => clean($(n).text()))
        .filter(Boolean)
    )
  ];
  const releaseDate = parseReleaseDate(clean($('.release_date, .date, time').first().text() || $('.album_info').text()));
  const capturedLinks = extractStreamingLinks($);
  const criticVotes = reviewSnippets.length || null;
  const observedAt = new Date().toISOString();

  const album: Album = {
    id: albumId(artist, title),
    artist,
    title,
    releaseDate,
    format: inferFormat(title),
    ...(coverUrl ? { coverUrl } : {}),
    genres,
    ...(capturedLinks ? { capturedLinks } : {}),
    excluded: false,
    sources: [
      {
        source: 'anydecentmusic',
        url: canonicalUrl.href,
        score,
        scale: 10,
        votes: criticVotes,
        criticScore: score,
        ...(criticVotes !== null ? { criticVotes, votesDisplay: `${criticVotes} reviews` } : {}),
        observedAt,
        status: 'ok',
        collectionMethod: 'browser-capture',
        sourcePageUrl: canonicalUrl.href,
        detailCaptured: true,
        ...(reviewSnippets.length ? { reviewSnippets } : {})
      }
    ]
  };

  return {
    source: 'anydecentmusic',
    pageUrl: canonicalUrl.href,
    observedAt,
    albums: [album],
    warnings: []
  };
}

/* ---------------- Douban Music (10.0 scale) ---------------- */

const DOUBAN_NON_GENRES = new Set([
  '专辑',
  'Album',
  'EP',
  'Single',
  '黑胶',
  'Vinyl',
  'CD',
  'Audio CD',
  '数字',
  'Digital',
  'Import'
]);

function parseDoubanPubLine(line: string): { artist: string; releaseDate: string; genres: string[]; format: Album['format'] } {
  const parts = line
    .split('/')
    .map((p) => clean(p))
    .filter(Boolean);
  let artist = parts[0] ?? '';
  let releaseDate = '';
  const genres: string[] = [];
  let format: Album['format'] = 'LP';

  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (/^\d{4}(?:-\d{1,2}(?:-\d{1,2})?)?$/.test(part)) {
      if (/^\d{4}$/.test(part)) {
        releaseDate = `${part}-01-01`;
      } else if (/^\d{4}-\d{1,2}$/.test(part)) {
        const [y, m] = part.split('-');
        releaseDate = `${y}-${m!.padStart(2, '0')}-01`;
      } else {
        const [y, m, d] = part.split('-');
        releaseDate = `${y}-${m!.padStart(2, '0')}-${d!.padStart(2, '0')}`;
      }
      continue;
    }
    if (/\bEP\b|迷你专辑/i.test(part)) {
      format = 'EP';
    }
    if (!DOUBAN_NON_GENRES.has(part) && part.length <= 40 && !/^\d+(?:\.\d+)?元$/.test(part)) {
      genres.push(part);
    }
  }

  artist = artist.replace(/^表演者[:：]\s*/, '');
  return { artist, releaseDate, genres, format };
}

export function parseDoubanChart(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.douban!;
  const page = canonicalSiteUrl(pageUrl, ['music.douban.com'], baseOrigin);
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  const observedAt = new Date().toISOString();
  const warnings: string[] = [];
  const byUrl = new Map<string, Album>();

  const rows = $('tr.item, li.subject-item, .article table tr, .item').toArray();
  const candidates =
    rows.length > 0
      ? rows
      : $('a[href*="/subject/"]')
          .map((_, el) => $(el).closest('tr, li, .item, div')[0] ?? el)
          .toArray();

  if (candidates.length > 60) {
    warnings.push('本次只收录当前页面的前 60 个条目');
  }

  for (const el of candidates.slice(0, 60)) {
    const row = $(el);
    try {
      const link = row
        .find('.pl2 a, h2 a, a[href*="/subject/"]')
        .filter((_, node) => /\/subject\/\d+\/?$/i.test(safePathname($(node).attr('href'), page.origin)))
        .first();
      const href = link.attr('href');
      if (!href) continue;

      const targetUrl = canonicalSiteUrl(href, ['music.douban.com'], page.origin);
      targetUrl.search = '';
      if (byUrl.has(targetUrl.href)) continue;

      // Remove secondary subtitle span if nested weirdly, keep anchor text clean
      const linkClone = link.clone();
      linkClone.find('span').remove();
      let title = clean(linkClone.text()) || clean(link.text());
      let artist = clean(row.find('.artist').first().text());
      let releaseDate = '';
      let genres: string[] = [];
      let format: Album['format'] = 'LP';

      const pubText = clean(row.find('.pub, p.pl').first().text());
      if (pubText) {
        const parsed = parseDoubanPubLine(pubText);
        artist = artist || parsed.artist;
        releaseDate = parsed.releaseDate;
        genres = parsed.genres;
        format = parsed.format;
      }

      if (!artist && title) {
        const split = splitArtistTitle(title);
        if (split) {
          artist = split.artist;
          title = split.title;
        }
      }

      const scoreText = clean(row.find('.rating_nums, .rating_num, .score').first().text());
      const score = boundedScore(scoreText, 10);
      if (!artist || !title || score === null) continue;

      const starText = clean(row.find('.star .pl, .pl').text());
      const votesMatch = /(\d[\d,]*)\s*人评价/.exec(starText);
      const votes = votesMatch ? Number(votesMatch[1]!.replace(/,/g, '')) : null;

      const coverEl = row.find('img').first();
      const coverUrl = cleanImageUrl(coverEl.attr('data-src') || coverEl.attr('src'));

      byUrl.set(targetUrl.href, {
        id: albumId(artist, title),
        artist,
        title,
        releaseDate,
        format,
        ...(coverUrl ? { coverUrl } : {}),
        genres,
        excluded: false,
        sources: [
          {
            source: 'douban',
            url: targetUrl.href,
            score,
            scale: 10,
            votes,
            ...(votes !== null ? { votesDisplay: `${votes}人评价` } : {}),
            votesApproximate: false,
            observedAt,
            status: 'ok',
            collectionMethod: 'browser-capture',
            sourcePageUrl: page.href
          }
        ]
      });
    } catch {
      warnings.push('一个豆瓣音乐条目未能可靠识别，已跳过');
    }
  }

  if (!byUrl.size) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('未在豆瓣音乐页面识别到有效专辑评分，请确认页面加载完成后重试');
  }

  return {
    source: 'douban',
    pageUrl: page.href,
    observedAt,
    albums: [...byUrl.values()],
    warnings
  };
}

export function parseDoubanDetail(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.douban!;
  const canonicalUrl = canonicalSiteUrl(pageUrl, ['music.douban.com'], baseOrigin);
  canonicalUrl.search = '';
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  const title = clean(
    $('h1 span[property="v:itemreviewed"], h1 span, h1').first().text() ||
      $('meta[property="og:title"]').attr('content') ||
      ''
  );

  const infoText = $('#info').text();
  const extractInfoField = (label: string): string => {
    const re = new RegExp(`${label}[:：]\\s*([^\\n]+)`);
    return clean(re.exec(infoText)?.[1] ?? '');
  };

  let artist = extractInfoField('表演者');
  if (!artist) {
    artist = clean($('#info a[href*="/musician/"]').toArray().map((n) => clean($(n).text())).filter(Boolean).join(' / '));
  }

  const releaseDateRaw = extractInfoField('发行时间');
  const parsedPub = parseDoubanPubLine(`${artist} / ${releaseDateRaw}`);
  const releaseDate = parsedPub.releaseDate || parseReleaseDate(releaseDateRaw);

  const genreRaw = extractInfoField('流派');
  const genres = genreRaw
    ? genreRaw
        .split(/[/,，]/)
        .map((g) => clean(g))
        .filter((g) => g && !DOUBAN_NON_GENRES.has(g))
    : [];

  const format = inferFormat(`${title} ${extractInfoField('版本特性')}`);

  const scoreText = clean($('strong.rating_num, .rating_num, [property="v:average"]').first().text());
  const score = boundedScore(scoreText, 10);

  if (!artist || !title || score === null) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('当前豆瓣音乐条目页未识别到有效评分，请确认页面加载完成后重试');
  }

  const votesRaw = clean($('span[property="v:votes"], .rating_people span').first().text());
  const votes = votesRaw && /^\d+$/.test(votesRaw.replace(/,/g, '')) ? Number(votesRaw.replace(/,/g, '')) : null;
  const coverUrl = cleanImageUrl(
    $('#mainpic img, .nbg img').first().attr('src') || $('meta[property="og:image"]').attr('content')
  );

  const reviewSnippets: ReviewSnippet[] = [];
  $('#link-report .all, #link-report [property="v:summary"], .comment-item .short')
    .toArray()
    .slice(0, 4)
    .forEach((el) => {
      const text = clean($(el).text());
      if (text.length < 15) return;
      const sanitized = sanitizeReviewSnippet({ text: text.slice(0, 320), kind: 'user' }, 'douban');
      if (sanitized) reviewSnippets.push(sanitized);
    });

  const observedAt = new Date().toISOString();
  const album: Album = {
    id: albumId(artist, title),
    artist,
    title,
    releaseDate,
    format,
    ...(coverUrl ? { coverUrl } : {}),
    genres,
    excluded: false,
    sources: [
      {
        source: 'douban',
        url: canonicalUrl.href,
        score,
        scale: 10,
        votes,
        ...(votes !== null ? { votesDisplay: `${votes}人评价` } : {}),
        votesApproximate: false,
        observedAt,
        status: 'ok',
        collectionMethod: 'browser-capture',
        sourcePageUrl: canonicalUrl.href,
        detailCaptured: true,
        ...(reviewSnippets.length ? { reviewSnippets } : {})
      }
    ]
  };

  return {
    source: 'douban',
    pageUrl: canonicalUrl.href,
    observedAt,
    albums: [album],
    warnings: []
  };
}
