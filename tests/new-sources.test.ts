import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../server/app.js';
import { ExtensionService } from '../server/extension.js';
import { PatrolService } from '../server/patrol.js';
import { recordAlbumFeedback } from '../server/personal/feedback.js';
import { importPersonalData } from '../server/personal/imports.js';
import { fetchAndParseFantano, parseFantanoFeed } from '../server/sources/fantano.js';
import { fetchAndParseListenBrainzRadar, parseListenBrainzFreshReleases } from '../server/sources/listenbrainz.js';
import { fetchAndParseMetacritic, parseMetacriticMusicResponse } from '../server/sources/metacritic.js';
import { CaptureError } from '../server/sources/parsers.js';
import { DEFAULT_SERVER_PATROL_TARGETS, getSourceDefinition, matchBuiltInSourceByUrl } from '../server/sources/registry.js';
import { Store } from '../server/store.js';

const mcUrl = 'https://backend.metacritic.com/finder/metacritic/web';
const ytUrl = 'https://www.youtube.com/feeds/videos.xml';
const lbUrl = 'https://api.listenbrainz.org/1/explore/fresh-releases/';
const now = new Date('2026-01-15T12:00:00Z');
const artistNorms = new Set(['slowdive']);
const mbid = '1f1db316-8361-4a40-9633-550b259642f5';
const options = { skipDns: true };

function mcItem(overrides: Record<string, unknown> = {}) {
  return {
    type: 'music-album', artists: [{ name: 'Slowdive' }], title: 'Night Drive',
    releaseDate: '2026-01-05', criticScoreSummary: { score: 87, reviewCount: 12 },
    ...overrides
  };
}

function mcPayload(...items: unknown[]) {
  return { data: { items } };
}

function video(title: string, description: string, id = 'review_id') {
  return `<entry><title><![CDATA[${title}]]></title><yt:videoId>${id}</yt:videoId>
    <published>2026-01-10T00:00:00Z</published>
    <media:group><media:description><![CDATA[${description}]]></media:description></media:group></entry>`;
}

function feed(...entries: string[]) {
  return `<feed xmlns="http://www.w3.org/2005/Atom" xmlns:yt="http://www.youtube.com/xml/schemas/2015"
    xmlns:media="http://search.yahoo.com/mrss/">${entries.join('')}</feed>`;
}

function release(overrides: Record<string, unknown> = {}) {
  return {
    release_group_primary_type: 'Album', artist_credit_name: 'Slowdive',
    release_name: 'Evening Glow', release_date: '2026-01-06',
    caa_release_mbid: mbid, caa_id: 42, release_group_mbid: mbid,
    ...overrides
  };
}

function lbPayload(...releases: unknown[]) {
  return { payload: { releases } };
}

