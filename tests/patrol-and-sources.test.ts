import { lookup } from 'node:dns/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import type { Album, PatrolTarget } from '../shared/types.js';
import { PatrolService } from '../server/patrol.js';
import { ExtensionService } from '../server/extension.js';
import { decide, defaultSettings, isObservationFresh } from '../server/policy.js';
import { formatSourceScore } from '../shared/format.js';
import { parseChart, parseCapturedPage } from '../server/sources/charts.js';
import { parseCustomCapturedPage } from '../server/sources/custom-parser.js';
import {
  canonicalMatchTitle,
  cleanAlbumTitle,
  cleanArtistName,
  cleanEditorialSummary,
  isLikelyNonAlbumArticle,
  normalizeGenres
} from '../server/sources/normalize.js';
import { assertSafePublicUrl, parseRssFeed } from '../server/sources/rss.js';
import { Store } from '../server/store.js';
import { autoCorroborateAlbums } from '../server/personal/corroborate.js';

vi.mock('node:dns/promises', { spy: true });

describe('SSRF guard, multi-site parsers, RSS patrol & extensible sources', () => {
  it('blocks private, loopback, CGNAT, link-local, metadata, IPv6 private & local hostnames in SSRF guard', async () => {
    const blockedUrls = [
      'http://127.0.0.1:3210/feed',
      'http://192.168.1.1/rss.xml',
      'http://10.0.0.5/feed',
      'https://100.64.0.1/feed',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]:8080/feed',
      'http://[fd00::1]/feed',
      'http://localhost/feed',
      'https://nas.local/feed',
      'https://user:pass@example.com/feed'
    ];
    for (const url of blockedUrls) {
      await expect(assertSafePublicUrl(url, { skipDns: true })).rejects.toThrow();
    }
    const safe = await assertSafePublicUrl('https://daily.bandcamp.com/feed', { skipDns: true });
    expect(safe.hostname).toBe('daily.bandcamp.com');
  });

  it('parses Bandcamp Daily, Stereogum, The Quietus and generic Atom feeds with zero score fabrication', () => {
    const bandcampRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
        <channel>
          <title>Bandcamp Daily</title>
          <item>
            <title>Album of the Day: Miso Extra, “Earcandy”</title>
            <link>https://daily.bandcamp.com/album-of-the-day/miso-extra-earcandy-review</link>
            <pubDate>Fri, 14 Feb 2025 10:00:00 GMT</pubDate>
            <category>Electronic</category>
            <description><![CDATA[<p>Sharply produced hyper-pop meets neon synth hooks on <a href="https://misoextra.bandcamp.com/album/earcandy">Earcandy</a>.</p>]]></description>
          </item>
        </channel>
      </rss>`;
    const bc = parseRssFeed('bandcamp_daily', bandcampRss, 'https://daily.bandcamp.com/feed');
    expect(bc.albums).toHaveLength(1);
    expect(bc.albums[0]).toMatchObject({
      artist: 'Miso Extra',
      title: 'Earcandy',
      releaseDate: '2025-02-14',
      genres: ['Electronic'],
      capturedLinks: { bandcamp: 'https://misoextra.bandcamp.com/album/earcandy' }
    });
    expect(bc.albums[0]!.sources[0]).toMatchObject({
      source: 'bandcamp_daily',
      score: null,
      editorialPick: true,
      collectionMethod: 'rss-feed'
    });
    expect(bc.albums[0]!.sources[0]!.editorialSummary).toContain('hyper-pop');
    expect(bc.albums[0]!.sources[0]!.reviewSnippets?.[0]?.publication).toBe('Bandcamp Daily');

    const stereogumRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><item>
        <title>Album Of The Week: Horsegirl ‘Phonetics On and On’</title>
        <link>https://stereogum.com/2025/02/horsegirl-phonetics-on-and-on</link>
        <pubDate>Tue, 11 Feb 2025 09:00:00 GMT</pubDate>
        <description><![CDATA[Crisp post-punk minimalism pared back to essential guitar chimes.]]></description>
      </item></channel></rss>`;
    const sg = parseRssFeed('stereogum', stereogumRss, 'https://stereogum.com/category/reviews/album-of-the-week/feed');
    expect(sg.albums[0]).toMatchObject({ artist: 'Horsegirl', title: 'Phonetics On and On' });
    expect(sg.albums[0]!.sources[0]!.score).toBeNull();
    expect(sg.albums[0]!.sources[0]!.editorialPick).toBe(true);

    // Real WordPress Stereogum RSS item where title drops punctuation and <em>...</em> lives in encoded anchor text
    const stereogumRealRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><item>
        <title>Album Of The Week: DIIV ZIRP!</title>
        <link>https://stereogum.com/2026/11/album-of-the-week-diiv-zirp/</link>
        <pubDate>Tue, 10 Nov 2026 16:00:00 GMT</pubDate>
        <category><![CDATA[Album Of The Week]]></category>
        <category><![CDATA[DIIV]]></category>
        <description><![CDATA[<p>The post <a href="https://stereogum.com/2026/11/album-of-the-week-diiv-zirp/">Album Of The Week: DIIV &lt;em&gt;ZIRP!&lt;/em&gt;</a> appeared first on Stereogum.</p>]]></description>
      </item></channel></rss>`;
    const sgReal = parseRssFeed('stereogum', stereogumRealRss, 'https://stereogum.com/category/reviews/album-of-the-week/feed');
    expect(sgReal.albums[0]).toMatchObject({ artist: 'DIIV', title: 'ZIRP!' });

    const quietusRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><item>
        <title>Reviews: Richard Dawson — End of the Middle</title>
        <link>https://thequietus.com/quietus-reviews/richard-dawson-end-of-the-middle/</link>
        <pubDate>Mon, 10 Feb 2025 08:00:00 GMT</pubDate>
        <description><![CDATA[Sparse domestic folk narratives recorded with startling intimacy.]]></description>
      </item></channel></rss>`;
    const tq = parseRssFeed('the_quietus', quietusRss, 'https://thequietus.com/feed');
    expect(tq.albums[0]).toMatchObject({ artist: 'Richard Dawson', title: 'End of the Middle' });
    expect(tq.albums[0]!.sources[0]!.score).toBeNull();

    const genericAtom = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Indie Blog</title>
        <entry>
          <title>Sprints - Letter To Self</title>
          <link rel="alternate" href="https://indieblog.example/sprints-letter-to-self" />
          <published>2025-01-20T12:00:00Z</published>
          <summary>Relentless Dublin post-punk energy.</summary>
        </entry>
      </feed>`;
    const ga = parseRssFeed('custom:indieblog.example', genericAtom, 'https://indieblog.example/atom.xml');
    expect(ga.albums[0]).toMatchObject({ artist: 'Sprints', title: 'Letter To Self', releaseDate: '2025-01-20' });
    expect(ga.albums[0]!.sources[0]).toMatchObject({ score: null, editorialPick: true, collectionMethod: 'rss-feed' });
  });

  it('parses Sputnikmusic, AnyDecentMusic?, Douban Music & AOTY critic-score charts', () => {
    const sputnikHtml = `
      <table class="best">
        <tr class="alt1">
          <td><b>Deafheaven</b></td>
          <td><a href="/review/91234/Deafheaven-Lonely-People-With-Power/">Lonely People With Power</a></td>
          <td><span class="score">4.3</span><span class="votes">620 ratings</span></td>
        </tr>
      </table>`;
    const sp = parseCapturedPage('sputnikmusic', sputnikHtml, 'https://www.sputnikmusic.com/best/albums/2025/');
    expect(sp.albums[0]).toMatchObject({
      artist: 'Deafheaven',
      title: 'Lonely People With Power',
      sources: [expect.objectContaining({ source: 'sputnikmusic', score: 4.3, scale: 5, votes: 620 })]
    });

    const sputnikDetailHtml = `
      <html><head><title>Deafheaven - Lonely People With Power | Sputnikmusic</title></head>
      <body>
        <span class="rating">4.4</span>
        <div class="reviewbody"><p>An explosive return to blackgaze ferocity anchored by razor-sharp drumming and soaring tremolo climaxes.</p></div>
      </body></html>`;
    const spDet = parseCapturedPage(
      'sputnikmusic',
      sputnikDetailHtml,
      'https://www.sputnikmusic.com/review/91234/Deafheaven-Lonely-People-With-Power/'
    );
    expect(spDet.albums[0]!.sources[0]).toMatchObject({ source: 'sputnikmusic', score: 4.4, detailCaptured: true });
    expect(spDet.albums[0]!.sources[0]!.reviewSnippets?.length).toBe(1);

    const admHtml = `
      <ol class="album_list">
        <li>
          <h2>Japanese Breakfast</h2>
          <h3>For Melancholy Brunettes (&amp; sad women)</h3>
          <a href="/album/55432-japanese-breakfast-for-melancholy-brunettes.aspx">View</a>
          <p class="score">8.2</p>
          <span>18 reviews</span>
        </li>
      </ol>`;
    const adm = parseCapturedPage('anydecentmusic', admHtml, 'https://anydecentmusic.com/home.aspx');
    expect(adm.albums[0]).toMatchObject({
      artist: 'Japanese Breakfast',
      title: 'For Melancholy Brunettes (& sad women)',
      sources: [expect.objectContaining({ source: 'anydecentmusic', score: 8.2, scale: 10, criticVotes: 18 })]
    });

    const doubanHtml = `
      <table>
        <tr class="item">
          <td>
            <div class="pl2">
              <a href="https://music.douban.com/subject/37100123/">
                世界倒转时<span>(CD)</span>
              </a>
            </div>
            <p class="pl">声音玩具 / 2025-03-10 / 专辑 / 摇滚</p>
            <div class="star"><span class="rating_nums">8.6</span><span class="pl">(1820人评价)</span></div>
          </td>
        </tr>
      </table>`;
    const dbRes = parseCapturedPage('douban', doubanHtml, 'https://music.douban.com/chart');
    expect(dbRes.albums[0]).toMatchObject({
      artist: '声音玩具',
      title: '世界倒转时',
      releaseDate: '2025-03-10',
      genres: ['摇滚'],
      sources: [expect.objectContaining({ source: 'douban', score: 8.6, scale: 10, votes: 1820 })]
    });

    const aotyCriticHtml = `
      <div class="albumListRow">
        <div class="albumListTitle"><a href="/album/900111-perfume-genius-glory.php">Perfume Genius - Glory</a></div>
        <div class="albumListDate">March 28, 2025</div>
        <div class="albumListScoreContainer">
          <div class="scoreHeader">CRITIC SCORE</div>
          <div class="scoreValue">85</div>
          <div class="scoreText">24 reviews</div>
        </div>
      </div>`;
    const aotyCritic = parseChart('aoty', aotyCriticHtml, 'https://www.albumoftheyear.org/ratings/6-highest-rated/2025/1');
    expect(aotyCritic.albums[0]!.sources[0]).toMatchObject({
      source: 'aoty',
      score: 85,
      criticScore: 85,
      votes: 24
    });
  });

  it('parses custom pages via CSS selectors and Schema.org JSON-LD', async () => {
    const ldHtml = `
      <html><head>
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "Review",
            "itemReviewed": {
              "@type": "MusicAlbum",
              "name": "Choke Enough",
              "byArtist": { "@type": "MusicGroup", "name": "Oklou" },
              "datePublished": "2025-02-07",
              "genre": ["Ambient Pop", "Art Pop"]
            },
            "reviewBody": "Weightless vocal melodies layered over intimate bedroom electronics.",
            "url": "/reviews/oklou-choke-enough"
          }
        </script>
      </head><body></body></html>`;
    const ldCapture = await parseCustomCapturedPage(ldHtml, 'https://musicmag.example/reviews/oklou-choke-enough');
    expect(ldCapture.source).toBe('custom:musicmag.example');
    expect(ldCapture.albums[0]).toMatchObject({
      artist: 'Oklou',
      title: 'Choke Enough',
      releaseDate: '2025-02-07',
      genres: ['Ambient Pop', 'Art Pop']
    });
    expect(ldCapture.albums[0]!.sources[0]!.score).toBeNull();
    expect(ldCapture.albums[0]!.sources[0]!.editorialPick).toBe(true);

    const cssHtml = `
      <div class="cards">
        <article class="rec">
          <a href="/albums/1" class="rec-link"><span class="art">FKA twigs</span> - <span class="ttl">EUSEXUA</span></a>
          <div class="sc">9.1 / 10</div>
          <p class="blurb">Taut club euphoria driven by kinetic percussion.</p>
        </article>
      </div>`;
    const cssCapture = await parseCustomCapturedPage(cssHtml, 'https://customzine.example/picks', {
      parserMode: 'selector',
      selectorConfig: {
        itemSelector: 'article.rec',
        titleSelector: '.ttl',
        artistSelector: '.art',
        scoreSelector: '.sc',
        linkSelector: 'a.rec-link',
        summarySelector: '.blurb'
      }
    });
    expect(cssCapture.albums[0]).toMatchObject({
      artist: 'FKA twigs',
      title: 'EUSEXUA',
      sources: [expect.objectContaining({ source: 'custom:customzine.example', score: 9.1, scale: 10 })]
    });
  });

  it('requires explicit countTowardSelection for editorial sources in decide()', () => {
    const today = '2025-04-01';
    const album = {
      id: 'alb-ed-1',
      artist: 'Nala Sinephro',
      title: 'Endlessness',
      releaseDate: '2025-03-01',
      format: 'LP' as const,
      genres: ['Jazz'],
      excluded: false,
      sources: [
        {
          source: 'aoty',
          score: 83,
          scale: 100,
          votes: 120,
          url: 'https://www.albumoftheyear.org/album/123.php',
          observedAt: '2025-03-20T00:00:00Z',
          status: 'ok' as const
        },
        {
          source: 'bandcamp_daily',
          score: null,
          scale: 10,
          votes: null,
          editorialPick: true,
          url: 'https://daily.bandcamp.com/album-of-the-day/nala',
          observedAt: '2025-03-21T00:00:00Z',
          status: 'ok' as const,
          collectionMethod: 'rss-feed' as const
        }
      ]
    };

    const settingsNoCount = {
      ...defaultSettings,
      minSources: 2,
      allowSingleSourceAcclaim: false,
      extraSources: {
        bandcamp_daily: { enabled: true, countTowardSelection: false }
      }
    };
    expect(decide(album, settingsNoCount, today).status).toBe('pending');

    const settingsWithCount = {
      ...settingsNoCount,
      extraSources: {
        bandcamp_daily: { enabled: true, countTowardSelection: true }
      }
    };
    const res = decide(album, settingsWithCount, today);
    expect(res.status).toBe('selected');
    expect(res.qualifyingSources).toContain('bandcamp_daily');
  });

  it('supports >6 patrol targets, unauthenticated /api/health, offline RSS patrol & >3 unique source reports', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-patrol-'));
    const bandcampRss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><item>
        <title>Album of the Day: Maruja, “Pain to Power”</title>
        <link>https://daily.bandcamp.com/album-of-the-day/maruja-pain-to-power</link>
        <pubDate>Wed, 19 Mar 2025 10:00:00 GMT</pubDate>
        <description><![CDATA[Furious sax-driven post-rock crescendo.]]></description>
      </item></channel></rss>`;
    const patrolFetch = vi.fn(async () => new Response(bandcampRss, { status: 200, headers: { 'content-type': 'application/xml' } }));

    const app = await createApp({
      dataDir: dir,
      scheduler: false,
      patrolFetch: patrolFetch as unknown as typeof fetch,
      skipPatrolDns: true
    });

    try {
      const healthRes = await app.inject({ method: 'GET', url: '/api/health' });
      expect(healthRes.statusCode).toBe(200);
      expect(healthRes.json()).toMatchObject({ status: 'ok', db: true });

      const setupRes = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'patrol-test-password-1234' } });
      const cookie = setupRes.headers['set-cookie'] as string;

      // Nine server defaults plus one RSS and one extension target.
      const rssRes = await app.inject({
        method: 'POST',
        url: '/api/patrol/targets',
        headers: { cookie },
        payload: {
          label: 'Bandcamp Daily RSS',
          url: 'https://daily.bandcamp.com/feed',
          transport: 'rss',
          cadence: 'daily',
          parserMode: 'rss'
        }
      });
      expect(rssRes.statusCode).toBe(200);

      const spRes = await app.inject({
        method: 'POST',
        url: '/api/patrol/targets',
        headers: { cookie },
        payload: {
          label: 'Sputnikmusic Best',
          url: 'https://www.sputnikmusic.com/best/albums/{year}/',
          transport: 'extension',
          cadence: 'daily',
          parserMode: 'builtin'
        }
      });
      expect(spRes.statusCode).toBe(200);
      expect(spRes.json().targets).toHaveLength(14);
      expect(spRes.json().extension.refresh.targets).toEqual(['https://www.sputnikmusic.com/best/albums/{year}/']);

      const runRes = await app.inject({ method: 'POST', url: '/api/patrol/rss/run', headers: { cookie }, payload: {} });
      expect(runRes.statusCode).toBe(200);
      expect(runRes.json()).toMatchObject({ targetsChecked: 1, targetsSucceeded: 1, added: 1 });

      // Browser and server reports for the same source are retained independently.
      const store = new Store(dir);
      try {
        const ext = new ExtensionService(store);
        const browserSeenAt = '2026-01-15T12:00:00.000Z';
        for (const s of ['rym', 'aoty', 'pitchfork', 'sputnikmusic', 'douban', 'bandcamp_daily']) {
          ext.report({ source: s, state: 'ok', message: 'ok', url: `https://example.com/${s}`, at: browserSeenAt });
        }
        expect(ext.state().reports).toHaveLength(7);
        ext.report({
          source: 'bandcamp_daily', channel: 'server', state: 'ok', message: 'ok',
          url: 'https://daily.bandcamp.com/feed', at: '2026-01-15T13:00:00.000Z'
        });
        expect(ext.state().lastSeen).toBe(browserSeenAt);
      } finally {
        store.close();
      }
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes names/titles/genres, filters non-album junk, and parses live-shape HTML for Bandcamp, Stereogum, Quietus, Sputnik & Douban', () => {
    expect(cleanArtistName('by “Danz CM”:')).toBe('Danz CM');
    expect(cleanAlbumTitle('Album of the Day: “MO LÉAN” (Review)')).toBe('MO LÉAN');
    expect(canonicalMatchTitle('Choke Enough (Deluxe Edition)')).toBe('chokeenough');
    expect(formatSourceScore(9, 10)).toBe('9.0');
    expect(formatSourceScore(8.4, 10)).toBe('8.4');
    expect(formatSourceScore(3.72, 5)).toBe('3.7');
    expect(formatSourceScore(4, 5)).toBe('4.0');
    expect(formatSourceScore(81, 100)).toBe('81');
    expect(
      cleanEditorialSummary(
        'Lottie Brazier On Course But No-One There To Salute You Partly recorded at the studios of 4AD.',
        'Lottie Brazier',
        'On Course But No-One There To Salute You'
      )
    ).toBe('Partly recorded at the studios of 4AD.');
    expect(cleanEditorialSummary('Partly recorded at the studios of 4AD.', 'Lottie Brazier', 'On Course')).toBe(
      'Partly recorded at the studios of 4AD.'
    );
    expect(normalizeGenres(['Album Of The Week', 'Danz CM', 'Synth-Pop', 'synth-pop', '2026', 'Art Pop'], 'Danz CM', 'The Interdimensional Music')).toEqual([
      'Synth-Pop',
      'Art Pop'
    ]);
    expect(isLikelyNonAlbumArticle('JR Moores', 'Feedbacker: Rock Music for November')).toBe(true);
    expect(isLikelyNonAlbumArticle('Various', 'Underground Medicine #8')).toBe(true);
    expect(isLikelyNonAlbumArticle('The The', 'The The Unveil Live Album')).toBe(true);
    expect(isLikelyNonAlbumArticle('', 'Favourite Albums of 2026', 'https://thequietus.com/articles/favourite-albums-2026/')).toBe(true);
    expect(isLikelyNonAlbumArticle('', 'RÓIS, “MO LÉAN”', 'https://daily.bandcamp.com/album-of-the-day/rois-mo-lean-review')).toBe(false);

    // Bandcamp Daily AOTD real card + apostrophe inside double quotes + detail page
    const bcHtml = `
      <div class="list-article">
        <a class="thumb aotd-image" href="/album-of-the-day/rois-mo-lean-review"><img src="https://f4.bcbits.com/img/001.jpg"></a>
        <div class="article-info-text">ALBUM OF THE DAY · November 20, 2026</div>
        <a class="title" href="/album-of-the-day/rois-mo-lean-review">RÓIS, “MO LÉAN”</a>
        <p>Sean-nós lamentation collides with sub-bass dread and experimental electronics across an astonishing debut.</p>
      </div>
      <div class="list-article">
        <a class="title" href="/album-of-the-day/don-t-look-back-review">FACS, “Don’t Look Back”</a>
        <div class="article-info-text">ALBUM OF THE DAY · November 19, 2026</div>
      </div>`;
    const bcChart = parseCapturedPage('bandcamp_daily', bcHtml, 'https://daily.bandcamp.com/album-of-the-day');
    expect(bcChart.albums).toHaveLength(2);
    expect(bcChart.albums[0]).toMatchObject({
      artist: 'RÓIS',
      title: 'MO LÉAN',
      releaseDate: '2026-11-20',
      coverUrl: 'https://f4.bcbits.com/img/001.jpg',
      sources: [expect.objectContaining({ source: 'bandcamp_daily', score: null, editorialPick: true })]
    });
    expect(bcChart.albums[1]).toMatchObject({ artist: 'FACS', title: 'Don’t Look Back' });

    const bcDetailHtml = `
      <html><head><meta property="og:image" content="https://f4.bcbits.com/img/full.jpg"></head>
      <body>
        <h1>RÓIS, “MO LÉAN”</h1>
        <article><p>Recorded in Belfast with cavernous acoustic strings and jagged electronic percussion throughout its runtime.</p></article>
        <a href="https://rois.bandcamp.com/album/mo-lean">Buy Album</a>
      </body></html>`;
    const bcDetail = parseCapturedPage('bandcamp_daily', bcDetailHtml, 'https://daily.bandcamp.com/album-of-the-day/rois-mo-lean-review');
    expect(bcDetail.albums[0]).toMatchObject({
      capturedLinks: { bandcamp: 'https://rois.bandcamp.com/album/mo-lean' },
      sources: [expect.objectContaining({ detailCaptured: true })]
    });

    // Stereogum PostCard real HTML
    const sgHtml = `
      <div class="PostCard_stackedWrapper__abc">
        <img src="https://static.stereogum.com/uploads/2026/11/danz.jpg" />
        <div class="PostCard_dateWrapper__xyz"><span>November 17, 2026</span></div>
        <h3 class="PostCard_title__123"><a href="/2026/11/album-of-the-week-danz-cm/">Album Of The Week: Danz CM <em>The Interdimensional Music</em></a></h3>
        <div class="tags"><a>Album Of The Week</a><a>Danz CM</a><a>Synth-Pop</a></div>
      </div>`;
    const sg = parseCapturedPage('stereogum', sgHtml, 'https://stereogum.com/category/reviews/album-of-the-week/');
    expect(sg.albums[0]).toMatchObject({
      artist: 'Danz CM',
      title: 'The Interdimensional Music',
      releaseDate: '2026-11-17',
      genres: ['Synth-Pop'],
      sources: [expect.objectContaining({ source: 'stereogum', score: null, editorialPick: true })]
    });

    // The Quietus real headline (tagline stripped) & non-album columns filtered
    const tqHtml = `
      <article class="post-card">
        <h2><a href="https://thequietus.com/quietus-reviews/album-of-the-week/richard-skelton-noon-review/">Worlds Apart: Noon by Richard Skelton &amp; Lawrence English</a></h2>
        <time datetime="2026-11-14">November 14, 2026</time>
      </article>
      <article class="post-card">
        <h2><a href="https://thequietus.com/quietus-reviews/underground-medicine-8/">Underground Medicine #8</a></h2>
      </article>
      <article class="post-card">
        <h2><a href="https://thequietus.com/quietus-reviews/favourite-albums-2026/">Favourite Albums of 2026</a></h2>
      </article>`;
    const tq = parseCapturedPage('the_quietus', tqHtml, 'https://thequietus.com/columns/quietus-reviews/album-of-the-week/');
    expect(tq.albums).toHaveLength(1);
    expect(tq.albums[0]).toMatchObject({
      artist: 'Richard Skelton & Lawrence English',
      title: 'Noon',
      releaseDate: '2026-11-14',
      sources: [expect.objectContaining({ source: 'the_quietus', editorialPick: true })]
    });

    // Sputnikmusic real 2026 .ch-item card with relative cover URL
    const spNewHtml = `
      <div class="ch-item">
        <a href="/album/544356/Neurosis-An-Undying-Love-for-a-Burning-World/">
          <div class="ch-cover"><img src="/images/albums/544356.jpg-thumbl" /></div>
          <div class="ch-name"><b>Neurosis</b><span>An Undying Love for a Burning World</span></div>
          <div class="ch-votes"><b>4.23</b>468 votes</div>
        </a>
      </div>`;
    const spNew = parseCapturedPage('sputnikmusic', spNewHtml, 'https://www.sputnikmusic.com/best/albums/2026/');
    expect(spNew.albums[0]).toMatchObject({
      artist: 'Neurosis',
      title: 'An Undying Love for a Burning World',
      coverUrl: 'https://www.sputnikmusic.com/images/albums/544356.jpg-thumbl',
      sources: [expect.objectContaining({ source: 'sputnikmusic', score: 4.23, scale: 5, votes: 468 })]
    });

    // Douban /chart scoreless rank row retained for detail backfill
    const dbChartHtml = `
      <ul class="chart-list">
        <li><span class="rank">1</span><p class="entry"><a href="https://music.douban.com/subject/39013477/">SUPERSTAR (EP)</a> / A2O SOUL</p></li>
      </ul>`;
    const dbRank = parseCapturedPage('douban', dbChartHtml, 'https://music.douban.com/chart');
    expect(dbRank.albums[0]).toMatchObject({
      artist: 'A2O SOUL',
      title: 'SUPERSTAR (EP)',
      format: 'EP',
      sources: [
        expect.objectContaining({
          source: 'douban',
          url: 'https://music.douban.com/subject/39013477/',
          score: null,
          editorialPick: true
        })
      ]
    });
  });
});
const pitchforkIndexUrl = 'https://pitchfork.com/reviews/albums/';
const pitchforkBnmUrl = 'https://pitchfork.com/reviews/best/albums/';

