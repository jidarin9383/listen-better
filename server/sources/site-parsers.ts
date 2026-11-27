import { load } from 'cheerio';
import { sanitizeReviewSnippet } from '../../shared/review-evidence.js';
import type { Album, CapturedStreamingLinks, ChartCapture, ReviewSnippet } from '../../shared/types.js';
import { albumId } from '../policy.js';
import { cleanAlbumTitle, cleanCapturedAlbum, isLikelyNonAlbumArticle } from './normalize.js';
import {
  CaptureError,
  cleanImageUrl,
  extractStreamingLinks,
  isChallenge,
  normalizeBandcampUrl,
  origins,
  parseReleaseDate,
  parseVotes
} from './parsers.js';

const INTERSTITIAL_SELECTOR =
  '#challenge-form, #challenge-running, #cf-challenge-running, #challenge-stage, .cf-browser-verification, #challenge-error-text, #challenge-body-text, #cf-wrapper';
const TURNSTILE_SELECTOR =
  '#turnstile-wrapper, .cf-turnstile, iframe[src*="challenges.cloudflare.com"], input[name="cf-turnstile-response"], input[id^="cf-chl-widget-"], .ray-id, a[href*="cloudflare.com"][href*="utm_source=challenge"]';
const CHALLENGE_ERROR = '当前页面仍需要验证，请在独立浏览器中完成后再收录';

const clean = (value: string): string => value.replace(/\s+/g, ' ').trim();