async function withStore(run: (store: Store) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-source-store-'));
  const store = new Store(dir);
  try {
    await run(store);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedProfile(store: Store) {
  const batch = importPersonalData(store, {
    source: 'netease', fileName: 'favorites.txt', content: 'Slowdive - Alison'
  });
  expect(batch.signalsAdded).toBe(1);
}

describe('Metacritic', () => {
  it.each([
    { payload: null, message: /缺少 data.items 数组/ },
    { payload: { data: {} }, message: /缺少 data.items 数组/ },
    { payload: { data: { items: {} } }, message: /缺少 data.items 数组/ },
    { payload: mcPayload(null, { type: 'movie' }), message: /未识别到 music-album/ }
  ])('raises a CaptureError for an incompatible response ($payload)', ({ payload, message }) => {
    const parse = () => parseMetacriticMusicResponse(payload, mcUrl, { now });
    expect(parse).toThrow(CaptureError);
    expect(parse).toThrow(message);
  });

  it('distinguishes an empty chart from recognized albums rejected by filtering', () => {
    expect(parseMetacriticMusicResponse(mcPayload(), mcUrl, { now })).toMatchObject({ albums: [], warnings: [] });
    expect(parseMetacriticMusicResponse(mcPayload(mcItem({ title: '' })), mcUrl, { now })).toMatchObject({
      albums: [], warnings: [expect.stringContaining('没有条目通过')]
    });
  });

  it('reports an incompatible Metacritic response as a patrol error', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(mcPayload({ type: 'movie' })));
    const dir = mkdtempSync(join(tmpdir(), 'lb-metacritic-structure-'));
    const store = new Store(dir);
    try {
      const patrol = new PatrolService(store, new ExtensionService(store), { fetchImpl, skipDns: true });
      const target = patrol.listTargets().find(({ sourceId }) => sourceId === 'metacritic')!;
      const result = await patrol.runServerPatrol({ targetId: target.id });
      expect(result).toMatchObject({
        targetsChecked: 1, targetsSucceeded: 0, albumsParsed: 0,
        results: [{ state: 'error', sourceId: 'metacritic', message: expect.stringContaining('未识别到 music-album') }]
      });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('maps editorial evidence, recognizes reissues, and keeps the exact age boundary', () => {
    const result = parseMetacriticMusicResponse(mcPayload(
      mcItem({ title: 'Night Drive (2026 Remaster)', releaseDate: '2025-12-16',
        genres: [{ name: 'Rock' }, null, { name: 'Rock' }],
        image: { bucketPath: '/covers/night.jpg' }, description: '<p>Review text</p><script>ignored</script>',
        slug: 'night-drive', artistSlug: 'slowdive' }),
      mcItem({ title: 'Too old', releaseDate: '2025-12-15' }),
      mcItem({ releaseDate: '2025-02-30' }),
      mcItem({ title: 'Anthology Box Set' }),
      mcItem({ title: 'Live at the Forum' }),
      mcItem({ title: 'Film (Original Motion Picture Soundtrack)' }),
      mcItem({ title: 'No score', criticScoreSummary: { reviewCount: 5 } }),
      mcItem({ title: 'Invalid score', criticScoreSummary: { score: 101 } }),
      null
    ), mcUrl, { now, maxAgeDays: 30 });

    expect(result.albums).toHaveLength(1);
    expect(result.albums[0]).toMatchObject({
      format: 'Reissue', genres: ['Rock'], releaseDate: '2025-12-16',
      coverUrl: 'https://www.metacritic.com/a/img/catalog/covers/night.jpg',
      sources: [{ score: 87, scale: 100, votes: 12, criticScore: 87, criticVotes: 12,
        editorialSummary: 'Review text', url: 'https://www.metacritic.com/music/night-drive/slowdive/' }]
    });
  });

  it('filters plain live and soundtrack labels', () => {
    const result = parseMetacriticMusicResponse(mcPayload(
      mcItem({ title: 'Night Drive (Live)' }), mcItem({ title: 'The Movie (Soundtrack)' })
    ), mcUrl, { now });
    expect(result.albums.map(({ title }) => title)).toEqual([]);
  });

  it.each([undefined, null, '12', -1, 1.5, Infinity, 0])('handles reviewCount %s consistently', (reviewCount) => {
    const result = parseMetacriticMusicResponse(mcPayload(mcItem({
      criticScoreSummary: { score: 0, reviewCount }
    })), mcUrl, { now });
    const votes = reviewCount === 0 ? 0 : null;
    expect(result.albums[0]?.sources[0]).toMatchObject({ score: 0, votes, criticVotes: votes });
  });

  it.each(['/covers/../image.jpg', '/covers/%2e%2e/image.jpg', '//example.com/image.jpg'])(
    'discards invalid catalog paths while retaining the album (%s)', (bucketPath) => {
      const result = parseMetacriticMusicResponse(mcPayload(mcItem({ image: { bucketPath } })), mcUrl, { now });
      expect(result.albums).toHaveLength(1);
      expect(result.albums[0]?.coverUrl).toBeUndefined();
    }
  );

  it.each([
    ['2026-01-01', '2025', mcUrl],
    ['2026-03-31', '2025', mcUrl + '?releaseYearMin=%7Byear%7D'],
    ['2026-04-01', '2026', mcUrl + '?releaseYearMin={year}'],
    ['2026-04-01', '2024', mcUrl + '?releaseYearMin=2024']
  ])('uses the expected year on %s (%s)', async (date, year, url) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json(mcPayload()));
    await fetchAndParseMetacritic(url, { ...options, fetchImpl, now: new Date(date) });
    expect(new URL(String(fetchImpl.mock.calls[0]?.[0])).searchParams.get('releaseYearMin')).toBe(year);
  });

  it('rejects malformed JSON', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{invalid'));
    await expect(fetchAndParseMetacritic(mcUrl, { ...options, fetchImpl, now })).rejects.toThrow(/JSON/);
  });
});

describe('Fantano', () => {
  it('accepts three review formats, preserves score extremes, and leaves releaseDate blank', () => {
    const summary = 'The record layers shifting rhythms over an understated melody.';
    const result = parseFantanoFeed(feed(
      video('Artist - Album ALBUM REVIEW', `${summary}\n10/10\nFollow my channel\nSponsor: https://example.com\nMERCH store\n0:10 Intro`),
      video('Artist - Short EP REVIEW', '0 / 10', 'second'),
      video('Artist - Tape MIXTAPE REVIEW', 'NOT GOOD', 'third'),
      video('Artist - Old CLASSIC ALBUM REVIEW', '10/10'),
      video('Artist - Song TRACK REVIEW', '8/10'),
      video('Artist - Unscored ALBUM REVIEW', 'The arrangements are varied.')
    ), ytUrl);

    expect(result.albums.map(({ title, format, releaseDate, sources }) =>
      [title, format, releaseDate, sources[0]?.score])).toEqual([
      ['Album', 'LP', '', 10], ['Short', 'EP', '', 0], ['Tape', 'LP', '', 2]
    ]);
    expect(result.albums[0]?.sources[0]).toMatchObject({
      editorialSummary: summary, reviewSnippets: [{ text: summary, score: 10 }],
      criticVotes: 1, url: 'https://www.youtube.com/watch?v=review_id'
    });
    expect(result.albums[2]?.sources[0]?.notes).toMatch(/NOT GOOD/);
  });

  it.each(['8.5/10', 'Sponsor details: https://example.com/8/10', 'The opening track is not good, but the record improves.'])(
    'skips a review without an actual supported rating (%s)', (description) => {
      const result = parseFantanoFeed(feed(video('Artist - Album ALBUM REVIEW', description)), ytUrl);
      expect(result.albums).toEqual([]);
    }
  );

  it('rejects non-Atom responses', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('<html>Unexpected</html>'));
    await expect(fetchAndParseFantano(ytUrl, { ...options, fetchImpl })).rejects.toThrow(/Atom/);
  });
});