function pitchforkState(transformed: object): string {
  return `<script>window.__PRELOADED_STATE__ = ${JSON.stringify({ transformed })};</script>`;
}

function pitchforkIndex(...items: { slug: string; reissue?: boolean }[]): string {
  return pitchforkState({
    bundle: { containers: [{ items: items.map(({ slug, reissue }) => ({
      url: `/reviews/albums/${slug}/`,
      artist: 'Test Quartet',
      dangerousHed: slug,
      dangerousDek: 'A detailed summary from the album review listing.',
      ratingValue: { score: 8.6, isBestNewReissue: reissue }
    })) }] }
  });
}

function pitchforkDetail(slug: string, score: number): string {
  return pitchforkState({
    review: { headerProps: { artist: 'Test Quartet', title: slug, musicRating: { rating: score } } }
  }) + '<article><p>The quartet develops each motif through patient shifts in rhythm and texture.</p></article>';
}

const doubanChartUrl = 'https://music.douban.com/chart';
const doubanChart = '<ul class="chart-list"><li><p class="entry"><a href="/subject/39013477/">Superstar (EP)</a> / A2O SOUL</p></li></ul>';

async function withPatrol(
  fetchImpl: typeof fetch,
  run: (patrol: PatrolService, store: Store, extension: ExtensionService) => Promise<void>
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'lb-server-patrol-'));
  const store = new Store(dir);
  const extension = new ExtensionService(store);
  const patrol = new PatrolService(store, extension, { fetchImpl, skipDns: true });
  try {
    await run(patrol, store, extension);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

it('marks Pitchfork Best New Albums entries as BNM except reissues', () => {
  const html = pitchforkIndex({ slug: 'New Album' }, { slug: 'Archival Album', reissue: true });
  const bnm = parseCapturedPage('pitchfork', html, pitchforkBnmUrl);
  expect(bnm.albums.map((album) => album.sources[0]?.bestNewMusic)).toEqual([true, false]);
  expect(bnm.albums[1]?.format).toBe('Reissue');
  expect(parseCapturedPage('pitchfork', html, pitchforkIndexUrl).albums[0]?.sources[0]?.bestNewMusic).toBe(false);
});

it('migrates built-ins idempotently and keeps disabled extension, server and RSS targets through extension sync', async () => {
  await withPatrol(vi.fn<typeof fetch>(), async (patrol, store, extension) => {
    const legacy: PatrolTarget[] = [
      { id: 'legacy-rym', label: 'RYM', url: 'https://rateyourmusic.com/charts/top/album/{year}/1/', sourceId: 'rym',
        transport: 'extension', enabled: true, parserMode: 'builtin', cadence: 'weekly' },
      { id: 'legacy-p4k', label: 'Pitchfork', url: pitchforkIndexUrl, sourceId: 'pitchfork',
        transport: 'extension', enabled: true, parserMode: 'builtin', cadence: 'weekly' },
      { id: 'my-rss', label: 'RSS', url: 'https://music.example/feed', sourceId: 'custom:music.example',
        transport: 'rss', enabled: true, parserMode: 'rss', cadence: 'daily' }
    ];
    store.setValue('patrol-targets', JSON.stringify(legacy));
    patrol.migrateToServerFirstTargets();
    const migrated = patrol.listTargets();
    expect(migrated.filter(({ transport }) => transport === 'server')).toHaveLength(12);
    expect(migrated).toEqual(expect.arrayContaining([
      { ...legacy[0], enabled: false }, { ...legacy[1], transport: 'server' }, legacy[2]
    ]));
    expect(extension.refresh()).toMatchObject({ enabled: false, detailBackfill: false, targets: [] });
    patrol.migrateToServerFirstTargets();
    expect(patrol.listTargets()).toEqual(migrated);

    const newUrl = 'https://www.albumoftheyear.org/ratings/user-highest-rated/lp/2026/';
    const synced = patrol.syncFromExtensionTargets([newUrl]);
    expect(synced).toEqual(expect.arrayContaining(migrated));
    const newTarget = synced.find(({ url }) => url === newUrl)!;
    expect(patrol.deleteTarget(newTarget.id)).toEqual(expect.arrayContaining(migrated));
    expect(extension.refresh().targets).toEqual([]);
  });
});

it('retains an old custom extension target in a disabled state during migration', async () => {
  await withPatrol(vi.fn<typeof fetch>(), async (patrol, store, extension) => {
    const custom: PatrolTarget = {
      id: 'legacy-custom', label: 'Custom', url: 'https://music.example/charts', sourceId: 'custom:music.example',
      transport: 'extension', enabled: true, parserMode: 'selector', cadence: 'weekly'
    };
    store.setValue('patrol-targets', JSON.stringify([custom]));
    patrol.migrateToServerFirstTargets();
    expect(patrol.listTargets().find(({ id }) => id === custom.id)).toEqual({ ...custom, enabled: false });
    expect(extension.refresh().targets).toEqual([]);
  });
});

it('continues to the next server target after 403, 429 and timeout', async () => {
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(new Response(null, { status: 500 })) // Bandcamp Daily
    .mockRejectedValueOnce(new DOMException('Timed out', 'TimeoutError'))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response(doubanChart))
    .mockResolvedValueOnce(Response.json({ data: { items: [] } }))
    .mockResolvedValueOnce(new Response('<feed/>'))
    .mockResolvedValueOnce(new Response('<rss><channel/></rss>')) // Angry Metal Guy
    .mockResolvedValueOnce(new Response('<rss><channel/></rss>')) // RapReviews
    .mockResolvedValueOnce(new Response('<rss><channel/></rss>')); // Post-Trash
  await withPatrol(fetchImpl, async (patrol, store) => {
    patrol.migrateToServerFirstTargets();
    const summary = await patrol.runServerPatrol({ includeRss: false, detailBackfillLimit: 0 });
    const requested = fetchImpl.mock.calls.map(([url]) => new URL(String(url)));
    expect(requested.map(({ hostname, pathname }) => hostname + pathname)).toEqual(
      patrol.listTargets().filter(({ sourceId }) => sourceId !== 'listenbrainz').map(({ url }) => {
        const { hostname, pathname } = new URL(url);
        return hostname + pathname;
      })
    );
    expect(summary).toMatchObject({ targetsChecked: 12, targetsSucceeded: 7, added: 1 });
    expect(summary.results.map(({ state }) => state)).toEqual(['challenge', 'challenge', 'error', 'error', 'error', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'ok']);
    expect(store.albums()[0]?.sources[0]).toMatchObject({ source: 'douban', collectionMethod: 'server-fetch' });
  });
});

