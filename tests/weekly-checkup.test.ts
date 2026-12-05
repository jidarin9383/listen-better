import { expect, it } from 'vitest';
import { buildWeeklyCheckup, capturableSource } from '../server/extension.js';
import { defaultSettings } from '../server/policy.js';
import type { CorroborationItem } from '../shared/personal.js';
import type { ExtensionReport, Observation } from '../shared/types.js';

const now = new Date('2026-12-05T12:00:00Z');
const day = 86_400_000;
const ago = (days: number) => new Date(now.getTime() - days * day).toISOString();
const rym = (id: string) => `https://rateyourmusic.com/release/album/artist/${id}/`;
const aoty = (id: number) => `https://www.albumoftheyear.org/album/${id}-artist-title.php`;
const report = (source: 'rym' | 'aoty', days: number, state: ExtensionReport['state'] = 'ok'): ExtensionReport =>
  ({ source, at: ago(days), state, url: source === 'rym' ? rym('album') : aoty(1), message: '' });
const observation = (url: string, age: number): Observation => ({
  source: 'rym', score: 3.4, scale: 5, votes: 100, observedAt: ago(age), url, status: 'ok', collectionMethod: 'browser-capture'
});
const item = (id: string, sources: Observation[] = []): CorroborationItem => ({
  album: { id, title: id, artist: 'Artist', releaseDate: '2026-11-10', format: 'LP', excluded: false, genres: [], sources },
  qualifyingSources: ['pitchfork'], missingSources: ['rym', 'aoty'], personalScore: 0,
  matchedArtists: [], matchedGenres: [], searchLinks: []
});
const build = (overrides: Partial<Parameters<typeof buildWeeklyCheckup>[0]> = {}) =>
  buildWeeklyCheckup({
    now, albums: [], settings: defaultSettings, reports: [], corroborationItems: [],
    directUrlMap: new Map(), isRecent: () => false, ...overrides
  });

it.each([
  { reports: [], days: null, due: true },
  { reports: [report('rym', 1)], days: null, due: true },
  { reports: [report('rym', 7), report('aoty', 1), report('rym', 0, 'challenge')], days: 7, due: true },
  { reports: [report('rym', 7 - 1 / day), report('aoty', 1)], days: 6, due: false }
])('computes due=$due from the oldest enabled source or missing history (days=$days)', ({ reports, days, due }) => {
  expect(build({ reports })).toMatchObject({ daysSinceLastCapture: days, isDue: due });
});

it.each(['rym', 'aoty'] as const)('uses only %s when it is the only enabled community source', (source) => {
  const entry = item('single-source');
  const weekly = build({
    settings: { ...defaultSettings, sources: { pitchfork: true, rym: source === 'rym', aoty: source === 'aoty' } },
    reports: [report(source, 2)], corroborationItems: [entry],
    directUrlMap: new Map([[entry.album.id, { rymUrl: rym('single'), aotyUrl: aoty(1) }]])
  });
  expect(weekly).toMatchObject({ isDue: false, daysSinceLastCapture: 2 });
  expect(weekly.chartTargets).toHaveLength(source === 'rym' ? 1 : 2);
  expect(weekly.detailTargets).toHaveLength(1);
  expect(weekly.targets.every(target => target.source === source)).toBe(true);
});

it('uses newer scored observations and ignores invalid times and failed reports', () => {
  const album = item('observed', [observation(rym('observed'), 2)]).album;
  expect(build({
    albums: [album],
    reports: [report('rym', 10), { ...report('rym', 0), at: 'invalid' }, report('aoty', 1), report('aoty', 0, 'error')]
  })).toMatchObject({ lastRymCaptureAt: ago(2), lastAotyCaptureAt: ago(1), daysSinceLastCapture: 2, isDue: false });
});

it('offers no pages or due warning with both communities disabled', () => {
  expect(build({ settings: { ...defaultSettings, sources: { pitchfork: true, rym: false, aoty: false } } }))
    .toMatchObject({ isDue: false, targets: [], daysSinceLastCapture: null });
});

