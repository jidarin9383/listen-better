import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../server/app.js';
import { albumId, decide, defaultSettings } from '../server/policy.js';
import { Store } from '../server/store.js';
import { GENRE_BUCKETS, TASTE_VOCAB_VERSION } from '../shared/taste-vocab.js';
import type { Album, TagEvidenceLevel } from '../shared/types.js';

function makeAlbum(
  artist: string,
  title: string,
  genres: string[],
  opts: { rawGenres?: string[]; level?: TagEvidenceLevel } = {}
): Album {
  const now = new Date().toISOString();
  const releaseDate = new Date(Date.now() - 18 * 86400000).toISOString().slice(0, 10);
  const album: Album = {
    id: albumId(artist, title),
    artist,
    title,
    releaseDate,
    format: 'LP',
    genres,
    excluded: false,
    sources: [
      {
        source: 'rym',
        score: 3.9,
        scale: 5,
        votes: 2400,
        url: `https://rateyourmusic.com/release/album/x/${albumId(artist, title)}/`,
        observedAt: now,
        status: 'ok',
        collectionMethod: 'browser-capture',
        ...(opts.rawGenres ? { rawGenres: opts.rawGenres } : {}),
        ...(opts.level ? { genreEvidenceLevel: opts.level } : {})
      },
      {
        source: 'aoty',
        score: 85,
        scale: 100,
        votes: 1700,
        url: `https://www.albumoftheyear.org/album/1-${albumId(artist, title)}.php`,
        observedAt: now,
        status: 'ok',
        collectionMethod: 'browser-capture'
      }
    ]
  };
  album.decision = decide(album, defaultSettings, new Date().toISOString().slice(0, 10));
  return album;
}

describe('Taste Calibration v2 API', () => {
  it('returns curated 8-bucket anchors on empty DB, saves/resets calibration, and enforces strong-only hard avoidances', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-cal-api-'));
    const store = new Store(dir);
    const dreamPop = makeAlbum('Soft Echo', 'Velvet Morning', ['Dream Pop'], { rawGenres: ['Dream Pop'], level: 'album' });
    const strongMetal = makeAlbum('Frost Ritual', 'Black Spire', ['Black Metal'], { rawGenres: ['Black Metal'], level: 'album' });
    const mediumMetal = makeAlbum('Shadow Mist', 'Grey Ashes', ['Black Metal']);
    store.saveAlbums([dreamPop, strongMetal, mediumMetal]);
    store.close();

    const app = await createApp({ dataDir: dir, scheduler: false });
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'calibration-password' } });
      expect(setup.statusCode).toBe(200);
      const cookie = setup.headers['set-cookie'] as string;

      // 1. Initial GET returns empty default config and 12 stratified anchors covering all 8 buckets
      const initial = await app.inject({ url: '/api/personal/calibration', headers: { cookie } });
      expect(initial.statusCode).toBe(200);
      const initBody = initial.json();
      expect(initBody.config).toMatchObject({
        version: TASTE_VOCAB_VERSION,
        preferredBuckets: [],
        preferredStyles: [],
        preferredSonicPoles: [],
        hardAvoidances: [],
        albumVotes: {}
      });
      expect(initBody.anchors.length).toBeGreaterThanOrEqual(8);
      expect(initBody.anchors.every((a: { inLibrary: boolean }) => !a.inLibrary)).toBe(true);
      const anchorBuckets = new Set(initBody.anchors.map((a: { bucketId?: string }) => a.bucketId));
      for (const bucket of GENRE_BUCKETS) {
        expect(anchorBuckets.has(bucket.id)).toBe(true);
      }

      // 2. Neutral-only votes (unheard / unsure) keep coldStart true
      const neutralSave = await app.inject({
        method: 'PUT',
        url: '/api/personal/calibration',
        headers: { cookie },
        payload: {
          albumVotes: {
            'anchor:radiohead:ok-computer': {
              vote: 'unheard',
              artist: 'Radiohead',
              title: 'OK Computer',
              genres: ['Indie Rock']
            },
            'anchor:bjork:homogenic': {
              vote: 'unsure',
              artist: 'Björk',
              title: 'Homogenic',
              genres: ['Art Pop']
            }
          }
        }
      });
      expect(neutralSave.statusCode).toBe(200);
      expect(neutralSave.json().overview.profile.coldStart).toBe(true);

      // 3. Valid calibration flips coldStart to false, sanitizes unknown IDs, and excludes strong-evidence hard avoidance
      const saved = await app.inject({
        method: 'PUT',
        url: '/api/personal/calibration',
        headers: { cookie },
        payload: {
          preferredBuckets: ['pop', 'nonexistent_bucket'],
          preferredStyles: ['dream_pop', 'black_metal', 'invalid_style'],
          preferredSonicPoles: ['atmospheric', 'bogus_pole'],
          hardAvoidances: ['extreme_metal', 'invalid_rule'],
          albumVotes: {
            'anchor:beach-house:bloom': {
              vote: 'like',
              scope: 'sound',
              artist: 'Beach House',
              title: 'Bloom',
              genres: ['Dream Pop'],
              descriptors: ['lush', 'ethereal']
            }
          }
        }
      });
      expect(saved.statusCode).toBe(200);
      const savedBody = saved.json();
      expect(savedBody.config).toMatchObject({
        preferredBuckets: ['pop'],
        preferredStyles: ['dream_pop'],
        preferredSonicPoles: ['atmospheric'],
        hardAvoidances: ['extreme_metal']
      });
      expect(savedBody.overview.calibration).toMatchObject({
        preferredStyles: ['dream_pop'],
        hardAvoidances: ['extreme_metal']
      });
      expect(savedBody.overview.profile.coldStart).toBe(false);
      expect(savedBody.overview.profile.calibrationSummary).toMatchObject({
        configured: true,
        hardAvoidanceCount: 1,
        albumVoteCount: 1
      });
      expect(savedBody.overview.fitScores[dreamPop.id].score).toBeGreaterThan(
        savedBody.overview.fitScores[mediumMetal.id].score
      );

      const recsRes = await app.inject({
        method: 'POST',
        url: '/api/recommendations/generate',
        headers: { cookie },
        payload: {}
      });
      expect(recsRes.statusCode).toBe(200);
      const recIds = recsRes.json().items.map((item: { album: { id: string } }) => item.album.id);
      expect(recIds).toContain(dreamPop.id);
      expect(recIds).toContain(mediumMetal.id);
      expect(recIds).not.toContain(strongMetal.id);

      // 4. Invalid payload returns 400
      const invalid = await app.inject({
        method: 'PUT',
        url: '/api/personal/calibration',
        headers: { cookie },
        payload: {
          albumVotes: {
            bad: { vote: 'love', artist: 'X', title: 'Y' }
          }
        }
      });
      expect(invalid.statusCode).toBe(400);

      // 5. DELETE resets calibration cleanly
      const cleared = await app.inject({ method: 'DELETE', url: '/api/personal/calibration', headers: { cookie } });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().config.preferredStyles).toEqual([]);
      expect(cleared.json().overview.calibration).toBeNull();
      expect(cleared.json().overview.profile.coldStart).toBe(true);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
