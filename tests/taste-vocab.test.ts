import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  GENRE_BUCKETS, GENRE_STYLES, SONIC_POLES, TASTE_SCORING_VERSION, TASTE_VOCAB_VERSION,
  evaluateHardAvoidance, resolveAlbumVocabEvidence, resolveGenreTokens, resolveSonicPoleIds
} from '../shared/taste-vocab.js';
import type { TasteCalibrationConfig } from '../shared/personal.js';
import type { Album, Observation, TagEvidenceLevel } from '../shared/types.js';
import { computeAlbumFitScore, computeTasteData, TASTE_CALIBRATION_KEY } from '../server/personal/profile.js';
import { recordAlbumFeedback } from '../server/personal/feedback.js';
import { generateRecommendations } from '../server/recommendations/ranker.js';
import { Store } from '../server/store.js';

const now = new Date('2026-12-05T12:00:00Z');
const album = (genres: string[] = [], sources: Observation[] = []): Album => ({
  id: 'fixture', title: 'Fixture', artist: 'Fixture Artist', releaseDate: '2026-11-10',
  excluded: false, format: 'LP', genres, sources
});
const observation = (source: string, overrides: Partial<Observation> = {}): Observation => ({
  source, status: 'ok', score: null, scale: 5, votes: null, observedAt: now.toISOString(),
  url: 'https://example.test/album', rawGenres: ['Black Metal'], ...overrides
});

it('maps every style and parent across the eight buckets and resolves RYM sonic anchors', () => {
  expect(GENRE_BUCKETS.map(({ id }) => id)).toEqual([
    'rock', 'pop', 'electronic', 'hiphop', 'folk', 'jazz', 'metal', 'classical_world'
  ]);
  expect(GENRE_STYLES.length).toBeGreaterThanOrEqual(34);
  expect(GENRE_STYLES.length).toBeLessThanOrEqual(36);
  expect(new Set(GENRE_STYLES.map(({ bucketId }) => bucketId))).toEqual(new Set(GENRE_BUCKETS.map(({ id }) => id)));
  for (const style of GENRE_STYLES) {
    expect(resolveGenreTokens(style.labelEn).styleIds).toEqual([style.id]);
  }
  for (const pole of SONIC_POLES) {
    expect(resolveSonicPoleIds(pole.rymAliases[0]!)).toEqual([pole.id]);
  }
});

it.each([
  ['Rock, Alternative / Indie Rock', ['indie_rock'], []],
  ['Pop/R&B', ['rnb_soul'], ['pop']],
  ['Folk/Country', ['country'], []]
] as const)('resolves %s as whole terms and deduplicates parents', (raw, styles, buckets) => {
  expect(resolveGenreTokens(raw)).toMatchObject({ styleIds: styles, bucketIds: buckets, unknown: false });
});

it('preserves original Experimental genre labels as cross-genre attributes', () => {
  const evidence = resolveAlbumVocabEvidence(album(['Post-Rock/Experimental', 'Experimental Hip Hop', 'Experimental']));
  expect([...evidence.styles.keys()]).toEqual(['post_rock', 'abstract_hiphop']);
  expect(evidence.experimentalGenres).toEqual(['Post-Rock/Experimental', 'Experimental Hip Hop', 'Experimental']);
  expect(resolveGenreTokens('Experimental')).toMatchObject({ styleIds: [], bucketIds: [], experimental: true, unknown: false });
});

it.each([
  ['rym', 'album', 'strong'], ['aoty', 'album', 'strong'], ['angry_metal_guy', 'album', 'strong'],
  ['rym', 'artist', 'medium'], ['rym', undefined, 'medium'], ['pitchfork', 'album', 'medium'],
  ['post_trash', 'media-prior', 'weak']
] as const)('gates hard avoidance for %s evidence at %s', (source, level: TagEvidenceLevel | undefined, tier) => {
  const candidate = album(['Black Metal'], [observation(source, { genreEvidenceLevel: level })]);
  expect(resolveAlbumVocabEvidence(candidate).styles.get('black_metal')?.tier).toBe(tier);
  const result = evaluateHardAvoidance(candidate, ['extreme_metal']);
  expect(result.excluded).toBe(tier === 'strong');
  expect(tier === 'strong' ? result.matches : result.softWarnings).toMatchObject([{ tier }]);
});

