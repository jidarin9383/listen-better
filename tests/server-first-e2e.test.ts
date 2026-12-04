import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import type { RssPatrolRunResult } from '../server/patrol.js';
import type { RecommendationSet } from '../shared/personal.js';
import { hasAlbumReviewEvidence } from '../shared/review-evidence.js';
import type { Album, ExtensionState, MonthlyAiDraft, PatrolTarget } from '../shared/types.js';

const releaseDate = '2026-11-27';
const pitchforkReviews = 'https://pitchfork.com/reviews/albums/';
const bnmDetail = pitchforkReviews + 'test-quartet-blue-current/';
const latestDetail = pitchforkReviews + 'test-quartet-north-line/';
const quietusDetail = 'https://thequietus.com/quietus-reviews/album-of-the-week/echo-chamber/';
const stereogumDetail = 'https://stereogum.com/2026/11/album-of-the-week-glass-lake/';
const bnmReview = 'The quartet develops each motif through patient shifts in rhythm and texture.';
const fantanoSummary = 'The record layers shifting rhythms over an understated melody.';
const metacriticSummary = 'A focused collection of songs built around intricate vocal arrangements.';

function pitchforkState(transformed: object) {
  return new Response(`<script>window.__PRELOADED_STATE__ = ${JSON.stringify({ transformed })};</script>`);
}

function pitchforkListing(url: string, title: string, score: number) {
  return pitchforkState({ bundle: { containers: [{ items: [
    { url, artist: 'Test Quartet', dangerousHed: title, ratingValue: { score } }
  ] }] } });
}

function pitchforkDetail(title: string, score: number, review?: string) {
  const state = { transformed: { review: { headerProps: {
    artist: 'Test Quartet', title, releaseDate, musicRating: { rating: score }
  } } } };
  return new Response(`<script>window.__PRELOADED_STATE__ = ${JSON.stringify(state)};</script>
    ${review ? `<article><p>${review}</p></article>` : ''}`);
}

function patrolFixture(input: Parameters<typeof fetch>[0]): Response {
  const url = new URL(String(input));
  switch (url.origin + url.pathname) {
    case pitchforkReviews:
      return pitchforkListing(latestDetail, 'North Line', 7.7);
    case 'https://pitchfork.com/reviews/best/albums/':
      return pitchforkListing(bnmDetail, 'Blue Current', 8.6);
    case bnmDetail:
      return pitchforkDetail('Blue Current', 8.6, bnmReview);
    case latestDetail:
      return pitchforkDetail('North Line', 7.7);
    case 'https://stereogum.com/category/reviews/album-of-the-week/':
      return new Response(`<div class="PostCard_stackedWrapper__test">
        <div class="PostCard_dateWrapper__test"><span>November 27, 2026</span></div>
        <h3 class="PostCard_title__test"><a href="${stereogumDetail}">Album Of The Week: Night Atlas <em>Glass Lake</em></a></h3>
      </div>`);
    case 'https://thequietus.com/columns/quietus-reviews/album-of-the-week/':
      return new Response(`<article class="post-card"><h2><a href="${quietusDetail}">Echo Chamber by Signal Choir</a></h2>
        <time datetime="${releaseDate}">November 27, 2026</time></article>`);
    case stereogumDetail:
    case quietusDetail:
      return new Response(null, { status: 404 });
    case 'https://music.douban.com/chart':
      return new Response(null, { status: 403 });
    case 'https://backend.metacritic.com/finder/metacritic/web':
      return Response.json({ data: { items: [{
        type: 'music-album', artists: [{ name: 'Paper Satellites' }], title: 'Open Signal', releaseDate,
        criticScoreSummary: { score: 85, reviewCount: 12 }, description: metacriticSummary
      }] } });
    case 'https://www.youtube.com/feeds/videos.xml':
      return new Response(`<feed xmlns="http://www.w3.org/2005/Atom"
        xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
        <entry><title>Signal Choir - Echo Chamber ALBUM REVIEW</title><yt:videoId>echo_review</yt:videoId>
          <published>${releaseDate}T12:00:00Z</published>
          <media:group><media:description>${fantanoSummary}
8/10</media:description></media:group>
        </entry></feed>`);
    case 'https://api.listenbrainz.org/1/explore/fresh-releases/':
      return Response.json({ payload: { releases: [{
        release_group_primary_type: 'Album', artist_credit_name: 'Radiohead',
        release_name: 'Far Horizon', release_date: releaseDate,
        release_group_mbid: '1f1db316-8361-4a40-9633-550b259642f5'
      }] } });
    default:
      throw new Error(`Unexpected patrol request: ${url.href}`);
  }
}

