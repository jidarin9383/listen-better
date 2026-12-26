import { getSharedSourceLabel } from '../shared/sources.js';
import { BUILTIN_SOURCES } from '../server/sources/registry.js';
import { describe, it, expect } from 'vitest';
import { decide, defaultSettings, albumId, isObservationFresh, recoverExpiredObservations, computeWeeklyPlaylistAllowance } from '../server/policy.js';
import { generateDescription } from '../server/reasons.js';
import { formatQualifyingSources } from '../server/recommendations/ranker.js';
import type { Album, Observation } from '../shared/types.js';

const obs = (source: Observation['source'], score: number | null, votes: number | null = 500): Observation => ({
  source,
  score,
  votes,
  scale: source === 'rym' ? 5 : ['aoty', 'metacritic'].includes(source) ? 100 : 10,
  url: 'https://example.com',
  observedAt: '2026-11-16T00:00:00Z',
  status: 'ok'
});
const album = (sources: Observation[]): Album => ({
  id: 'a',
  artist: 'Artist',
  title: 'Album',
  releaseDate: '2026-10-30',
  format: 'LP',
  genres: [],
  excluded: false,
  sources
});

describe('cross-source & direct selection decisions', () => {
  it('admits single-source strong acclaim directly while holding moderate single-source scores', () => {
    const pfkBnm: Album = {
      id: 'pf-bnm',
      artist: 'Artist',
      title: 'Acclaimed LP',
      releaseDate: '',
      format: 'Unknown',
      genres: [],
      excluded: false,
      sources: [{ ...obs('pitchfork', 8.4, null), bestNewMusic: true }]
    };
    expect(decide(pfkBnm, defaultSettings, '2026-11-16').status).toBe('selected');
    expect(decide(album([obs('pitchfork', 8.3, null)]), defaultSettings, '2026-11-16').status).toBe('selected');
    expect(decide(album([obs('rym', 3.7, 300)]), defaultSettings, '2026-11-16').status).toBe('selected');
    expect(decide(album([obs('aoty', 82, 250)]), defaultSettings, '2026-11-16').status).toBe('selected');

    // Moderate single-source scores still require a second qualifying source
    expect(decide(album([obs('pitchfork', 8.1, null)]), defaultSettings, '2026-11-16').status).toBe('pending');
    expect(decide(album([obs('aoty', 81, 500)]), defaultSettings, '2026-11-16').status).toBe('pending');

    // Can opt out of single-source strong acclaim in settings
    expect(decide(album([obs('pitchfork', 9, null)]), { ...defaultSettings, allowSingleSourceAcclaim: false }, '2026-11-16').status).toBe('pending');
  });

  it('admits two qualifying communities and holds a known third-site disagreement without misclassifying solo low scores', () => {
    const a = album([obs('aoty', 81), obs('rym', 3.6)]);
    expect(decide(a, defaultSettings, '2026-11-16').status).toBe('selected');
    a.sources.push(obs('pitchfork', 6.9));
    const d = decide(a, defaultSettings, '2026-11-16');
    expect(d.status).toBe('disagreement');
    expect(d.qualifyingSources).toEqual(['aoty', 'rym']);
    expect(d.negativeSources).toEqual(['pitchfork']);
    expect(d.reasons[0]).toContain('高分站：');
    expect(d.reasons[0]).toContain('P4K 6.9');

    // A solo low Pitchfork score with no passing community is pending, not cross-site disagreement
    const soloLow = album([obs('pitchfork', 5.8, null)]);
    const soloDecision = decide(soloLow, defaultSettings, '2026-11-16');
    expect(soloDecision.status).toBe('pending');
    expect(soloDecision.negativeSources).toEqual(['pitchfork']);
    expect(soloDecision.reasons[0]).toContain('P4K 5.8');
  });

  it('does not treat inaccessible scores as positive or negative', () => {
    const o = obs('rym', 4);
    o.status = 'blocked';
    expect(decide(album([obs('aoty', 81), o]), defaultSettings, '2026-11-16').status).toBe('pending');
  });

  it('respects vote minimum, configured minimumAgeDays and persistent exclusion', () => {
    const strict = { ...defaultSettings, allowSingleSourceAcclaim: false, minimumAgeDays: 7 };
    const a = album([obs('aoty', 88, 57), obs('rym', 4)]);
    expect(decide(a, strict, '2026-11-16').status).toBe('pending');
    a.sources[0]!.votes = 100;
    a.releaseDate = '2026-11-15';
    expect(decide(a, strict, '2026-11-16').status).toBe('too_new');
    // Zero waiting period by default
    expect(decide(a, defaultSettings, '2026-11-16').status).toBe('selected');
    a.excluded = true;
    expect(decide(a, strict, '2026-11-16').status).toBe('excluded');
  });

  it('uses unique source votes, not duplicated observations', () => {
    const noSingle = { ...defaultSettings, allowSingleSourceAcclaim: false };
    expect(decide(album([obs('aoty', 90), obs('aoty', 89)]), noSingle, '2026-11-16').status).toBe('pending');
  });

  it('keeps unicode identities stable across normalization', () => {
    expect(albumId('Olēka', 'Human Error')).toBe(albumId('oleka', 'human error'));
  });

  it('holds undated non-BNM Pitchfork reviews until date confirmation while admitting EP and Unknown formats', () => {
    const pf: Album = {
      id: 'pf',
      artist: 'Artist',
      title: 'New LP',
      releaseDate: '',
      format: 'Unknown',
      genres: [],
      excluded: false,
      sources: [obs('pitchfork', 8.3, null)]
    };
    const d = decide(pf, defaultSettings, '2026-11-16');
    expect(d.status).toBe('pending');

    const ep: Album = { ...album([obs('aoty', 85), obs('rym', 3.9)]), format: 'EP' };
    const unknownDated: Album = { ...album([obs('pitchfork', 8.5, null)]), format: 'Unknown' };
    const reissue: Album = { ...album([obs('aoty', 85), obs('rym', 3.9)]), format: 'Reissue' };
    expect(decide(ep, defaultSettings, '2026-11-16').status).toBe('selected');
    expect(decide(unknownDated, defaultSettings, '2026-11-16').status).toBe('selected');
    expect(decide(reissue, defaultSettings, '2026-11-16').status).toBe('format_conflict');
  });
});