function resolveAssetUrl(raw: string | undefined | null, origin: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /^data:/i.test(trimmed)) return undefined;
  try {
    return cleanImageUrl(new URL(trimmed, origin).href);
  } catch {
    return cleanImageUrl(trimmed);
  }
}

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

  const chRows = $('.ch-item').toArray();
  const legacyRows = $('tr.alt1, tr.alt2, table.best tr, .review-row, .album-row, li.album-item, div.review_row').toArray();
  const rows = chRows.length > 0 ? chRows : legacyRows;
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
      const link = row.is('a[href]')
        ? row
        : row
            .find('a[href]')
            .filter((_, node) => /^\/(?:review|album)\/\d+\//i.test(safePathname($(node).attr('href'), page.origin)))
            .first();
      const fallbackClosest = link.length ? link : row.closest('a[href]');
      const href = (fallbackClosest.length ? fallbackClosest : row.find('a[href]').first()).attr('href');
      if (!href) continue;

      const targetUrl = canonicalSiteUrl(href, ['www.sputnikmusic.com', 'sputnikmusic.com'], page.origin);
      targetUrl.search = '';
      if (byUrl.has(targetUrl.href)) continue;

      let artist = clean(row.find('.ch-name b, .artist, .band, td.artist b, b a[href*="/bands/"]').first().text());
      let title = clean(row.find('.ch-name span, .title, .album, .release, font.album').first().text());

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
        clean(row.find('.ch-votes b, .score, .rating, .avg, [data-score], font[color]').first().text()) ||
        row.find('[data-score]').attr('data-score') ||
        '';
      let score = boundedScore(rawScoreText, 5);
      if (score === null) {
        const fallbackMatch = /\b([0-4]\.\d|5\.0)\b/.exec(clean(row.text()));
        if (fallbackMatch) score = Number(fallbackMatch[1]);
      }

      if (!artist || !title || score === null) continue;

      const chVotesEl = row.find('.ch-votes').first();
      let votesText = clean(row.find('.votes, .ratings').text() || '');
      if (!votesText && chVotesEl.length) {
        const chVotesClone = chVotesEl.clone();
        chVotesClone.find('b, strong').remove();
        votesText = clean(chVotesClone.text());
      }
      if (!votesText) votesText = clean(row.text());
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
      const coverEl = row.find('.ch-cover img, img').first();
      const coverUrl = resolveAssetUrl(coverEl.attr('data-src') || coverEl.attr('src'), page.origin);
      const releaseDate = parseReleaseDate(clean(row.find('.date, .release-date, .year').text() || row.text()));
      const capturedLinks = extractStreamingLinks($, row);
      const format = inferFormat(`${title} ${clean(row.text())}`);

      const cleaned = cleanCapturedAlbum({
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
      if (cleaned) byUrl.set(targetUrl.href, cleaned);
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

  const scoredRows = $('tr.item, li.subject-item, .article table tr').toArray();
  const entryContainers = $('p.entry')
    .toArray()
    .map((el) => $(el).closest('li, tr, .item')[0] ?? el);
  const combinedNodes = [...new Set([...scoredRows, ...entryContainers])];
  const candidates =
    combinedNodes.length > 0
      ? combinedNodes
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
        .find('.pl2 a, h2 a, p.entry a, a[href*="/subject/"]')
        .filter((_, node) => /\/subject\/\d+\/?$/i.test(safePathname($(node).attr('href'), page.origin)))
        .first();
      const href = link.attr('href');
      if (!href) continue;

      const targetUrl = canonicalSiteUrl(href, ['music.douban.com'], page.origin);
      targetUrl.search = '';
      if (byUrl.has(targetUrl.href)) continue;

      const linkClone = link.clone();
      linkClone.find('span').remove();
      let title = clean(linkClone.text()) || clean(link.text());
      let artist = clean(row.find('.artist').first().text());
      let releaseDate = '';
      let genres: string[] = [];
      let format: Album['format'] = /\bEP\b/i.test(title) ? 'EP' : 'LP';

      const pubText = clean(row.find('.pub, p.pl').first().text());
      if (pubText) {
        const parsed = parseDoubanPubLine(pubText);
        artist = artist || parsed.artist;
        releaseDate = parsed.releaseDate;
        genres = parsed.genres;
        format = parsed.format;
      }

      const entryEl = row.find('p.entry').first().length
        ? row.find('p.entry').first()
        : row.is('p.entry')
          ? row
          : $();
      if (!artist && entryEl.length) {
        const entryClone = entryEl.clone();
        entryClone.find('a[href*="/subject/"]').first().remove();
        artist = clean(entryClone.text()).replace(/^[\s/—–\-:：]+/, '').trim();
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
      const isRankEntry = entryEl.length > 0;
      if (!artist || !title || (score === null && !isRankEntry)) continue;

      const starText = clean(row.find('.star .pl, .pl').text());
      const votesMatch = /(\d[\d,]*)\s*人评价/.exec(starText);
      const votes = votesMatch ? Number(votesMatch[1]!.replace(/,/g, '')) : null;

      const coverEl = row.find('img').first();
      const coverUrl = resolveAssetUrl(coverEl.attr('data-src') || coverEl.attr('src'), page.origin);

      const cleaned = cleanCapturedAlbum({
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
            ...(score === null ? { editorialPick: true } : {}),
            votesApproximate: false,
            observedAt,
            status: 'ok',
            collectionMethod: 'browser-capture',
            sourcePageUrl: page.href
          }
        ]
      });
      if (cleaned) byUrl.set(targetUrl.href, cleaned);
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


/* ---------------- Editorial Music Sites (Bandcamp Daily / Stereogum / The Quietus) ---------------- */

const EDITORIAL_PREFIX_RE =
  /^(?:album\s+of\s+the\s+(?:day|week)|reissue\s+of\s+the\s+week|(?:lead\s+|premature\s+evaluation|album\s+)?reviews?|premature\s+evaluation)\s*[:：\-–—]\s*/i;

function stripEditorialPrefixOnly(raw: string): string {
  let s = clean(raw);
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s.replace(EDITORIAL_PREFIX_RE, '').trim();
  }
  return s;
}

function splitEditorialIdentity(raw: string, allowPossessive: boolean): { artist: string; title: string } | null {
  const headline = stripEditorialPrefixOnly(raw);
  if (!headline) return null;

  const doubleQuoted = /^(.+?)(?:[,:：]|\s+)?\s*[“"]([^”"]{2,140})[”"](?:\s*(?:\(|\[|\||—|–|-).*)?$/.exec(headline);
  if (doubleQuoted) {
    const artist = clean(doubleQuoted[1]!).replace(/[,:：\-–—]+$/, '').trim();
    const title = clean(doubleQuoted[2]!);
    if (artist && title) return { artist, title };
  }

  const singleQuoted = /^(.+?)(?:[,:：]|\s+)?\s*[‘']([^’']{2,140})[’'](?:\s*(?:\(|\[|\||—|–|-).*)?$/.exec(headline);
  if (singleQuoted) {
    const artist = clean(singleQuoted[1]!).replace(/[,:：\-–—]+$/, '').trim();
    const title = clean(singleQuoted[2]!);
    if (artist && title) return { artist, title };
  }

  const dashed = splitArtistTitle(headline);
  if (dashed) return dashed;

  if (allowPossessive) {
    const poss = /^(.+?)[’']s\s+(.{2,120})$/.exec(headline);
    if (poss) {
      return { artist: clean(poss[1]!), title: clean(poss[2]!) };
    }
  }

  const byMatch = /^(.{2,120}?)\s+by\s+(.{2,100})$/i.exec(headline);
  if (byMatch) {
    return { artist: clean(byMatch[2]!), title: clean(byMatch[1]!) };
  }

  return null;
}

function extractEmHeadingIdentity(
  $: ReturnType<typeof load>,
  node: ReturnType<ReturnType<typeof load>>
): { artist: string; title: string } | null {
  const em = node.find('em, i').last();
  const emTitle = clean(em.text());
  if (!emTitle || emTitle.length > 140) return null;
  const clone = node.clone();
  clone.find('em, i').last().remove();
  const rawBefore = stripEditorialPrefixOnly(clean(clone.text())).replace(/[,:：\-–—]+$/, '').trim();
  if (rawBefore && rawBefore.length <= 120) {
    return { artist: rawBefore, title: emTitle };
  }
  return null;
}

function buildEditorialSnippets(
  $: ReturnType<typeof load>,
  selectors: string,
  publication: string,
  sourceId: string
): { editorialSummary?: string; reviewSnippets: ReviewSnippet[] } {
  const paragraphs = $(selectors)
    .toArray()
    .map((p) => clean($(p).text()))
    .filter((txt) => txt.length >= 35 && !/^(?:subscribe|sign up|follow us|copyright|all rights reserved)/i.test(txt));

  const reviewSnippets: ReviewSnippet[] = [];
  for (const text of paragraphs.slice(0, 3)) {
    const sn = sanitizeReviewSnippet({ publication, text: text.slice(0, 360), kind: 'critic' }, sourceId);
    if (sn) reviewSnippets.push(sn);
  }
  const summaryRaw = paragraphs[0] ?? '';
  const editorialSummary = summaryRaw ? summaryRaw.slice(0, 260) : undefined;
  return { ...(editorialSummary ? { editorialSummary } : {}), reviewSnippets };
}

/* ---------------- Bandcamp Daily (Album of the Day) ---------------- */

export function parseBandcampDailyChart(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.bandcamp_daily!;
  const page = canonicalSiteUrl(pageUrl, ['daily.bandcamp.com'], baseOrigin);
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  const observedAt = new Date().toISOString();
  const warnings: string[] = [];
  const byUrl = new Map<string, Album>();

  const cardRows = $('article, .list-article, .aotd-article').toArray();
  const candidates =
    cardRows.length > 0
      ? cardRows
      : $('a.title[href*="/album-of-the-day/"], a[href*="/album-of-the-day/"]')
          .filter((_, el) => /^\/album-of-the-day\/[^/]+\/?$/i.test(safePathname($(el).attr('href'), page.origin)))
          .map((_, el) => $(el).closest('article, .list-article, li, div')[0] ?? el)
          .toArray();

  if (candidates.length > 60) {
    warnings.push('本次只收录当前页面的前 60 个条目');
  }

  for (const el of candidates.slice(0, 60)) {
    const row = $(el);
    try {
      const link = row
        .find('a.title[href*="/album-of-the-day/"], a[href*="/album-of-the-day/"]')
        .filter((_, node) => /^\/album-of-the-day\/[^/]+\/?$/i.test(safePathname($(node).attr('href'), page.origin)))
        .first();
      const titleAnchor = link.length ? link : row.is('a[href*="/album-of-the-day/"]') ? row : $();
      const href = titleAnchor.attr('href');
      if (!href) continue;

      const targetUrl = canonicalSiteUrl(href, ['daily.bandcamp.com'], page.origin);
      targetUrl.search = '';
      if (byUrl.has(targetUrl.href)) continue;

      const headline = clean(
        row.find('a.title, h2, h3').first().text() || titleAnchor.text()
      );
      if (!headline || isLikelyNonAlbumArticle('', headline, targetUrl.href)) continue;

      const parsed = splitEditorialIdentity(headline, false);
      if (!parsed) continue;

      const dateText = clean(row.find('.article-info-text, time, .date').first().text())
        .replace(/^album\s+of\s+the\s+day\s*[·|•\-–—]?\s*/i, '');
      const releaseDate = parseReleaseDate(dateText);
      const coverEl = row.find('a.thumb img, .aotd-image img, img').first();
      const coverUrl = resolveAssetUrl(coverEl.attr('data-src') || coverEl.attr('src'), page.origin);

      const summaryCandidate = clean(
        row.find('.article-info-text + p, .teaser, .excerpt, p').first().text()
      );
      const editorialSummary = summaryCandidate.length >= 20 ? summaryCandidate.slice(0, 260) : undefined;
      const snippet = editorialSummary
        ? sanitizeReviewSnippet({ publication: 'Bandcamp Daily', text: summaryCandidate.slice(0, 360), kind: 'critic' }, 'bandcamp_daily')
        : null;

      const genres = row
        .find('.tag, .genre, a[href*="/genres/"]')
        .toArray()
        .map((n) => clean($(n).text()))
        .filter(Boolean);
      const capturedLinks = extractStreamingLinks($, row);

      const cleaned = cleanCapturedAlbum({
        id: albumId(parsed.artist, parsed.title),
        artist: parsed.artist,
        title: parsed.title,
        releaseDate,
        format: /\breissue\b/i.test(headline) ? 'Reissue' : /\bEP\b/i.test(parsed.title) ? 'EP' : 'LP',
        ...(coverUrl ? { coverUrl } : {}),
        genres,
        ...(capturedLinks ? { capturedLinks } : {}),
        excluded: false,
        sources: [
          {
            source: 'bandcamp_daily',
            url: targetUrl.href,
            score: null,
            scale: 10,
            votes: null,
            editorialPick: true,
            ...(editorialSummary ? { editorialSummary } : {}),
            ...(snippet ? { reviewSnippets: [snippet] } : {}),
            observedAt,
            status: 'ok',
            collectionMethod: 'browser-capture',
            sourcePageUrl: page.href
          }
        ]
      });
      if (cleaned) byUrl.set(targetUrl.href, cleaned);
    } catch {
      warnings.push('一个 Bandcamp Daily 条目未能可靠识别，已跳过');
    }
  }

  if (!byUrl.size) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('未在 Bandcamp Daily 页面识别到有效专辑推荐，请确认页面加载完成后重试');
  }

  return {
    source: 'bandcamp_daily',
    pageUrl: page.href,
    observedAt,
    albums: [...byUrl.values()],
    warnings
  };
}

export function parseBandcampDailyDetail(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.bandcamp_daily!;
  const canonicalUrl = canonicalSiteUrl(pageUrl, ['daily.bandcamp.com'], baseOrigin);
  canonicalUrl.search = '';
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  const headline = clean(
    $('h1, .article-title').first().text() || $('meta[property="og:title"]').attr('content') || ''
  );
  const parsed = headline ? splitEditorialIdentity(headline, false) : null;
  if (!parsed || isLikelyNonAlbumArticle(parsed.artist, headline, canonicalUrl.href)) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('当前 Bandcamp Daily 页面未识别到有效专辑信息，请确认页面加载完成后重试');
  }

  const releaseDate = parseReleaseDate(
    clean($('time[datetime]').first().attr('datetime') || $('.article-info-text, .credits, time, .date').first().text())
  );
  const coverUrl = resolveAssetUrl(
    $('.mpalbumart img, article img, .hero img').first().attr('src') || $('meta[property="og:image"]').attr('content'),
    canonicalUrl.origin
  );
  const genres = $('a[href*="/genres/"], .tag, .genre')
    .toArray()
    .map((n) => clean($(n).text()))
    .filter(Boolean);

  let capturedLinks: CapturedStreamingLinks | undefined = extractStreamingLinks($);
  $('a[href*=".bandcamp.com/album/"]').each((_, node) => {
    if (capturedLinks?.bandcamp) return;
    const bc = normalizeBandcampUrl($(node).attr('href'));
    if (bc) capturedLinks = { ...(capturedLinks ?? {}), bandcamp: bc };
  });

  const { editorialSummary, reviewSnippets } = buildEditorialSnippets(
    $,
    '#p-daily-article p, .article-body p, article p, main p',
    'Bandcamp Daily',
    'bandcamp_daily'
  );
  const observedAt = new Date().toISOString();

  const cleaned = cleanCapturedAlbum({
    id: albumId(parsed.artist, parsed.title),
    artist: parsed.artist,
    title: parsed.title,
    releaseDate,
    format: /\breissue\b/i.test(headline) ? 'Reissue' : /\bEP\b/i.test(parsed.title) ? 'EP' : 'LP',
    ...(coverUrl ? { coverUrl } : {}),
    genres,
    ...(capturedLinks ? { capturedLinks } : {}),
    excluded: false,
    sources: [
      {
        source: 'bandcamp_daily',
        url: canonicalUrl.href,
        score: null,
        scale: 10,
        votes: null,
        editorialPick: true,
        ...(editorialSummary ? { editorialSummary } : {}),
        ...(reviewSnippets.length ? { reviewSnippets } : {}),
        observedAt,
        status: 'ok',
        collectionMethod: 'browser-capture',
        sourcePageUrl: canonicalUrl.href,
        detailCaptured: true
      }
    ]
  });

  if (!cleaned) {
    throw new CaptureError('当前 Bandcamp Daily 页面属于非专辑栏目，已跳过收录');
  }

  return {
    source: 'bandcamp_daily',
    pageUrl: canonicalUrl.href,
    observedAt,
    albums: [cleaned],
    warnings: []
  };
}