it('collects, selects, recommends and drafts a monthly playlist without pairing an extension', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'lb-server-first-e2e-'));
  const patrolFetch = vi.fn<typeof fetch>(async (input) => patrolFixture(input));
  vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const runningApp = app = await createApp({ dataDir, scheduler: false, patrolFetch, skipPatrolDns: true });
    const setup = await runningApp.inject({ method: 'POST', url: '/api/setup', payload: { password: randomUUID() } });
    expect(setup.statusCode).toBe(200);
    const headers = { cookie: setup.headers['set-cookie'] as string };
    async function request<T>(url: string, payload?: object): Promise<T> {
      const response = await runningApp.inject(payload ? { method: 'POST', url, payload, headers } : { method: 'GET', url, headers });
      expect(response.statusCode, `${url}: ${response.body}`).toBe(200);
      return response.json<T>();
    }

    const unpaired = { paired: false, refresh: { enabled: false, detailBackfill: false } };
    expect(await request<ExtensionState>('/api/extension')).toMatchObject(unpaired);
    const { targets } = await request<{ targets: PatrolTarget[] }>('/api/patrol/targets');
    expect(targets).toHaveLength(8);
    expect(targets.every(({ enabled, transport }) => enabled && transport === 'server')).toBe(true);
    expect(targets.map(({ sourceId }) => sourceId).sort()).toEqual([
      'douban', 'fantano', 'listenbrainz', 'metacritic', 'pitchfork', 'pitchfork', 'stereogum', 'the_quietus'
    ]);
    expect(await request<Album[]>('/api/albums')).toEqual([]);
    await request('/api/personal/favorites', { artist: 'Radiohead' });

    const run = await request<RssPatrolRunResult>('/api/patrol/run', { includeRss: true });
    expect(run).toMatchObject({ targetsChecked: 8, targetsSucceeded: 7, albumsParsed: 7, added: 6 });
    expect(run.results).toHaveLength(8);
    expect(run.results.find(({ sourceId }) => sourceId === 'douban')).toMatchObject({
      state: 'challenge', albums: 0, message: expect.stringMatching(/403|限流/)
    });
    expect(run.results.filter(({ state, albums }) => state === 'ok' && albums === 1)).toHaveLength(7);
    expect(patrolFetch.mock.calls.some(([url]) => String(url) === bnmDetail)).toBe(true);

    const albums = await request<Album[]>('/api/albums');
    expect(albums.map(({ title }) => title).sort()).toEqual([
      'Blue Current', 'Echo Chamber', 'Far Horizon', 'Glass Lake', 'North Line', 'Open Signal'
    ]);
    const byTitle = new Map(albums.map((album) => [album.title, album]));
    const selections = [
      { title: 'Open Signal', sources: ['metacritic'], reason: '高口碑佳作入选', labels: ['Metacritic 85', '12评'] },
      { title: 'Blue Current', sources: ['pitchfork'], reason: '高口碑佳作入选', labels: ['Pitchfork', 'BNM'] },
      { title: 'Echo Chamber', sources: ['fantano', 'the_quietus'], reason: '跨站高分入选', labels: ['Fantano 8/10', 'The Quietus'] },
      { title: 'Far Horizon', sources: ['listenbrainz'], reason: '常听艺人新专雷达直通', labels: ['艺人雷达 直通'] }
    ];
    for (const { title, sources, reason } of selections) {
      const album = byTitle.get(title)!;
      expect(album.decision, title).toMatchObject({ status: 'selected', reasons: [reason] });
      expect(album.decision?.qualifyingSources.toSorted(), title).toEqual(sources);
      expect(album.sources.map(({ source, collectionMethod }) => [source, collectionMethod]).sort()).toEqual(
        sources.map((source) => [source, 'server-fetch'])
      );
    }
    expect(byTitle.get('Far Horizon')).toMatchObject({ artist: 'Radiohead', format: 'LP' });
    expect(byTitle.get('Glass Lake')?.sources[0]).toMatchObject({ source: 'stereogum', collectionMethod: 'server-fetch' });
    expect(byTitle.get('North Line')?.sources[0]).toMatchObject({ source: 'pitchfork', url: latestDetail });
    expect(byTitle.get('Open Signal')?.sources[0]).toMatchObject({ editorialSummary: metacriticSummary, score: 85, votes: 12 });
    expect(byTitle.get('Blue Current')?.sources[0]).toMatchObject({
      bestNewMusic: true, detailCaptured: true, reviewSnippets: [expect.objectContaining({ text: bnmReview })]
    });
    expect(byTitle.get('Echo Chamber')?.sources.find(({ source }) => source === 'fantano')).toMatchObject({
      editorialSummary: fantanoSummary, score: 8, scale: 10
    });
    for (const title of ['Open Signal', 'Blue Current', 'Echo Chamber']) {
      expect(hasAlbumReviewEvidence(byTitle.get(title)!), title).toBe(true);
    }

    // With background jobs disabled, invoke the same recommendation generation route explicitly.
    const generated = await request<RecommendationSet>('/api/recommendations/generate', {});
    const recommendations = await request<RecommendationSet[]>('/api/recommendations');
    const saved = recommendations.find(({ id }) => id === generated.id);
    expect(saved?.items).toHaveLength(selections.length);
    for (const { title, sources, labels } of selections) {
      const item = saved?.items.find(({ album }) => album.title === title);
      expect(item?.qualifyingSources.toSorted(), title).toEqual(sources);
      for (const label of labels) expect(item?.reasons.join(' '), title).toContain(label);
    }

    const { draft } = await request<{ draft: MonthlyAiDraft }>('/api/playlists/preview-ai', {});
    expect(draft).toMatchObject({ month: '2026-12', engine: 'heuristic' });
    expect(draft.admitted.map(({ albumId }) => albumId).sort()).toEqual(
      selections.map(({ title }) => byTitle.get(title)!.id).sort()
    );
    expect(draft.description.trim()).toContain('Open Signal');
    expect(await request<ExtensionState>('/api/extension')).toMatchObject(unpaired);
  } finally {
    try {
      await app?.close();
    } finally {
      vi.useRealTimers();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
});