describe('Phase 3 source policy', () => {
  const decideSources = (sources: Observation[], changes: Partial<Album> = {}, settings = defaultSettings) =>
    decide({ ...album(sources), ...changes }, settings, '2026-11-16');
  const radar = obs('listenbrainz', null, null);
  const stereogum = obs('stereogum', null, null);
  const noSingle = { ...defaultSettings, allowSingleSourceAcclaim: false };

  it.each([
    [obs('pitchfork', 8), stereogum],
    [obs('fantano', 8), obs('the_quietus', null, null)],
    [obs('metacritic', 80, 4), obs('douban', 8, 50)],
    [obs('aoty', 85), obs('rym', 3.9)]
  ])('selects two independent clusters (%j and %j)', (first, second) => {
    expect(decideSources([first, second], {}, noSingle)).toMatchObject({
      status: 'selected', qualifyingSources: [first.source, second.source]
    });
  });

  it('counts Metacritic and Pitchfork as one cluster even when both qualify', () => {
    const sources = [obs('metacritic', 80, 4), obs('pitchfork', 8)];
    expect(decideSources(sources, {}, noSingle)).toMatchObject({
      status: 'pending', qualifyingSources: ['metacritic', 'pitchfork']
    });
    expect(decideSources(sources)).toMatchObject({
      status: 'selected', reasons: ['高口碑佳作入选']
    });
  });

  it.each(['bandcamp_daily', 'the_quietus'] as const)('caps Stereogum and %s at one editorial vote', (source) => {
    expect(decideSources([stereogum, obs(source, null, null)], {}, noSingle)).toMatchObject({
      status: 'pending', qualifyingSources: ['stereogum', source]
    });
  });

  it('does not count a custom editorial source as an independent quality vote', () => {
    const source = 'custom:test';
    const settings = {
      ...noSingle, extraSources: { ...noSingle.extraSources, [source]: { enabled: true, countTowardSelection: true } }
    };
    expect(decideSources([stereogum, { ...obs(source, null), editorialPick: true }], {}, settings)).toMatchObject({
      status: 'pending', qualifyingSources: ['stereogum']
    });
  });

  it('requires three distinct sources when configured and lets a low score veto consensus', () => {
    const settings = { ...noSingle, minSources: 3 };
    const sources = [obs('pitchfork', 8), stereogum, obs('douban', 8, 50)];
    expect(decideSources(sources.slice(0, 2), {}, settings).status).toBe('pending');
    expect(decideSources(sources, {}, settings)).toMatchObject({
      status: 'selected', qualifyingSources: ['pitchfork', 'stereogum', 'douban']
    });
    expect(decideSources([...sources, obs('metacritic', 55, 4)], {}, settings)).toMatchObject({
      status: 'disagreement', negativeSources: ['metacritic']
    });
  });

  it('requires four Metacritic reviews for positive and negative evidence', () => {
    expect(decideSources([obs('metacritic', 95, 3), stereogum])).toMatchObject({
      status: 'pending', qualifyingSources: ['stereogum']
    });
    const underReviewed = decideSources([obs('metacritic', 55, 3), radar]);
    expect(underReviewed.status).toBe('pending');
    expect(underReviewed.negativeSources).toBeUndefined();
    expect(decideSources([obs('metacritic', 64, 4)])).toMatchObject({
      status: 'pending', negativeSources: ['metacritic']
    });
    expect(decideSources([obs('metacritic', 65, 4), radar]).status).toBe('pending');
    const settings = {
      ...defaultSettings,
      extraSources: { ...defaultSettings.extraSources, metacritic: { enabled: true, negativeThreshold: 70 } }
    };
    expect(decideSources([obs('metacritic', 69, 4), radar], {}, settings)).toMatchObject({
      status: 'disagreement', negativeSources: ['metacritic']
    });
  });

  it('does not let a configured vote threshold lower the four-review minimum', () => {
    const metacritic = { enabled: true, votesThreshold: 3 };
    const settings = { ...defaultSettings, extraSources: { ...defaultSettings.extraSources, metacritic } };
    expect(decideSources([obs('metacritic', 95, 3), stereogum], {}, settings)).toMatchObject({
      status: 'pending', qualifyingSources: ['stereogum']
    });
  });

  it('admits dated Metacritic 80/4 and Douban 8.3/1000 as strong single sources', () => {
    const metacritic = { ...obs('metacritic', 80, null), criticVotes: 4 };
    for (const source of [metacritic, obs('douban', 8.3, 1000)]) {
      expect(decideSources([source]).status).toBe('selected');
      expect(decideSources([source], { releaseDate: '' }).status).toBe('pending');
      expect(decideSources([source], {}, noSingle).status).toBe('pending');
    }
    expect(decideSources([obs('metacritic', 79, 4)]).status).toBe('pending');
    expect(decideSources([obs('douban', 8.3, 999)]).status).toBe('pending');
    expect(decideSources([obs('douban', 8.2, 1000)]).status).toBe('pending');
  });

  it('requires quality corroboration for radar and reports a disagreement with an enabled low score', () => {
    expect(decideSources([radar], {}, noSingle)).toMatchObject({
      status: 'pending', qualifyingSources: ['listenbrainz'], reasons: ['常听艺人新专，等待质量信号印证']
    });
    for (const source of [stereogum, obs('pitchfork', 8)]) {
      expect(decideSources([radar, source], {}, noSingle)).toMatchObject({
        status: 'selected', qualifyingSources: [source.source, 'listenbrainz'],
        reasons: ['常听艺人新专雷达 + 质量印证']
      });
    }
    for (const low of [obs('pitchfork', 5.5, null), obs('metacritic', 55, 6)]) {
      expect(decideSources([radar, low])).toMatchObject({
        status: 'disagreement', qualifyingSources: ['listenbrainz'], negativeSources: [low.source]
      });
    }
  });

  it.each([
    [{ excluded: true }, 'excluded'],
    [{ format: 'Reissue' }, 'format_conflict'],
    [{ releaseDate: '2026-11-17' }, 'too_new'],
    [{ releaseDate: '2026-08-17' }, 'out_of_window']
  ] as const)('applies %s before radar admission', (changes, status) => {
    expect(decideSources([radar], changes)).toMatchObject({ status, qualifyingSources: [] });
  });

  it('excludes disabled extra sources from all selection paths', () => {
    const extraSources = Object.fromEntries(
      Object.entries(defaultSettings.extraSources ?? {}).map(([source, rule]) => [source, { ...rule, enabled: false }])
    );
    const settings = { ...defaultSettings, extraSources };
    const decision = decideSources([
      obs('metacritic', 95, 20), obs('metacritic', 55, 6), obs('douban', 9, 1000),
      obs('fantano', 9), stereogum, radar, obs('pitchfork', 8)
    ], {}, settings);
    expect(decision).toMatchObject({ status: 'pending', qualifyingSources: ['pitchfork'] });
    expect(decision.negativeSources).toBeUndefined();
  });
});