it('hands a review page that refuses the server to the daily browser run until the server recovers', async () => {
  const bandcampUrl = 'https://daily.bandcamp.com/album-of-the-day';
  const day = (date: number, hour = 12) => new Date(Date.UTC(2027, 0, date, hour));
  const fetchImpl = vi.fn<typeof fetch>(async (url) => new Response(
    String(url) === bandcampUrl ? '<title>Client Challenge</title><p>Loading</p>' : doubanChart
  ));
  vi.useFakeTimers({ now: day(2), toFake: ['Date'] });
  try {
    await withPatrol(fetchImpl, async (patrol, _store, extension) => {
      patrol.migrateToServerFirstTargets();
      const run = (targetId: string, now: Date) => patrol.runServerPatrol({ targetId, now, detailBackfillLimit: 0 });
      expect(patrol.getBrowserRelayUrls()).toEqual([]);
      expect((await run('preset-bandcamp-daily', day(2))).results[0]).toMatchObject({ state: 'challenge' });
      expect((await run('preset-douban', day(2))).results[0]).toMatchObject({ state: 'ok' });
      const relayTargets = patrol.getBrowserRelayUrls();
      expect(relayTargets).toEqual([bandcampUrl]);
      expect(extension.config([], { relayTargets }).refresh.targets).toEqual([bandcampUrl]);

      patrol.recordCaptureResult(bandcampUrl, 'ok', 'captured');
      expect(patrol.getBrowserRelayUrls()).toEqual([]);
      expect(patrol.getHealthSummary().failedToday).toEqual([]);
      // The daily run may start before the first server attempt of the next day.
      vi.setSystemTime(day(3, 2));
      expect(patrol.getBrowserRelayUrls()).toEqual([bandcampUrl]);

      fetchImpl.mockResolvedValueOnce(new Response(`<article class="list-article">
        <a class="title" href="/album-of-the-day/night-atlas-glass-lake">Night Atlas, &ldquo;Glass Lake&rdquo;</a></article>`));
      expect((await run('preset-bandcamp-daily', day(3, 3))).results[0]).toMatchObject({ state: 'ok', albums: 1 });
      vi.setSystemTime(day(4));
      expect(patrol.getBrowserRelayUrls()).toEqual([]);
    });
  } finally {
    vi.useRealTimers();
  }
});