it('filters search, foreign, insecure, recent and duplicate detail URLs and caps the queue', () => {
  const invalid = [
    'https://rateyourmusic.com/search?searchterm=album',
    'https://www.google.com/search?q=album',
    'https://rateyourmusic.com.example/release/album/artist/title/',
    rym('other-origin').replace('.com/', '.com:444/'),
    rym('insecure').replace('https:', 'http:'),
    'https://pitchfork.com/reviews/albums/title/'
  ];
  const blocked = invalid.map((_, i) => item(`invalid-${i}`));
  const fresh = item('fresh', [observation(rym('fresh'), 7 - 1 / day)]);
  const old = item('old', [observation(rym('old'), 7)]);
  const duplicate = item('duplicate');
  const recent = item('recent');
  const radar = { ...item('radar'), qualifyingSources: ['listenbrainz'] };
  const noEvidence = { ...item('no-evidence'), qualifyingSources: [] };
  const overflow = Array.from({ length: 10 }, (_, i) => item(`extra-${i}`));
  const directUrlMap = new Map<string, { rymUrl?: string; aotyUrl?: string }>([
    ...blocked.map((entry, i) => [entry.album.id, { rymUrl: invalid[i], aotyUrl: 'https://www.albumoftheyear.org/search/?q=album' }] as const),
    ['duplicate', { rymUrl: rym('old').slice(0, -1) + '#alternate' }],
    ['recent', { rymUrl: rym('recent') + '#fragment', aotyUrl: aoty(2) + '#reviews' }],
    ['radar', { rymUrl: rym('radar'), aotyUrl: aoty(3) }],
    ['no-evidence', { rymUrl: rym('no-evidence') }],
    ...overflow.map((entry, i) => [entry.album.id, { rymUrl: rym(entry.album.id), aotyUrl: aoty(i + 10) }] as const)
  ]);
  const weekly = build({
    corroborationItems: [...blocked, fresh, old, duplicate, recent, radar, radar, noEvidence, ...overflow],
    directUrlMap, isRecent: url => url === rym('recent')
  });
  expect(weekly.chartTargets).toHaveLength(3);
  expect(weekly.detailTargets).toHaveLength(7);
  expect(weekly.targets).toEqual([...weekly.chartTargets, ...weekly.detailTargets]);
  expect(weekly.targets).toHaveLength(10);
  expect(weekly.targets.every(target => capturableSource(target.url) === target.source)).toBe(true);
  expect(weekly.detailTargets.map(target => [target.albumId, target.url])).toEqual([
    ['old', rym('old')], ['recent', aoty(2)], ['radar', rym('radar')],
    ...overflow.slice(0, 4).map(({ album }) => [album.id, rym(album.id)])
  ]);
});

it('reorders legal detail pages by fit while reserving two slots for low-evidence discovery', () => {
  const familiar = Array.from({ length: 9 }, (_, index) => {
    const entry = item(`familiar-${index}`);
    return {
      ...entry, album: { ...entry.album, genres: ['Dream Pop'] },
      matchedGenres: ['Dream Pop'], personalScore: 20 + index
    };
  });
  const discoveries = [item('discovery-a'), item('discovery-b')];
  const alreadyScored = {
    ...item('already-scored', [observation(rym('already-scored'), 1)]),
    personalScore: 100, missingSources: ['rym']
  };
  const entries = [alreadyScored, ...familiar, ...discoveries];
  const weekly = build({
    corroborationItems: entries,
    directUrlMap: new Map(entries.map(({ album }) => [album.id, { rymUrl: rym(album.id) }]))
  });
  expect(weekly.detailTargets.map(({ albumId }) => albumId)).toEqual([
    ...familiar.slice(-5).reverse().map(({ album }) => album.id), 'discovery-a', 'discovery-b'
  ]);
});