it('keeps the evidence channels independent and treats MusicBrainz release groups and AI tags distinctly', () => {
  const candidate = album([], [observation('rym', {
    rawGenres: ['Metal', 'Black Metal'], rawDescriptors: ['abrasive'],
    genreEvidenceLevel: 'album', descriptorEvidenceLevel: 'artist', tagEvidenceLevel: 'media-prior'
  })]);
  candidate.enrichmentTags = [{
    source: 'musicbrainz_release_group', level: 'album', rawGenres: ['Shoegaze'], observedAt: now.toISOString()
  }];
  const evidence = resolveAlbumVocabEvidence(candidate, ['dark_brooding']);
  expect(evidence.buckets.has('metal')).toBe(false);
  expect(evidence.styles.get('black_metal')?.tier).toBe('strong');
  expect(evidence.styles.get('shoegaze')?.tier).toBe('strong');
  expect(evidence.sonicPoles.get('raw_abrasive')?.tier).toBe('medium');
  expect(evidence.sonicPoles.get('dark_brooding')?.tier).toBe('weak');
  expect(evaluateHardAvoidance(candidate, ['harsh_noise', 'dark_sounds']).excluded).toBe(false);
});

it('unheard and unsure are neutral, while a valid choice starts personalized scoring independently of confidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-vocab-'));
  const store = new Store(dir);
  try {
    const config: TasteCalibrationConfig = {
      version: 'v1', updatedAt: now.toISOString(), preferredBuckets: [], preferredStyles: [],
      preferredSonicPoles: [], hardAvoidances: [], albumVotes: {}
    };
    const ambiguous = { artist: 'Fixture Artist', title: 'Fixture', genres: ['Black Metal'], votedAt: now.toISOString() };
    config.albumVotes = { first: { ...ambiguous, vote: 'unheard' }, second: { ...ambiguous, vote: 'unsure' } };
    store.setValue(TASTE_CALIBRATION_KEY, JSON.stringify(config));
    const cold = computeTasteData(store, now);
    const mismatch = album(['Black Metal'], [observation('rym', { genreEvidenceLevel: 'album' })]);
    expect(cold.profile.coldStart).toBe(true);
    expect(computeAlbumFitScore(mismatch, cold).negativePenalty).toBe(0);

    config.preferredStyles = ['dream_pop'];
    store.setValue(TASTE_CALIBRATION_KEY, JSON.stringify(config));
    const calibrated = computeTasteData(store, now);
    expect(calibrated.profile).toMatchObject({
      coldStart: false, vocabVersion: TASTE_VOCAB_VERSION, scoringVersion: TASTE_SCORING_VERSION
    });
    expect(computeAlbumFitScore(mismatch, calibrated)).toMatchObject({
      tier: 'low', sparseEvidence: false, evidenceConfidence: 'high', negativePenalty: 0
    });
    expect(computeAlbumFitScore(album(), calibrated)).toMatchObject({
      sparseEvidence: true, evidenceConfidence: 'low', negativePenalty: 0
    });
    expect(computeAlbumFitScore(album(['Dream Pop']), calibrated).genreOverlap).toBeGreaterThan(0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not promote legacy descriptors with album-level provenance belonging only to the genre channel', () => {
  const candidate = album([], [observation('rym', {
    rawGenres: ['Dream Pop'], tagEvidenceLevel: 'album', descriptors: ['abrasive']
  })]);
  const evidence = resolveAlbumVocabEvidence(candidate);
  expect(evidence.styles.get('dream_pop')?.tier).toBe('strong');
  expect(evidence.sonicPoles.get('raw_abrasive')?.tier).toBe('medium');
  expect(evaluateHardAvoidance(candidate, ['harsh_noise']).excluded).toBe(false);
});