/* ---------------- Stereogum (Album of the Week) ---------------- */

export function parseStereogumChart(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.stereogum!;
  const page = canonicalSiteUrl(pageUrl, ['stereogum.com', 'www.stereogum.com'], baseOrigin);
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  const observedAt = new Date().toISOString();
  const warnings: string[] = [];
  const byUrl = new Map<string, Album>();

  const cardRows = $('[class*="PostCard_stackedWrapper"], [class*="PostCard_"], article, .article-card').toArray();
  const candidates =
    cardRows.length > 0
      ? cardRows
      : $('main h2, main h3, h3 a[href]')
          .map((_, el) => $(el).closest('article, li, div')[0] ?? el)
          .toArray();

  if (candidates.length > 60) {
    warnings.push('本次只收录当前页面的前 60 个条目');
  }

  for (const el of candidates.slice(0, 60)) {
    const row = $(el);
    try {
      const heading = row.find('h3[class*="PostCard_title"], h2, h3').first();
      const link = (
        heading.find('a[href]').first().length
          ? heading.find('a[href]').first()
          : heading.closest('a[href]').length
            ? heading.closest('a[href]')
            : row.find('a[href]').first()
      );
      const href = link.attr('href');
      if (!href) continue;

      const targetUrl = canonicalSiteUrl(href, ['stereogum.com', 'www.stereogum.com'], page.origin);
      targetUrl.search = '';
      if (targetUrl.pathname.startsWith('/category/')) continue;
      if (byUrl.has(targetUrl.href)) continue;

      const headingEl = heading.length ? heading : link;
      const rawHeadline = clean(headingEl.text());
      if (!rawHeadline || isLikelyNonAlbumArticle('', rawHeadline, targetUrl.href)) continue;

      const hadEditorialPrefix = EDITORIAL_PREFIX_RE.test(rawHeadline);
      const parsed =
        extractEmHeadingIdentity($, headingEl) ??
        splitEditorialIdentity(rawHeadline, hadEditorialPrefix);
      if (!parsed) continue;

      const dateText = clean(
        row.find('[class*="dateWrapper"] span, time, .date').first().attr('datetime') ||
          row.find('[class*="dateWrapper"] span, time, .date').first().text()
      );
      const releaseDate = parseReleaseDate(dateText);
      const coverEl = row.find('img').first();
      const coverUrl = resolveAssetUrl(coverEl.attr('data-src') || coverEl.attr('src'), page.origin);
      const summaryText = clean(row.find('p[class*="excerpt"], p[class*="dek"], .excerpt, p').first().text());
      const editorialSummary = summaryText.length >= 20 ? summaryText.slice(0, 260) : undefined;
      const snippet = editorialSummary
        ? sanitizeReviewSnippet({ publication: 'Stereogum', text: summaryText.slice(0, 360), kind: 'critic' }, 'stereogum')
        : null;
      const genres = row
        .find('.tags a, .category a')
        .toArray()
        .map((n) => clean($(n).text()))
        .filter(Boolean);
      const capturedLinks = extractStreamingLinks($, row);

      const cleaned = cleanCapturedAlbum({
        id: albumId(parsed.artist, parsed.title),
        artist: parsed.artist,
        title: parsed.title,
        releaseDate,
        format: /\breissue\b/i.test(rawHeadline) ? 'Reissue' : /\bEP\b/i.test(parsed.title) ? 'EP' : 'LP',
        ...(coverUrl ? { coverUrl } : {}),
        genres,
        ...(capturedLinks ? { capturedLinks } : {}),
        excluded: false,
        sources: [
          {
            source: 'stereogum',
            url: targetUrl.href,
            score: null,
            scale: 10,
            votes: null,
            editorialPick: true,
            ...(editorialSummary ? { editorialSummary } : {}),
            ...(snippet ? { reviewSnippets: [snippet] } : {}),
            observedAt,
            status: 'ok',
            collectionMethod: 'browser-capture',
            sourcePageUrl: page.href
          }
        ]
      });
      if (cleaned) byUrl.set(targetUrl.href, cleaned);
    } catch {
      warnings.push('一个 Stereogum 条目未能可靠识别，已跳过');
    }
  }

  if (!byUrl.size) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('未在 Stereogum 页面识别到有效专辑推荐，请确认页面加载完成后重试');
  }

  return {
    source: 'stereogum',
    pageUrl: page.href,
    observedAt,
    albums: [...byUrl.values()],
    warnings
  };
}