it('records a capture on its target when Cloudflare leaves its parameters in the address', async () => {
  await withPatrol(vi.fn<typeof fetch>(), async (patrol) => {
    const url = 'https://www.albumoftheyear.org/ratings/user-highest-rated/lp/2026/?p=2';
    patrol.syncFromExtensionTargets([url]);
    const state = () => patrol.listTargets().find((target) => target.url === url)?.lastState;
    patrol.recordCaptureResult(url, 'challenge', 'verification needed');
    expect(state()).toBe('challenge');
    patrol.recordCaptureResult(`${url}&__cf_chl_tk=token-1`, 'ok', 'captured');
    expect(state()).toBe('ok');
  });
});

function rssTarget(id: string, overrides: Partial<PatrolTarget> = {}): PatrolTarget {
  return {
    id, sourceId: id, label: id, url: `https://feeds.example/${id}`, enabled: true,
    transport: 'rss', cadence: 'daily', parserMode: 'rss', ...overrides
  };
}

it('skips local DNS when saving a proxied target and keeps DNS validation for a port-specific bypass', async () => {
  const dnsLookup = vi.mocked(lookup).mockRejectedValue(new Error('Local DNS unavailable'));
  vi.stubEnv('https_proxy', 'http://127.0.0.1:8080');
  vi.stubEnv('no_proxy', 'feeds.example:8443');
  try {
    await withPatrol(vi.fn<typeof fetch>(), async (_, store, extension) => {
      const patrol = new PatrolService(store, extension);
      const target = rssTarget('proxied');
      await expect(patrol.upsertTarget(target)).resolves.toMatchObject({ url: target.url });
      expect(dnsLookup).not.toHaveBeenCalled();
      await expect(patrol.upsertTarget({
        ...target, url: 'https://feeds.example:8443/proxied'
      })).rejects.toThrow('无法解析目标域名: feeds.example');
      expect(dnsLookup).toHaveBeenCalledExactlyOnceWith('feeds.example', { all: true, verbatim: true });
    });
  } finally {
    dnsLookup.mockRestore();
    vi.unstubAllEnvs();
  }
});