describe('ListenBrainz', () => {
  it('short-circuits for an empty profile with a warning and no fetch', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await withStore(async (store) => {
      for (const profile of [undefined, store]) {
        const capture = await fetchAndParseListenBrainzRadar(lbUrl, profile, { ...options, fetchImpl });
        expect(capture.albums).toEqual([]);
        expect(capture.warnings).toEqual([expect.stringContaining('常听艺人画像')]);
      }
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not fetch with a negative-only taste profile', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    await withStore(async (store) => {
      const album = parseListenBrainzFreshReleases(lbPayload(release()), artistNorms, lbUrl).albums[0]!;
      recordAlbumFeedback(store, album, 'disliked', 'disliked');
      const capture = await fetchAndParseListenBrainzRadar(lbUrl, store, { ...options, fetchImpl });
      expect(capture).toMatchObject({ albums: [], warnings: [expect.stringContaining('常听艺人画像')] });
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('matches complete artist tokens, filters types and title variants, and maps CAA artwork', () => {
    const result = parseListenBrainzFreshReleases(lbPayload(
      release({ artist_credit_name: 'Guest & SLOWDIVE', release_tags: ['Dream Pop', null, 'Dream Pop'] }),
      release({ release_name: 'New EP', release_group_primary_type: 'EP', caa_id: null }),
      release({ release_name: 'Single', release_group_primary_type: 'Single' }),
      release({ release_name: 'Concert (Live)' }),
      release({ release_name: 'Old Album (Reissue)' }),
      release({ release_name: 'Partial artist match', artist_credit_name: 'Slowdive Tribute' }),
      release({ release_name: 'Other artist', artist_credit_name: 'Other' }),
      release({ release_name: 'Bad date', release_date: '2026' }), null
    ), artistNorms, lbUrl);

    expect(result.albums.map(({ title, format }) => [title, format])).toEqual([
      ['Evening Glow', 'LP'], ['New EP', 'EP']
    ]);
    expect(result.albums[0]).toMatchObject({
      coverUrl: `https://coverartarchive.org/release/${mbid}/front-500`, genres: ['Dream Pop'],
      sources: [{ score: null, votes: null, editorialPick: true, url: `https://musicbrainz.org/release-group/${mbid}` }]
    });
    expect(result.albums[1]?.coverUrl).toBeUndefined();
  });

  it('filters Live metadata even when the title has no live marker', () => {
    const result = parseListenBrainzFreshReleases(lbPayload(
      release({ release_group_secondary_type: 'Live' })
    ), artistNorms, lbUrl);
    expect(result.albums).toEqual([]);
  });

  it('sorts, deduplicates and caps the output at 60 distinct matches', () => {
    const releases = Array.from({ length: 62 }, (_, index) => release({ release_name: `Record ${index}` }));
    const result = parseListenBrainzFreshReleases(lbPayload(
      ...releases, release({ release_name: 'Record 0', release_date: '2026-01-07' })
    ), artistNorms, lbUrl);
    expect(result.albums).toHaveLength(60);
    expect(new Set(result.albums.map(({ id }) => id)).size).toBe(60);
    expect(result.albums[0]).toMatchObject({ title: 'Record 0', releaseDate: '2026-01-07' });
  });
});

describe('shared fetch boundaries', () => {
  const adapters = [
    ['Metacritic', (fetchImpl: typeof fetch, timeoutMs?: number) =>
      fetchAndParseMetacritic(mcUrl, { ...options, fetchImpl, timeoutMs, now })],
    ['Fantano', (fetchImpl: typeof fetch, timeoutMs?: number) =>
      fetchAndParseFantano(ytUrl, { ...options, fetchImpl, timeoutMs })],
    ['ListenBrainz', (fetchImpl: typeof fetch, timeoutMs?: number) => withStore(async (store) => {
      seedProfile(store);
      await fetchAndParseListenBrainzRadar(lbUrl, store, { ...options, fetchImpl, timeoutMs });
    })]
  ] as const;

  it.each(adapters)('%s handles upstream HTTP errors and uses manual redirects', async (_name, load) => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/redirected' } }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(load(fetchImpl)).rejects.toThrow(/403/);
    expect(fetchImpl.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init?.redirect]).at(-1))
      .toEqual(['/redirected', 'manual']);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each(adapters)('%s honors the shared request timeout', async (_name, load) => {
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) => new Response(new ReadableStream({
      start(controller) {
        const signal = init!.signal!;
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      }
    })));
    await expect(load(fetchImpl, 25)).rejects.toThrow(/超时.*25/);
  });

  it.each(adapters)('%s rejects oversized responses', async (_name, load) => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({ cancel });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(body, { headers: { 'content-length': String(9 * 1024 * 1024) } })
    );
    await expect(load(fetchImpl)).rejects.toThrow(/超过 .* MB 上限/);
    expect(cancel).toHaveBeenCalledOnce();
  });
});