export function parseStereogumDetail(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.stereogum!;
  const canonicalUrl = canonicalSiteUrl(pageUrl, ['stereogum.com', 'www.stereogum.com'], baseOrigin);
  canonicalUrl.search = '';
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  const headingEl = $('h1').first();
  const rawHeadline = clean(headingEl.text() || $('meta[property="og:title"]').attr('content') || '');
  const hadEditorialPrefix = EDITORIAL_PREFIX_RE.test(rawHeadline);
  const parsed =
    (headingEl.length ? extractEmHeadingIdentity($, headingEl) : null) ??
    splitEditorialIdentity(rawHeadline, hadEditorialPrefix);

  if (!parsed || isLikelyNonAlbumArticle(parsed.artist, rawHeadline, canonicalUrl.href)) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('当前 Stereogum 页面未识别到有效专辑信息，请确认页面加载完成后重试');
  }

  const releaseDate = parseReleaseDate(
    clean($('time[datetime]').first().attr('datetime') || $('[class*="dateWrapper"] span, time, .date').first().text())
  );
  const coverUrl = resolveAssetUrl(
    $('article img, [class*="ArticleHero"] img').first().attr('src') || $('meta[property="og:image"]').attr('content'),
    canonicalUrl.origin
  );
  const genres = $('.tags a, a[href*="/tag/"]')
    .toArray()
    .map((n) => clean($(n).text()))
    .filter(Boolean);
  const capturedLinks = extractStreamingLinks($);
  const { editorialSummary, reviewSnippets } = buildEditorialSnippets(
    $,
    '[class*="ArticleBody"] p, .article-content p, article p',
    'Stereogum',
    'stereogum'
  );
  const observedAt = new Date().toISOString();

  const cleaned = cleanCapturedAlbum({
    id: albumId(parsed.artist, parsed.title),
    artist: parsed.artist,
    title: parsed.title,
    releaseDate,
    format: /\breissue\b/i.test(rawHeadline) ? 'Reissue' : /\bEP\b/i.test(parsed.title) ? 'EP' : 'LP',
    ...(coverUrl ? { coverUrl } : {}),
    genres,
    ...(capturedLinks ? { capturedLinks } : {}),
    excluded: false,
    sources: [
      {
        source: 'stereogum',
        url: canonicalUrl.href,
        score: null,
        scale: 10,
        votes: null,
        editorialPick: true,
        ...(editorialSummary ? { editorialSummary } : {}),
        ...(reviewSnippets.length ? { reviewSnippets } : {}),
        observedAt,
        status: 'ok',
        collectionMethod: 'browser-capture',
        sourcePageUrl: canonicalUrl.href,
        detailCaptured: true
      }
    ]
  });

  if (!cleaned) {
    throw new CaptureError('当前 Stereogum 页面属于非专辑新闻或栏目，已跳过收录');
  }

  return {
    source: 'stereogum',
    pageUrl: canonicalUrl.href,
    observedAt,
    albums: [cleaned],
    warnings: []
  };
}