it('runs the four local cron slots with onlyDue and leaves manual runs independent', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('<rss><channel/></rss>'));
  await withPatrol(fetchImpl, async (_, store, extension) => {
    const health = vi.fn();
    const patrol = new PatrolService(store, extension, { fetchImpl, skipDns: true, onDailyHealthSummary: health });
    const run = vi.spyOn(patrol, 'runServerPatrol');
    const acquireLock = vi.spyOn(store, 'acquireLock');
    store.setValue('patrol-targets', JSON.stringify([rssTarget('daily')]));
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-26T23:00:00Z'));
      patrol.start();
      const slots = [1.25, 2, 3, 4];
      const expectedRuns = [
        '2026-12-27T00:15:00.000Z',
        '2026-12-27T02:15:00.000Z',
        '2026-12-27T05:15:00.000Z',
        '2026-12-27T09:15:00.000Z'
      ];
      for (const [index, hours] of slots.entries()) {
        expect(patrol.nextRun()).toBe(expectedRuns[index]);
        await vi.advanceTimersByTimeAsync(hours * 3_600_000 - 1);
        expect(run).toHaveBeenCalledTimes(index);
        await vi.advanceTimersByTimeAsync(1);
        expect(run).toHaveBeenCalledTimes(index + 1);
        expect(run).toHaveBeenLastCalledWith({ onlyDue: true, detailBackfillLimit: 2 });
      }
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(acquireLock).toHaveBeenCalledTimes(4);
      for (const [owner] of acquireLock.mock.calls) expect(owner).toMatch(/^patrol:scheduled:/);
      expect(health).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        checkedAt: '2026-12-27T09:15:00.000Z',
        succeededToday: 1
      }));
      expect((await patrol.runServerPatrol({ detailBackfillLimit: 0 })).targetsChecked).toBe(1);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      expect(acquireLock).toHaveBeenCalledTimes(4);
    } finally {
      patrol.stop();
      vi.useRealTimers();
    }
  });
});