describe('observation freshness', () => {
  it.each(['server-fetch', 'browser-capture', 'rss-feed', undefined] as const)('expires %s at 90 days', (collectionMethod) => {
    const evidence = { ...obs('pitchfork', 8), collectionMethod };
    const expiresAt = Date.parse(evidence.observedAt) + 90 * 86_400_000;
    expect(isObservationFresh(evidence, expiresAt - 1)).toBe(true);
    expect(isObservationFresh(evidence, expiresAt)).toBe(false);
    expect(isObservationFresh({ ...evidence, observedAt: 'invalid' }, expiresAt)).toBe(false);
  });

  it('filters evidence at the configured window without changing source status', () => {
    const evidence: Observation = {
      ...obs('rym', 3.8), collectionMethod: 'browser-capture', observedAt: '2026-11-30T23:59:59.999Z'
    };
    const record = album([evidence]);
    expect(decide(record, defaultSettings, '2026-12-31').status).toBe('selected');
    const settings = { ...defaultSettings, lookbackDays: 31 };
    record.releaseDate = '2026-12-15';
    const expiresAt = Date.parse('2026-12-31T23:59:59.999Z');
    expect(decide(record, settings, '2026-12-31').status).toBe('selected');
    expect(decide(record, settings, '2026-12-31', expiresAt - 1).status).toBe('selected');
    expect(decide(record, settings, '2026-12-31', expiresAt).status).toBe('pending');
    expect(evidence.status).toBe('ok');
    expect(decide(album([{ ...evidence, observedAt: '' }]), defaultSettings, '2026-12-31').status).toBe('selected');
  });

  it('recovers only fresh expiry errors, preserves other notes, and is idempotent', () => {
    const now = Date.parse('2026-12-31T12:00:00Z');
    const input = album([
      { ...obs('aoty', 85), status: 'error', notes: '原始备注。 评分记录已超过有效期，需重新采集。' },
      { ...obs('rym', 3.8), status: 'error', notes: '浏览器收录记录已超过 7 天有效期，需重新核验。' },
      { ...obs('pitchfork', 8), status: 'error', notes: '评分记录已超过有效期。', observedAt: '2026-09-01' },
      { ...obs('metacritic', 90), status: 'error', notes: '采集失败' }
    ]);
    const first = recoverExpiredObservations([input], defaultSettings, now);
    expect(first.recoveredCount).toBe(2);
    expect(first.albums[0]?.decision?.qualifyingSources).toEqual(['aoty', 'rym']);
    expect(first.albums[0]?.sources.map(({ status, notes }) => [status, notes])).toEqual([
      ['ok', '原始备注。'], ['ok', undefined], ['error', '评分记录已超过有效期。'], ['error', '采集失败']
    ]);
    expect(input.sources.every(({ status }) => status === 'error')).toBe(true);
    expect(recoverExpiredObservations(first.albums, defaultSettings, now)).toEqual({
      albums: first.albums, recoveredCount: 0
    });
  });

  it('recovers the legacy English expiry note written by source refresh', () => {
    const input = album([{
      ...obs('aoty', 85), status: 'error',
      notes: 'Observation is older than the 6h refresh window; retained as historical evidence until reverified.'
    }]);
    const now = Date.parse('2026-12-31T12:00:00Z');
    const first = recoverExpiredObservations([input], defaultSettings, now);
    expect(first.recoveredCount).toBe(1);
    expect(first.albums[0]?.sources[0]).toMatchObject({ status: 'ok', notes: undefined });
    expect(recoverExpiredObservations(first.albums, defaultSettings, now).recoveredCount).toBe(0);
  });
});