/* ---------------- The Quietus (Album of the Week & Reviews) ---------------- */

function parseQuietusHeadline(raw: string): { artist: string; title: string } | null {
  const headline = clean(raw);
  if (!headline) return null;

  const colonIdx = headline.lastIndexOf(': ');
  if (colonIdx > 0) {
    const right = clean(headline.slice(colonIdx + 2));
    const byMatch = /^(.{1,120}?)\s+by\s+(.{1,100})$/i.exec(right);
    if (byMatch) {
      return {
        title: cleanAlbumTitle(byMatch[1]!),
        artist: clean(byMatch[2]!)
      };
    }
  }

  const directBy = /^(.{1,120}?)\s+by\s+(.{1,100})$/i.exec(stripEditorialPrefixOnly(headline));
  if (directBy) {
    return {
      title: cleanAlbumTitle(directBy[1]!),
      artist: clean(directBy[2]!)
    };
  }

  return splitEditorialIdentity(headline, EDITORIAL_PREFIX_RE.test(headline));
}

export function parseQuietusChart(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.the_quietus!;
  const page = canonicalSiteUrl(pageUrl, ['thequietus.com', 'www.thequietus.com'], baseOrigin);
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  const observedAt = new Date().toISOString();
  const warnings: string[] = [];
  const byUrl = new Map<string, Album>();

  const cardRows = $('article, .post-card, .review-card, .entry').toArray();
  const candidates =
    cardRows.length > 0
      ? cardRows
      : $('a[href*="/quietus-reviews/"]')
          .filter((_, el) => {
            const p = safePathname($(el).attr('href'), page.origin);
            return /^\/(?:columns\/)?quietus-reviews\/(?:album-of-the-week\/)?[^/]+\/?$/.test(p) &&
              !/^\/columns\/quietus-reviews\/album-of-the-week\/?$/.test(p);
          })
          .map((_, el) => $(el).closest('article, li, div')[0] ?? el)
          .toArray();

  if (candidates.length > 60) {
    warnings.push('本次只收录当前页面的前 60 个条目');
  }

  for (const el of candidates.slice(0, 60)) {
    const row = $(el);
    try {
      const link = row
        .find('h2 a[href], h3 a[href], a[href*="/quietus-reviews/"]')
        .filter((_, node) => !/^\/columns\/quietus-reviews\/album-of-the-week\/?$/.test(safePathname($(node).attr('href'), page.origin)))
        .first();
      const targetAnchor = link.length ? link : row.is('a[href]') ? row : row.find('a[href]').first();
      const href = targetAnchor.attr('href');
      if (!href) continue;

      const targetUrl = canonicalSiteUrl(href, ['thequietus.com', 'www.thequietus.com'], page.origin);
      targetUrl.search = '';
      if (byUrl.has(targetUrl.href)) continue;

      const rawHeadline = clean(row.find('h2, h3').first().text() || targetAnchor.text());
      if (!rawHeadline || isLikelyNonAlbumArticle('', rawHeadline, targetUrl.href)) continue;

      const parsed = parseQuietusHeadline(rawHeadline);
      if (!parsed || isLikelyNonAlbumArticle(parsed.artist, rawHeadline, targetUrl.href)) continue;

      const releaseDate = parseReleaseDate(
        clean(row.find('time').first().attr('datetime') || row.find('time, .date').first().text())
      );
      const coverEl = row.find('img').first();
      const coverUrl = resolveAssetUrl(coverEl.attr('data-src') || coverEl.attr('src'), page.origin);
      const summaryText = clean(row.find('.excerpt, p').first().text());
      const editorialSummary = summaryText.length >= 20 ? summaryText.slice(0, 260) : undefined;
      const snippet = editorialSummary
        ? sanitizeReviewSnippet({ publication: 'The Quietus', text: summaryText.slice(0, 360), kind: 'critic' }, 'the_quietus')
        : null;
      const capturedLinks = extractStreamingLinks($, row);

      const cleaned = cleanCapturedAlbum({
        id: albumId(parsed.artist, parsed.title),
        artist: parsed.artist,
        title: parsed.title,
        releaseDate,
        format: /\breissue\b/i.test(rawHeadline) ? 'Reissue' : /\bEP\b/i.test(parsed.title) ? 'EP' : 'LP',
        ...(coverUrl ? { coverUrl } : {}),
        genres: [],
        ...(capturedLinks ? { capturedLinks } : {}),
        excluded: false,
        sources: [
          {
            source: 'the_quietus',
            url: targetUrl.href,
            score: null,
            scale: 10,
            votes: null,
            editorialPick: true,
            ...(editorialSummary ? { editorialSummary } : {}),
            ...(snippet ? { reviewSnippets: [snippet] } : {}),
            observedAt,
            status: 'ok',
            collectionMethod: 'browser-capture',
            sourcePageUrl: page.href
          }
        ]
      });
      if (cleaned) byUrl.set(targetUrl.href, cleaned);
    } catch {
      warnings.push('一个 The Quietus 条目未能可靠识别，已跳过');
    }
  }

  if (!byUrl.size) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('未在 The Quietus 页面识别到有效专辑推荐，请确认页面加载完成后重试');
  }

  return {
    source: 'the_quietus',
    pageUrl: page.href,
    observedAt,
    albums: [...byUrl.values()],
    warnings
  };
}