it('reconfigures the patrol timezone only while its schedule is started', async () => {
  await withPatrol(vi.fn<typeof fetch>(), async (patrol, store) => {
    const settings = store.settings();
    store.saveSettings({ ...settings, schedule: { ...settings.schedule, timezone: 'Asia/Taipei' } });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-26T23:00:00Z'));
      const initialTimers = vi.getTimerCount();
      patrol.reconfigureSchedule();
      expect(patrol.nextRun()).toBeNull();
      expect(vi.getTimerCount()).toBe(initialTimers);

      patrol.start();
      expect(patrol.nextRun()).toBe('2026-12-27T00:15:00.000Z');
      store.saveSettings({ ...settings, schedule: { ...settings.schedule, timezone: 'UTC' } });
      patrol.reconfigureSchedule();
      expect(patrol.nextRun()).toBe('2026-12-27T08:15:00.000Z');
      expect(vi.getTimerCount()).toBe(initialTimers + 1);

      patrol.stop();
      expect(patrol.nextRun()).toBeNull();
      patrol.reconfigureSchedule();
      expect(patrol.nextRun()).toBeNull();
      expect(vi.getTimerCount()).toBe(initialTimers);
    } finally {
      patrol.stop();
      vi.useRealTimers();
    }
  });
});

it('skips a locked scheduled patrol and releases its own lock after completion', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('<rss><channel/></rss>'));
  await withPatrol(fetchImpl, async (patrol, store) => {
    const run = vi.spyOn(patrol, 'runServerPatrol');
    const release = vi.spyOn(store, 'releaseLock');
    let completePatrol!: () => void;
    const inProgress = new Promise<void>((resolve) => { completePatrol = resolve; });
    const runServerPatrol = patrol.runServerPatrol.bind(patrol);
    run.mockImplementationOnce(async (options) => {
      await inProgress;
      return runServerPatrol(options);
    });
    store.setValue('patrol-targets', JSON.stringify([]));
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-26T23:00:00Z'));
      expect(store.acquireLock('busy')).toBe(true);
      patrol.start();
      await vi.advanceTimersByTimeAsync(1.25 * 3_600_000);
      expect(run).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      expect(store.acquireLock('probe')).toBe(false);
      store.releaseLock('busy');

      await vi.advanceTimersByTimeAsync(2 * 3_600_000);
      expect(run).toHaveBeenCalledOnce();
      expect(store.acquireLock('probe')).toBe(false);
      completePatrol();
      await vi.advanceTimersByTimeAsync(0);
      expect(release).toHaveBeenLastCalledWith(expect.stringMatching(/^patrol:scheduled:/));
      expect(store.acquireLock('probe')).toBe(true);
      store.releaseLock('probe');
    } finally {
      completePatrol();
      await vi.advanceTimersByTimeAsync(0);
      patrol.stop();
      vi.useRealTimers();
    }
  });
});

it('releases the scheduled job lock after a patrol rejection and runs manually under the caller lock', async () => {
  await withPatrol(vi.fn<typeof fetch>(), async (patrol, store) => {
    store.setValue('patrol-targets', '[]');
    const run = vi.spyOn(patrol, 'runServerPatrol').mockRejectedValueOnce(new Error('patrol interrupted'));
    const acquire = vi.spyOn(store, 'acquireLock');
    patrol.start();
    try {
      // Trigger the actual cron callback with an awaited rejection.
      const scheduled = (patrol as unknown as { cron: { trigger(): Promise<void> } }).cron;
      await scheduled.trigger().catch((error: unknown) => {
        expect(error).toEqual(new Error('patrol interrupted'));
      });
      expect(run).toHaveBeenCalledOnce();
      expect(store.acquireLock('http-action:manual')).toBe(true);
      acquire.mockClear();
      await expect(patrol.runServerPatrol({ detailBackfillLimit: 0 })).resolves.toMatchObject({ targetsChecked: 0 });
      expect(acquire).not.toHaveBeenCalled();
      expect(store.acquireLock('probe')).toBe(false);
      store.releaseLock('http-action:manual');
    } finally {
      patrol.stop();
    }
  });
});

it.each(['none', 'removed', 'both'] as const)('merges corroboration records with feedback on %s', async (feedback) => {
  const fetchImpl = vi.fn<typeof fetch>();
  await withPatrol(fetchImpl, async (_, store) => {
    const kept: Album = {
      id: 'kept', title: 'A Record', artist: 'A Band', releaseDate: '2026-12-01',
      format: 'LP', genres: [], sources: [], excluded: false
    };
    store.saveAlbums([kept, { ...kept, id: 'removed', listeningStatus: 'saved' }]);
    let sendResponse!: (response: Response) => void;
    let markFetchStarted!: () => void;
    const response = new Promise<Response>((resolve) => { sendResponse = resolve; });
    const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
    fetchImpl.mockImplementationOnce(() => {
      markFetchStarted();
      return response;
    });
    const task = autoCorroborateAlbums(store, {
      now: new Date('2026-12-27T00:00:00Z'), fetchImpl, maxCatalogLookups: 0,
      maxWikidataUrls: 0, maxMusicBrainzLookups: 1, musicBrainzDelayMs: 0
    });
    try {
      await Promise.race([fetchStarted, task]);
      expect(fetchImpl).toHaveBeenCalledOnce();
      const removedFeedback = { listeningStatus: 'liked', excluded: true, format: 'Reissue' } as const;
      if (feedback !== 'none') {
        expect(store.setUserAlbumState('removed', removedFeedback)).toMatchObject(removedFeedback);
      }
      if (feedback === 'both') {
        expect(store.setUserAlbumState('kept', { listeningStatus: 'saved' })?.listeningStatus).toBe('saved');
      }
    } finally {
      sendResponse(Response.json({ 'release-groups': [] }));
      await task;
    }
    expect((await task).mergedDuplicates).toBe(1);
    const expectedFeedback = feedback === 'none'
      ? { listeningStatus: 'saved', excluded: false, format: 'LP' }
      : {
          listeningStatus: feedback === 'both' ? 'saved' : 'liked',
          excluded: true, format: 'Reissue', decision: { status: 'excluded' }
        };
    expect(store.albums()).toMatchObject([{ id: 'kept', ...expectedFeedback }]);
  });
});