describe('weekly playlist allowance', () => {
  it.each([
    ['01', 1, 3], ['07', 1, 3], ['08', 2, 5], ['15', 3, 8], ['22', 4, 10], ['29', 5, 12], ['31', 5, 12]
  ] as const)('allows the cumulative January quota on day %s', (day, week, allowance) => {
    expect(computeWeeklyPlaylistAllowance(`2027-01-${day}`, 12)).toEqual({ week, weeksInMonth: 5, allowance });
  });

  it.each([
    ['2027-02-07', 1, 4, 3],
    ['2027-02-08', 2, 4, 6],
    ['2027-02-15', 3, 4, 9],
    ['2027-02-28', 4, 4, 12],
    ['2027-01-31', 5, 5, 12]
  ] as const)('caps monthly allowances on %s', (date, week, weeksInMonth, allowance) => {
    expect(computeWeeklyPlaylistAllowance(date, 12)).toEqual({ week, weeksInMonth, allowance });
    expect(computeWeeklyPlaylistAllowance(date, 1)).toEqual({ week, weeksInMonth, allowance: 1 });
  });
});

describe('P2 specialist evidence', () => {
  const date = '2026-11-16';
  const settings = { ...defaultSettings, allowSingleSourceAcclaim: false };
  const generalCritics = [obs('pitchfork', 8, null), obs('metacritic', 80, 4)];

  it.each([
    ['angry_metal_guy', 5, 4, 2.5],
    ['rapreviews', 10, 8, 6]
  ] as const)('uses %s as an independent critic cluster with inclusive positive and exclusive negative thresholds',
    (source, scale, positive, negative) => {
      const observation = (score: number) => ({ ...obs(source, score, null), scale, criticScore: score, criticVotes: 1 });
      for (const generalist of generalCritics) {
        expect(decide(album([generalist, observation(positive)]), settings, date)).toMatchObject({
          status: 'selected', qualifyingSources: [generalist.source, source]
        });
        expect(decide(album([generalist, observation(positive - 0.1)]), settings, date).status).toBe('pending');
        expect(decide(album([generalist, observation(negative)]), settings, date).negativeSources ?? []).toEqual([]);
        expect(decide(album([generalist, observation(negative - 0.1)]), settings, date)).toMatchObject({
          status: 'disagreement', negativeSources: [source]
        });
      }
    }
  );

  it('counts metal and hip-hop critics as different clusters', () => {
    expect(decide(album([{ ...obs('angry_metal_guy', 4, null), scale: 5 }, obs('rapreviews', 8, null)]), settings, date))
      .toMatchObject({ status: 'selected', qualifyingSources: ['angry_metal_guy', 'rapreviews'] });
  });

  it.each([
    { peers: ['bandcamp_daily'] },
    { peers: ['stereogum'] },
    { peers: ['bandcamp_daily', 'stereogum'] }
  ])('caps Post-Trash with editorial peers $peers at one vote', ({ peers }) => {
      const sources = ['post_trash', ...peers].map((source) => ({ ...obs(source, null, null), editorialPick: true }));
      const decision = decide(album(sources), defaultSettings, date);
      expect(decision.status).toBe('pending');
      expect(decision.qualifyingSources.toSorted()).toEqual(sources.map(({ source }) => source).sort());
    });
});