it('preserves weak tier for media-prior legacy descriptors even when mirrored on album.descriptors', () => {
  const candidate: Album = {
    ...album([], [observation('rym', {
      rawGenres: undefined, tagEvidenceLevel: 'media-prior', descriptors: ['abrasive']
    }), observation('post_trash', {
      rawGenres: ['Metal'], tagEvidenceLevel: 'media-prior', descriptors: ['dark']
    })]),
    descriptors: ['abrasive', 'dark']
  };
  const evidence = resolveAlbumVocabEvidence(candidate);
  expect(evidence.sonicPoles.get('raw_abrasive')).toMatchObject({
    tier: 'weak',
    sources: [{ source: 'rym', raw: 'abrasive', level: 'media-prior', tier: 'weak' }]
  });
  expect(evidence.sonicPoles.get('dark_brooding')?.tier).toBe('weak');
});

it('caps stacked medium/weak negative penalties below 35 so exploration stays open while keeping >=25 core suppression', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-neg-cap-'));
  const store = new Store(dir);
  try {
    const selectedSources = (extra: Partial<Observation> = {}): Observation[] => [
      {
        source: 'rym', status: 'ok', score: 3.88, scale: 5, votes: 2500,
        observedAt: now.toISOString(), url: 'https://rateyourmusic.com/release/album/x/y/',
        collectionMethod: 'browser-capture', ...extra
      },
      {
        source: 'aoty', status: 'ok', score: 85, scale: 100, votes: 1800,
        observedAt: now.toISOString(), url: 'https://www.albumoftheyear.org/album/1-y.php',
        collectionMethod: 'browser-capture'
      }
    ];
    const seedDislikeA: Album = { ...album(['Sludge Metal'], selectedSources({ descriptors: ['abrasive'] })), id: 'dis-a', artist: 'Dis A', title: 'One' };
    const seedDislikeB: Album = { ...album(['Black Metal'], selectedSources({ descriptors: ['dark'] })), id: 'dis-b', artist: 'Dis B', title: 'Two' };
    const stackedMedium: Album = {
      ...album(['Sludge Metal', 'Black Metal'], selectedSources({ descriptors: ['abrasive', 'dark'] })),
      id: 'med-peer', artist: 'Medium Peer', title: 'Stacked'
    };
    const pureWeak: Album = {
      ...album([], selectedSources({ rawGenres: ['Sludge Metal', 'Black Metal'], descriptors: ['abrasive', 'dark'], tagEvidenceLevel: 'media-prior' })),
      id: 'weak-peer', artist: 'Weak Peer', title: 'Prior Only'
    };
    const strongPeer: Album = {
      ...album(['Sludge Metal', 'Black Metal'], selectedSources({ rawGenres: ['Sludge Metal', 'Black Metal'], genreEvidenceLevel: 'album' })),
      id: 'strong-peer', artist: 'Strong Peer', title: 'Verified'
    };
    store.saveAlbums([stackedMedium, pureWeak]);
    recordAlbumFeedback(store, seedDislikeA, 'disliked', 'disliked', 'library-ui', { reasonTags: ['wrong_genre', 'too_harsh'] });
    recordAlbumFeedback(store, seedDislikeB, 'disliked', 'disliked', 'library-ui', { reasonTags: ['wrong_genre', 'too_harsh'] });

    const taste = computeTasteData(store, now);
    const medFit = computeAlbumFitScore(stackedMedium, taste);
    const weakFit = computeAlbumFitScore(pureWeak, taste);
    const strongFit = computeAlbumFitScore(strongPeer, taste);
    expect(medFit.negativePenalty).toBeGreaterThanOrEqual(25);
    expect(medFit.negativePenalty).toBeLessThanOrEqual(34);
    expect(weakFit.negativePenalty).toBeLessThanOrEqual(24);
    expect(strongFit.negativePenalty).toBe(45);

    const recs = generateRecommendations(store, { now, preferenceSlots: 7, explorationSlots: 3 });
    expect(recs.items.find((item) => item.album.id === stackedMedium.id)?.slotType).toBe('exploration');
    expect(recs.items.find((item) => item.album.id === pureWeak.id)?.slotType).toBe('preference');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