it('treats a replacement URL as due even when its previous URL succeeded today', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('<rss><channel/></rss>'));
  await withPatrol(fetchImpl, async (patrol, store) => {
    const original = rssTarget('edited', {
      lastSuccessAt: '2026-12-27T00:15:00Z', lastState: 'ok'
    });
    store.setValue('patrol-targets', JSON.stringify([original]));
    const replacement = await patrol.upsertTarget({ ...original, url: 'https://feeds.example/replacement' });

    await patrol.runServerPatrol({
      onlyDue: true, now: new Date('2026-12-27T02:15:00Z'), detailBackfillLimit: 0
    });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([replacement.url]);
  });
});

it('keeps the newest successful timestamp when a scheduled run finishes after a manual run', async () => {
  let finishScheduled!: (response: Response) => void;
  const fetchImpl = vi.fn<typeof fetch>()
    .mockReturnValueOnce(new Promise<Response>((resolve) => { finishScheduled = resolve; }))
    .mockResolvedValueOnce(new Response('<rss><channel/></rss>'));
  await withPatrol(fetchImpl, async (patrol, store) => {
    const target = rssTarget('overlap');
    store.setValue('patrol-targets', JSON.stringify([target]));
    const scheduled = patrol.runServerPatrol({
      onlyDue: true, now: new Date('2026-12-27T00:15:00Z'), detailBackfillLimit: 0
    });
    await patrol.runServerPatrol({
      targetId: target.id, now: new Date('2026-12-27T00:16:00Z'), detailBackfillLimit: 0
    });
    finishScheduled(new Response('<rss><channel/></rss>'));
    await scheduled;
    expect(patrol.listTargets().find(({ id }) => id === target.id)?.lastSuccessAt).toBe('2026-12-27T00:16:00.000Z');
  });
});