it('keeps short policy labels alongside full source names and safe fallbacks', () => {
  const expectedSourceLabels: Record<string, { short: string; display: string }> = {
    aoty: { short: 'AOTY', display: 'AOTY' },
    rym: { short: 'RYM', display: 'RYM' },
    pitchfork: { short: 'P4K', display: 'Pitchfork' },
    metacritic: { short: 'MC', display: 'Metacritic' },
    fantano: { short: 'Fantano', display: 'Fantano' },
    angry_metal_guy: { short: 'AMG', display: 'Angry Metal Guy' },
    rapreviews: { short: 'RapReviews', display: 'RapReviews' },
    post_trash: { short: 'Post-Trash', display: 'Post-Trash' },
    listenbrainz: { short: '艺人雷达', display: '艺人雷达' },
    bandcamp_daily: { short: 'Bandcamp', display: 'Bandcamp Daily' },
    stereogum: { short: 'Stereogum', display: 'Stereogum' },
    the_quietus: { short: 'Quietus', display: 'The Quietus' },
    sputnikmusic: { short: 'Sputnik', display: 'Sputnikmusic' },
    anydecentmusic: { short: 'AnyDecentMusic', display: 'AnyDecentMusic' },
    douban: { short: '豆瓣', display: '豆瓣音乐' }
  };
  expect(BUILTIN_SOURCES).toHaveLength(15);
  expect(Object.keys(expectedSourceLabels).sort()).toEqual(BUILTIN_SOURCES.map(({ id }) => id).sort());
  for (const { id } of BUILTIN_SOURCES) {
    const expected = expectedSourceLabels[id]!;
    expect(getSharedSourceLabel(id, 'short'), `${id} / short`).toBe(expected.short);
    expect(getSharedSourceLabel(id, 'display'), `${id} / display`).toBe(expected.display);
    if (id !== 'aoty' && id !== 'rym') {
      expect(getSharedSourceLabel(id, 'short'), `${id} / short`).not.toBe(id.toUpperCase());
      expect(getSharedSourceLabel(id, 'display'), `${id} / display`).not.toBe(id.toUpperCase());
    }
  }
  expect(getSharedSourceLabel('pitchfork', 'short')).toBe('P4K');
  expect(getSharedSourceLabel('pitchfork')).toBe('Pitchfork');
  expect(getSharedSourceLabel('metacritic', 'short')).toBe('MC');
  expect(getSharedSourceLabel('metacritic')).toBe('Metacritic');
  expect(getSharedSourceLabel('douban', 'short')).toBe('豆瓣');
  expect(getSharedSourceLabel('douban')).toBe('豆瓣音乐');
  expect(getSharedSourceLabel('listenbrainz')).toBe('艺人雷达');
  expect(getSharedSourceLabel('custom:WWW.Example.com.')).toBe('example.com');
  expect(getSharedSourceLabel('constructor')).toBe('CONSTRUCTOR');

  const decision = decide(album([obs('pitchfork', 6)]), defaultSettings, '2026-11-17');
  expect(decision.reasons.join(' ')).toContain('P4K 6');
});