const newSources = ['metacritic', 'fantano', 'listenbrainz'] as const;
const newTargets = DEFAULT_SERVER_PATROL_TARGETS.filter(({ sourceId }) =>
  newSources.some((source) => source === sourceId)
);

it('registers Bandcamp Daily as an enabled default server target', () => {
  expect(getSourceDefinition('bandcamp_daily')?.transport).toBe('server');
  expect(DEFAULT_SERVER_PATROL_TARGETS.filter(({ sourceId }) => sourceId === 'bandcamp_daily')).toEqual([
    expect.objectContaining({ transport: 'server', enabled: true, parserMode: 'builtin' })
  ]);
});

it.each(['v1', 'v2', 'v2-only'])('migrates a %s installation to v3 and preserves custom settings across boots', async (version) => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-source-v3-'));
  const fetchImpl = vi.fn<typeof fetch>();
  const oldTargets = DEFAULT_SERVER_PATROL_TARGETS.filter((target) => !newTargets.includes(target) && target.sourceId !== 'bandcamp_daily')
    .slice(1).map((target) => ({ ...target, enabled: false, cadence: 'weekly' }));
  const serverBandcamp = DEFAULT_SERVER_PATROL_TARGETS.find(({ sourceId }) => sourceId === 'bandcamp_daily')!;
  const bandcamp = { ...serverBandcamp, id: 'old-bandcamp', label: 'My Bandcamp', cadence: 'weekly' };
  const expected = [...oldTargets, bandcamp, ...newTargets];
  const customized = { enabled: false, scoreThreshold: 91, negativeThreshold: 72 };
  try {
    const seed = new Store(dir);
    try {
      if (version !== 'v2-only') seed.setValue('patrol-server-first-v1', 'true');
      if (version !== 'v1') seed.setValue('patrol-server-first-v2', 'true');
      seed.setValue('patrol-targets', JSON.stringify([...oldTargets, {
        ...bandcamp, transport: 'extension', enabled: false
      }]));
      seed.saveSettings({ ...seed.settings(), extraSources: { metacritic: customized } });
    } finally {
      seed.close();
    }

    for (let boot = 0; boot < 2; boot++) {
      const app = await createApp({ dataDir: dir, scheduler: false, patrolFetch: fetchImpl, skipPatrolDns: true });
      await app.close();
      const store = new Store(dir);
      try {
        const patrol = new PatrolService(store, new ExtensionService(store));
        expect(store.getValue('patrol-server-first-v1')).toBe('true');
        expect(store.getValue('patrol-server-first-v2')).toBe('true');
        expect(patrol.listTargets()).toEqual(expected);
        expect(store.getValue('patrol-server-first-v3')).toBe('true');
        expect(store.settings().extraSources).toMatchObject({
          metacritic: customized,
          bandcamp_daily: { enabled: true, countTowardSelection: true },
          fantano: { enabled: true, scoreThreshold: 8, negativeThreshold: 5 },
          listenbrainz: { enabled: true, countTowardSelection: true }
        });
        patrol.migrateToServerFirstTargets(true);
        expect(patrol.listTargets()).toEqual(expected);
      } finally {
        store.close();
      }
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('previews all three registered sources and saves matched releases only during patrol', async () => {
  await withStore(async (store) => {
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      const host = new URL(String(url)).hostname;
      if (host === 'backend.metacritic.com') {
        return Response.json(mcPayload(mcItem({ releaseDate: new Date().toISOString().slice(0, 10) })));
      }
      if (host === 'www.youtube.com') {
        return new Response(feed(video('Artist - Different LP ALBUM REVIEW', '9/10')));
      }
      if (host === 'api.listenbrainz.org') {
        expect(new Headers(init?.headers).get('user-agent')).toMatch(/^ListenBetter\//);
        return Response.json(lbPayload(release(), release({ artist_credit_name: 'Slowdive Tribute' })));
      }
      throw new Error(`Unexpected mock request to ${host}`);
    });
    const patrol = new PatrolService(store, new ExtensionService(store), { fetchImpl, ...options });
    patrol.migrateToServerFirstTargets();
    const radar = newTargets.find(({ sourceId }) => sourceId === 'listenbrainz')!;
    const cold = await patrol.testParseTarget(radar);
    expect(cold).toMatchObject({ total: 0, warnings: [expect.stringContaining('常听艺人画像')] });
    const coldRun = await patrol.runServerPatrol({ targetId: radar.id, detailBackfillLimit: 0 });
    expect(coldRun.results[0]).toMatchObject({ albums: 0, message: expect.stringContaining('常听艺人画像') });
    expect(fetchImpl).not.toHaveBeenCalled();

    seedProfile(store);
    for (const target of newTargets) {
      expect(matchBuiltInSourceByUrl(target.url)).toEqual({ sourceId: target.sourceId, kind: 'chart' });
      const preview = await patrol.testParseTarget({ url: target.url, transport: 'server' });
      expect(preview).toMatchObject({
        sourceId: target.sourceId, total: 1, warnings: [],
        albums: [{ sources: [{ source: target.sourceId, collectionMethod: 'server-fetch' }] }]
      });
    }
    expect(matchBuiltInSourceByUrl(ytUrl + '?channel_id=another')).toBeNull();
    expect(store.albums()).toEqual([]);

    for (const target of newTargets) {
      const result = await patrol.runServerPatrol({ targetId: target.id, detailBackfillLimit: 0 });
      expect(result).toMatchObject({ targetsSucceeded: 1, albumsParsed: 1, added: 1 });
    }
    expect(store.albums().map(({ artist, title }) => [artist, title])).toEqual(expect.arrayContaining([
      ['Slowdive', 'Night Drive'], ['Artist', 'Different LP'], ['Slowdive', 'Evening Glow']
    ]));
    expect(store.albums()).toHaveLength(3);
  });
});