it('retries only due targets at the next scheduled run and preserves the last successful capture', async () => {
  const unsupported = rssTarget('challenge');
  const retry = rssTarget('retry', { lastCapturedAt: '2026-12-26T00:15:00Z', lastState: 'ok' });
  const success = rssTarget('success');
  const weekly = rssTarget('weekly', { cadence: 'weekly', lastSuccessAt: '2026-12-20T02:15:00Z' });
  const firstRun = new Date('2026-12-27T00:15:00Z');
  const secondRun = new Date('2026-12-27T02:15:00Z');
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 403 }))
    .mockResolvedValueOnce(new Response(null, { status: 500 }))
    .mockResolvedValueOnce(new Response('<rss><channel/></rss>'))
    .mockResolvedValueOnce(new Response('<rss><channel/></rss>'))
    .mockResolvedValueOnce(new Response('<rss><channel/></rss>'));

  await withPatrol(fetchImpl, async (patrol, store) => {
    store.setValue('patrol-targets', JSON.stringify([unsupported, retry, success, weekly]));
    const morning = await patrol.runServerPatrol({ onlyDue: true, now: firstRun, detailBackfillLimit: 0 });
    expect(morning.results.map(({ state }) => state)).toEqual(['challenge', 'error', 'ok']);
    expect(patrol.listTargets().find(({ id }) => id === retry.id)).toMatchObject({
      lastCapturedAt: firstRun.toISOString(), lastSuccessAt: retry.lastCapturedAt, lastState: 'error'
    });
    expect(patrol.listTargets().find(({ id }) => id === unsupported.id)?.lastSuccessAt).toBeUndefined();

    const catchUp = await patrol.runServerPatrol({ onlyDue: true, now: secondRun, detailBackfillLimit: 0 });
    expect(catchUp.results.map(({ targetId, state }) => [targetId, state])).toEqual([
      [retry.id, 'ok'], [weekly.id, 'ok']
    ]);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([unsupported.url, retry.url, success.url, retry.url, weekly.url]);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const manualFailure = new Date('2026-12-27T03:15:00Z');
      vi.setSystemTime(manualFailure);
      patrol.recordCaptureResult(retry.url, 'error', 'manual failure');
      const edited = await patrol.upsertTarget({ ...retry, label: 'Edited' });
      expect(edited).toMatchObject({
        lastState: 'error', lastCapturedAt: manualFailure.toISOString(), lastSuccessAt: secondRun.toISOString()
      });

      vi.setSystemTime(new Date('2026-12-27T05:15:00Z'));
      patrol.recordCaptureResult(retry.url, 'ok', 'manual success');
      expect(patrol.listTargets().find(({ id }) => id === retry.id)).toMatchObject({
        lastSuccessAt: '2026-12-27T05:15:00.000Z', lastCapturedAt: '2026-12-27T05:15:00.000Z'
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

it('summarizes due failures and stale targets using the configured local date', async () => {
  const now = new Date('2026-12-27T01:15:00Z');
  const today = '2026-12-26T17:15:00Z';
  await withPatrol(vi.fn<typeof fetch>(), async (patrol, store) => {
    const targets = [
      rssTarget('daily-failure', { lastCapturedAt: today, lastState: 'error', lastMessage: 'DNS error' }),
      rssTarget('expired-weekly', {
        cadence: 'weekly', lastSuccessAt: '2026-12-20T01:15:00Z', lastCapturedAt: today, lastState: 'challenge'
      }),
      rssTarget('weekly-success', { cadence: 'weekly', lastState: 'ok', lastCapturedAt: today }),
      rssTarget('weekly-fresh', { cadence: 'weekly', lastSuccessAt: '2026-12-25T01:15:00Z' }),
      rssTarget('success-before-failure', { lastSuccessAt: today, lastCapturedAt: now.toISOString(), lastState: 'error' }),
      rssTarget('disabled', { enabled: false }),
      rssTarget('browser', { transport: 'extension' })
    ];
    store.setValue('patrol-targets', JSON.stringify(targets));
    expect(patrol.getHealthSummary(now)).toMatchObject({
      checkedAt: now.toISOString(), date: '2026-12-27', dueServerTotal: 4, succeededToday: 2,
      majorityFailed: true,
      failedToday: [
        { targetId: 'daily-failure', state: 'error', message: 'DNS error' },
        { targetId: 'expired-weekly', state: 'challenge' }
      ],
      staleTargets: [
        { targetId: 'daily-failure', daysSinceSuccess: null },
        { targetId: 'expired-weekly', daysSinceSuccess: 7 }
      ]
    });
    expect(patrol.getHealthSummary(new Date('2026-12-28T01:15:00Z')).majorityFailed).toBe(false);
  });
});

it('prioritizes selected details and skips a failed URL until the next local day', async () => {
  const first = pitchforkIndexUrl + 'first/';
  const selected = pitchforkIndexUrl + 'selected/';
  const fetchImpl = vi.fn<typeof fetch>(async (url) => {
    if (url === pitchforkBnmUrl) return new Response(pitchforkIndex({ slug: 'first' }, { slug: 'selected' }));
    if (url === selected) return new Response(null, { status: 500 });
    if (url === first) return new Response(pitchforkDetail('first', 8.6));
    throw new Error('Unexpected backfill request');
  });
  await withPatrol(fetchImpl, async (patrol, store) => {
    patrol.migrateToServerFirstTargets();
    const options = { targetId: 'preset-pitchfork-bnm', detailBackfillLimit: 1 };
    await patrol.runServerPatrol({ ...options, detailBackfillLimit: 0 });
    store.saveAlbums(store.albums().map((album) => ({
      ...album,
      decision: { status: album.sources.some(({ url }) => url === selected) ? 'selected' : 'pending', qualifyingSources: [], reasons: [] }
    })));
    store.setValue('patrol-targets', JSON.stringify([rssTarget('done', { lastSuccessAt: '2026-12-27T00:00:00Z' })]));
    const scheduled = { onlyDue: true, detailBackfillLimit: 1 };
    expect((await patrol.runServerPatrol({ ...scheduled, now: new Date('2026-12-27T00:15:00Z') })).targetsChecked).toBe(0);
    expect((await patrol.runServerPatrol({ ...scheduled, now: new Date('2026-12-27T02:15:00Z') })).targetsChecked).toBe(0);
    store.setValue('patrol-targets', '[]');
    await patrol.runServerPatrol({ ...scheduled, now: new Date('2026-12-28T00:15:00Z') });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([pitchforkBnmUrl, selected, first, selected]);
  });
});

it('bounds backfill attempts, skips completed details and continues after a failed detail', async () => {
  const completed = pitchforkIndexUrl + 'completed/';
  const failed = pitchforkIndexUrl + 'failed/';
  const succeeds = pitchforkIndexUrl + 'succeeds/';
  const later = pitchforkIndexUrl + 'later/';
  const fetchImpl = vi.fn<typeof fetch>(async (url) => {
    if (url === pitchforkBnmUrl) return new Response(pitchforkIndex(
      { slug: 'completed' }, { slug: 'failed' }, { slug: 'succeeds' }, { slug: 'later' }
    ));
    if (url === failed) return new Response(null, { status: 429 });
    if (url === succeeds) return new Response(pitchforkDetail('succeeds', 8.6));
    throw new Error('Unexpected backfill request');
  });
  await withPatrol(fetchImpl, async (patrol, store) => {
    patrol.migrateToServerFirstTargets();
    store.saveAlbums(parseCapturedPage('pitchfork', pitchforkDetail('completed', 8.6), completed).albums);
    const run = await patrol.runServerPatrol({ targetId: 'preset-pitchfork-bnm', detailBackfillLimit: 2 });
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([pitchforkBnmUrl, failed, succeeds]);
    expect(run).toMatchObject({ targetsSucceeded: 1, results: [{ state: 'ok' }] });
    const evidence = (url: string) => store.albums().flatMap(({ sources }) => sources).find((obs) => obs.url === url);
    expect(evidence(failed)).toMatchObject({ score: 8.6, bestNewMusic: true });
    expect(evidence(succeeds)).toMatchObject({ score: 8.6, bestNewMusic: true, detailCaptured: true });
    expect(evidence(succeeds)?.reviewSnippets).toHaveLength(1);
    expect(evidence(later)?.detailCaptured).toBeFalsy();
  });
});

it('keeps list evidence when a scored Pitchfork detail omits the list summary', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async (url) => new Response(url === pitchforkBnmUrl
    ? pitchforkIndex({ slug: 'missing-fields' })
    : pitchforkDetail('missing-fields', 8.6)));
  await withPatrol(fetchImpl, async (patrol, store) => {
    patrol.migrateToServerFirstTargets();
    await patrol.runServerPatrol({ targetId: 'preset-pitchfork-bnm', detailBackfillLimit: 1 });
    expect(store.albums()[0]?.sources[0]).toMatchObject({
      detailCaptured: true, status: 'ok', score: 8.6, criticScore: 8.6, bestNewMusic: true,
      editorialSummary: 'A detailed summary from the album review listing.'
    });
  });
});

it('accepts passive captures with refresh disabled and exposes server patrol via the API', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-passive-server-sources-'));
  const patrolFetch = vi.fn<typeof fetch>();
  const app = await createApp({ dataDir: dir, scheduler: false, patrolFetch, skipPatrolDns: true });
  try {
    const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'phase1-test-passphrase' } });
    const cookie = setup.headers['set-cookie'] as string;
    const paired = await app.inject({ method: 'POST', url: '/api/extension/token', headers: { cookie } });
    const headers = { authorization: `Bearer ${paired.json().token}` };
    const pages = [
      ['pitchfork', pitchforkBnmUrl, pitchforkIndex({ slug: 'Passive Album' })],
      ['douban', doubanChartUrl, doubanChart],
      ['stereogum', 'https://stereogum.com/category/reviews/album-of-the-week/', `
        <div class="PostCard_stackedWrapper__abc">
          <h3 class="PostCard_title__123"><a href="/2026/11/album-of-the-week-danz-cm/">Album Of The Week: Danz CM <em>The Interdimensional Music</em></a></h3>
        </div>`],
      ['the_quietus', 'https://thequietus.com/columns/quietus-reviews/album-of-the-week/', `
        <article class="post-card"><h2><a href="/quietus-reviews/album-of-the-week/richard-skelton-noon-review/">Worlds Apart: Noon by Richard Skelton &amp; Lawrence English</a></h2></article>`]
    ] as const;
    for (const [source, url, html] of pages) {
      const result = await app.inject({ method: 'POST', url: '/api/ext/capture', headers, payload: { url, html } });
      expect(result.json(), source).toMatchObject({ status: 'captured', receipt: { source, added: 1 } });
    }
    expect(patrolFetch).not.toHaveBeenCalled();

    patrolFetch.mockImplementation(async (url) => {
      if (url === pitchforkBnmUrl) return new Response(pitchforkIndex({ slug: 'Server Album' }));
      if (url === pitchforkIndexUrl + 'server-album/') return new Response(pitchforkDetail('Server Album', 8.6));
      throw new Error('Unexpected server request');
    });
    const run = await app.inject({
      method: 'POST', url: '/api/patrol/run', headers: { cookie }, payload: { targetId: 'preset-pitchfork-bnm' }
    });
    expect(run.statusCode).toBe(200);
    expect(run.json()).toMatchObject({ targetsChecked: 1, targetsSucceeded: 1, added: 1 });
    expect(patrolFetch.mock.calls.map(([url]) => url)).toContain(pitchforkBnmUrl);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps server observations for 90 days', () => {
  const observation = parseCapturedPage('pitchfork', pitchforkIndex({ slug: 'Fresh Album' }), pitchforkBnmUrl)
    .albums[0]!.sources[0]!;
  const serverObservation = { ...observation, collectionMethod: 'server-fetch' as const };
  const expiresAt = Date.parse(observation.observedAt) + 90 * 86_400_000;
  expect(isObservationFresh(serverObservation, expiresAt - 1)).toBe(true);
  expect(isObservationFresh(serverObservation, expiresAt)).toBe(false);
});

it('excludes brand-new never-run targets from staleTargets while flagging targets that failed without ever succeeding', async () => {
  await withPatrol(vi.fn<typeof fetch>(), async (patrol, store) => {
    patrol.migrateToServerFirstTargets();
    const now = new Date('2026-12-27T02:00:00Z');
    const freshSummary = patrol.getHealthSummary(now);
    expect(freshSummary.dueServerTotal).toBeGreaterThan(0);
    expect(freshSummary.staleTargets).toEqual([]);

    const targets = patrol.listTargets();
    const serverTarget = targets.find((t) => t.enabled && (t.transport === 'server' || t.transport === 'rss'))!;
    store.setValue('patrol-targets', JSON.stringify(targets.map((t) =>
      t.id === serverTarget.id
        ? { ...t, lastCapturedAt: now.toISOString(), lastState: 'error', lastMessage: 'HTTP 500' }
        : t
    )));
    const failedSummary = patrol.getHealthSummary(now);
    expect(failedSummary.staleTargets).toEqual([
      expect.objectContaining({ targetId: serverTarget.id, daysSinceSuccess: null, lastMessage: 'HTTP 500' })
    ]);
  });
});