it('formats all 15 built-in, custom:<host>, and unknown sources without undefined across policy, ranker, and reasons', () => {
  expect(getSharedSourceLabel('custom:')).toBe('CUSTOM:');
  expect(getSharedSourceLabel('custom:www.')).toBe('CUSTOM:WWW.');
  expect(getSharedSourceLabel('unknown_blog')).toBe('UNKNOWN_BLOG');

  const mixedSources: Observation[] = [
    { ...obs('metacritic', 84, 6), criticVotes: 6 },
    obs('douban', 8.5, 400),
    obs('fantano', 8, null),
    { ...obs('post_trash', null, null), editorialPick: true },
    { ...obs('angry_metal_guy', 4.5, null), scale: 5 },
    obs('rapreviews', 8.5, null),
    { ...obs('custom:blog.example.org', null, null), editorialPick: true },
    { ...obs('unknown_zine', 8.2, null), scale: 10 }
  ];
  const record = album(mixedSources);
  record.decision = decide(record, defaultSettings, '2026-11-16');

  const lowRecord = album([
    obs('metacritic', 55, 6),
    obs('douban', 5.5, 400),
    obs('fantano', 4, null),
    { ...obs('angry_metal_guy', 2.0, null), scale: 5 },
    obs('rapreviews', 5.0, null)
  ]);
  const lowDecision = decide(lowRecord, defaultSettings, '2026-11-16');
  expect(lowDecision.reasons[0]).toContain('MC 55');
  expect(lowDecision.reasons[0]).toContain('豆瓣 5.5');
  expect(lowDecision.reasons[0]).toContain('Fantano 4');
  expect(lowDecision.reasons[0]).toContain('AMG 2');
  expect(lowDecision.reasons[0]).toContain('RapReviews 5');

  const formatted = formatQualifyingSources(record, mixedSources.map((s) => s.source));
  expect(formatted).not.toContain('undefined');
  for (const expected of ['Metacritic 84 (6评)', '豆瓣音乐 8.5', 'Fantano 8/10', 'Post-Trash 推荐', 'Angry Metal Guy 4.5/5', 'RapReviews 8.5/10', 'blog.example.org 推荐', 'UNKNOWN_ZINE 8.2']) {
    expect(formatted).toContain(expected);
  }

  const description = generateDescription([record], { playlist: { namePattern: '测试', descriptionMaxChars: 1000 } });
  expect(description).not.toContain('undefined');
  for (const expected of ['Metacritic 84/100（6评）', '豆瓣音乐 8.5/10（400票）', 'Fantano 8/10', 'Post-Trash 编辑推荐', 'Angry Metal Guy 4.5/5', 'RapReviews 8.5/10', 'blog.example.org 编辑推荐', 'UNKNOWN_ZINE 8.2/10']) {
    expect(description).toContain(expected);
  }
});