export function parseQuietusDetail(html: string, pageUrl: string): ChartCapture {
  const baseOrigin = origins.the_quietus!;
  const canonicalUrl = canonicalSiteUrl(pageUrl, ['thequietus.com', 'www.thequietus.com'], baseOrigin);
  canonicalUrl.search = '';
  const $ = load(html);
  $('script,style,noscript').remove();
  assertSiteNotChallenge($);

  const rawHeadline = clean($('h1').first().text() || $('meta[property="og:title"]').attr('content') || '');
  const parsed = rawHeadline ? parseQuietusHeadline(rawHeadline) : null;
  if (!parsed || isLikelyNonAlbumArticle(parsed.artist, rawHeadline, canonicalUrl.href)) {
    if (hasTurnstileWidget($)) throw new CaptureError(CHALLENGE_ERROR);
    throw new CaptureError('当前 The Quietus 页面未识别到有效专辑信息，请确认页面加载完成后重试');
  }

  const releaseDate = parseReleaseDate(
    clean($('time[datetime]').first().attr('datetime') || $('time, .date').first().text())
  );
  const coverUrl = resolveAssetUrl(
    $('article img, .post-thumbnail img').first().attr('src') || $('meta[property="og:image"]').attr('content'),
    canonicalUrl.origin
  );
  const capturedLinks = extractStreamingLinks($);
  const { editorialSummary, reviewSnippets } = buildEditorialSnippets(
    $,
    'article p, .entry-content p, main p',
    'The Quietus',
    'the_quietus'
  );
  const observedAt = new Date().toISOString();

  const cleaned = cleanCapturedAlbum({
    id: albumId(parsed.artist, parsed.title),
    artist: parsed.artist,
    title: parsed.title,
    releaseDate,
    format: /\breissue\b/i.test(rawHeadline) ? 'Reissue' : /\bEP\b/i.test(parsed.title) ? 'EP' : 'LP',
    ...(coverUrl ? { coverUrl } : {}),
    genres: [],
    ...(capturedLinks ? { capturedLinks } : {}),
    excluded: false,
    sources: [
      {
        source: 'the_quietus',
        url: canonicalUrl.href,
        score: null,
        scale: 10,
        votes: null,
        editorialPick: true,
        ...(editorialSummary ? { editorialSummary } : {}),
        ...(reviewSnippets.length ? { reviewSnippets } : {}),
        observedAt,
        status: 'ok',
        collectionMethod: 'browser-capture',
        sourcePageUrl: canonicalUrl.href,
        detailCaptured: true
      }
    ]
  });

  if (!cleaned) {
    throw new CaptureError('当前 The Quietus 页面属于非专辑栏目或综述，已跳过收录');
  }

  return {
    source: 'the_quietus',
    pageUrl: canonicalUrl.href,
    observedAt,
    albums: [cleaned],
    warnings: []
  };
}
