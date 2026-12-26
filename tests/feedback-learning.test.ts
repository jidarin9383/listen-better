import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { DEFAULT_AI_SETTINGS, saveAiSettings, type LlmClient, type LlmJsonRequest } from '../server/ai/client.js';
import { generateRecommendationsSmart, maintainWeeklyRecommendations } from '../server/ai/curator.js';
import { recordAlbumFeedback } from '../server/personal/feedback.js';
import { importPersonalData } from '../server/personal/imports.js';
import { computeTasteModel } from '../server/personal/learning.js';
import { buildCorroborationQueue, buildTasteProfile, computeTasteData, TASTE_CALIBRATION_KEY } from '../server/personal/profile.js';
import { generateRecommendations, getIsoWeekKey, listRecommendationSets, scoreEligibleCandidates } from '../server/recommendations/ranker.js';
import { albumId, decide, defaultSettings } from '../server/policy.js';
import { Runner } from '../server/runner.js';
import { Store } from '../server/store.js';
import type { AiConnectionCheck, Album, Playlist, Settings, SourceStatus, SyncPreview } from '../shared/types.js';

function makeAlbum(
  artist: string,
  title: string,
  genres: string[],
  descriptors: string[] = [],
  opts: { rym?: number; aoty?: number; daysOld?: number } = {}
): Album {
  const now = new Date().toISOString();
  const releaseDate = new Date(Date.now() - (opts.daysOld ?? 15) * 86400000).toISOString().slice(0, 10);
  const album: Album = {
    id: albumId(artist, title),
    artist,
    title,
    releaseDate,
    format: 'LP',
    genres,
    descriptors,
    excluded: false,
    sources: [
      {
        source: 'rym',
        score: opts.rym ?? 3.85,
        scale: 5,
        votes: 2200,
        url: `https://rateyourmusic.com/release/album/x/${albumId(artist, title)}/`,
        observedAt: now,
        status: 'ok',
        collectionMethod: 'browser-capture',
        descriptors
      },
      {
        source: 'aoty',
        score: opts.aoty ?? 84,
        scale: 100,
        votes: 1600,
        url: `https://www.albumoftheyear.org/album/1-${albumId(artist, title)}.php`,
        observedAt: now,
        status: 'ok',
        collectionMethod: 'browser-capture',
        descriptors
      }
    ]
  };
  album.decision = decide(album, defaultSettings, new Date().toISOString().slice(0, 10));
  return album;
}

describe('Phase 1: feedback-learning ranker, weekly recommendations, overrides & P0 fixes', () => {
  it('suppresses matching genres/descriptors/artists from negative feedback and respects reasonTags & manual avoidance overrides', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-feedback-learn-'));
    const store = new Store(dir);
    try {
      const seedLike = makeAlbum('Dreamy Band', 'Cloud Nine', ['Dream Pop'], ['lush', 'ethereal']);
      const dislikedMetal = makeAlbum('Noise Act 1', 'Harsh Wall', ['Sludge Metal'], ['abrasive', 'noisy']);
      const metalPeer = makeAlbum('Noise Act 2', 'Rust Beam', ['Sludge Metal'], ['heavy']);
      const harshSynth = makeAlbum('Harsh Synth', 'Blade', ['Synthpop'], ['abrasive', 'noisy']);
      const cleanDream = makeAlbum('Velvet Sky', 'Moonlight', ['Dream Pop'], ['lush', 'melodic']);
      const dislikedArtistFirst = makeAlbum('Solo Guy', 'First LP', ['Indie Folk'], ['warm']);
      const dislikedArtistSecond = makeAlbum('Solo Guy', 'Second LP', ['Indie Folk'], ['warm']);
      const unrelatedFolk = makeAlbum('Kind Folk', 'Meadow', ['Indie Folk'], ['warm']);

      store.saveAlbums([
        seedLike,
        dislikedMetal,
        metalPeer,
        harshSynth,
        cleanDream,
        dislikedArtistFirst,
        dislikedArtistSecond,
        unrelatedFolk
      ]);

      recordAlbumFeedback(store, seedLike, 'liked', 'liked', 'library-ui');
      // 1. Dislike with wrong_genre -> heavily penalizes Sludge Metal peers
      recordAlbumFeedback(store, dislikedMetal, 'disliked', 'disliked', 'library-ui', {
        reasonTags: ['wrong_genre']
      });

      const afterGenreDislike = generateRecommendations(store, { preferenceSlots: 6, explorationSlots: 0 });
      const metalPeerRec = afterGenreDislike.items.find((i) => i.album.id === metalPeer.id);
      const cleanDreamRec = afterGenreDislike.items.find((i) => i.album.id === cleanDream.id)!;
      // metalPeer gets negativePenalty >= 25 so it is kept out of preference slots!
      expect(metalPeerRec).toBeUndefined();
      expect(cleanDreamRec.slotType).toBe('preference');

      // 2. Dislike with too_harsh -> penalizes abrasive/noisy descriptors on Synthpop
      recordAlbumFeedback(store, makeAlbum('Disliked Harsh', 'Static', ['Industrial'], ['abrasive', 'noisy']), 'disliked', 'disliked', 'library-ui', {
        reasonTags: ['too_harsh']
      });
      const tasteHarsh = computeTasteData(store);
      expect(tasteHarsh.profile.avoidedDescriptors?.map((d) => d.name)).toEqual(expect.arrayContaining(['abrasive', 'noisy']));

      // 3. Dislike with dislike_artist -> penalizes Solo Guy's second LP without pushing unrelated Indie Folk into negative avoidance
      recordAlbumFeedback(store, dislikedArtistFirst, 'disliked', 'disliked', 'library-ui', {
        reasonTags: ['dislike_artist']
      });
      const afterArtistDislike = computeTasteData(store);
      expect(afterArtistDislike.profile.avoidedArtists?.some((a) => a.key === 'sologuy')).toBe(true);
      const recsArtist = generateRecommendations(store, { preferenceSlots: 6, explorationSlots: 0 });
      expect(recsArtist.items.some((i) => i.album.id === dislikedArtistSecond.id)).toBe(false);
      expect(recsArtist.items.some((i) => i.album.id === unrelatedFolk.id)).toBe(true);

      // 4. Manual override clears false-positive avoided genre and restores peer into recommendations
      const app = await createApp({ dataDir: dir, scheduler: false });
      try {
        const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'feedback-test-password' } });
        const cookie = setup.headers['set-cookie'] as string;
        const delRes = await app.inject({
          method: 'DELETE',
          url: '/api/personal/avoidances/genre/sludgemetal',
          headers: { cookie }
        });
        expect(delRes.statusCode).toBe(200);
        const restoredProfile = delRes.json().profile;
        expect(restoredProfile.avoidedGenres.some((g: { key: string }) => g.key === 'sludgemetal')).toBe(false);
      } finally {
        await app.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('activates adaptive weights after >= 5 explicit feedbacks, rebounds on reset, and preserves ranking after repeated generation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-adaptive-weights-'));
    const store = new Store(dir);
    try {
      const pool: Album[] = [];
      for (let i = 1; i <= 14; i++) {
        pool.push(makeAlbum(`Band ${i}`, `Album ${i}`, i <= 7 ? ['Shoegaze'] : ['Ambient'], i <= 7 ? ['dreamy'] : ['spacious'], { rym: 3.9 - i * 0.01 }));
      }
      store.saveAlbums(pool);

      // First 4 feedbacks -> below threshold (5), adaptive weights stay inactive
      for (let i = 0; i < 4; i++) {
        recordAlbumFeedback(store, pool[i]!, i < 2 ? 'liked' : 'disliked', i < 2 ? 'liked' : 'disliked');
      }
      const before5 = computeTasteModel(store);
      expect(before5.sampleCount).toBe(4);
      expect(before5.activeAdaptiveWeights).toBe(false);

      // 5th feedback activates online regularized weights and computes backtestHitRate
      recordAlbumFeedback(store, pool[4]!, 'liked', 'liked');
      const at5 = computeTasteModel(store);
      expect(at5.sampleCount).toBe(5);
      expect(at5.activeAdaptiveWeights).toBe(true);
      expect(at5.weights.wArtist).toBeGreaterThanOrEqual(0.5);
      expect(at5.weights.wArtist).toBeLessThanOrEqual(1.8);
      expect(at5.backtestHitRate).not.toBeNull();

      // Superseding the 5th feedback back to unheard drops sampleCount back to 4 (reversible)
      recordAlbumFeedback(store, pool[4]!, 'unheard');
      const reverted = computeTasteModel(store);
      expect(reverted.sampleCount).toBe(4);
      expect(reverted.activeAdaptiveWeights).toBe(false);

      // Re-add 5th feedback and test reset API / helper
      recordAlbumFeedback(store, pool[4]!, 'liked', 'liked');
      expect(computeTasteModel(store).activeAdaptiveWeights).toBe(true);

      // Generating a set alone does not change ranking.
      const set1 = generateRecommendations(store, { preferenceSlots: 1, explorationSlots: 0 });
      const firstRankId = set1.items[0]!.album.id;
      const set2 = generateRecommendations(store, { preferenceSlots: 1, explorationSlots: 0 });
      expect(set2.items[0]!.album.id).toBe(firstRankId);
      const set3 = generateRecommendations(store, { preferenceSlots: 3, explorationSlots: 0 });
      expect(set3.items.map((i) => i.breakdown.exposurePenalty)).toEqual([0, 0, 0]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sorts >35 eligible candidates by adaptive score before slicing for AI curator and blocks high-penalty items from preference', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-ai-window-'));
    const store = new Store(dir);
    try {
      const filler = Array.from({ length: 36 }, (_, idx) =>
        makeAlbum(`Filler Band ${idx}`, `Filler Album ${idx}`, ['Indie Rock'], ['guitar'])
      );
      const topTaste = makeAlbum('Slowdive', 'New Horizon', ['Shoegaze'], ['ethereal', 'lush'], { rym: 3.75, aoty: 81 });
      const hated = makeAlbum('Noise Brutal', 'Loud', ['Sludge Metal'], ['abrasive'], { rym: 3.9, aoty: 85 });

      // Put 36 filler albums FIRST so old slice(0, 30) would miss topTaste completely!
      store.saveAlbums([...filler, topTaste, hated]);
      importPersonalData(store, {
        source: 'netease',
        fileName: 'fav.txt',
        content: 'Slowdive - Alison'
      });
      recordAlbumFeedback(store, makeAlbum('Other Sludge', 'Clang', ['Sludge Metal'], ['abrasive']), 'disliked', 'disliked', 'library-ui', {
        reasonTags: ['wrong_genre', 'too_harsh']
      });
      saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true, model: 'test-model' });

      let seenCandidateIds: string[] = [];
      const mockAi: LlmClient = {
        async checkConnection(): Promise<AiConnectionCheck> {
          return { ok: true, message: 'ok', models: ['test-model'], checkedAt: new Date().toISOString() };
        },
        async completeJson<T>(req: LlmJsonRequest<T>): Promise<T> {
          if (req.system.includes('私人音乐品味顾问')) {
            return req.schema.parse({
              summary: '偏爱自赏与梦幻流行，排斥极端污泥金属。',
              sonicSignatures: ['ethereal', 'lush'],
              preferredGenres: ['Shoegaze'],
              avoidances: ['Sludge Metal'],
              explorationAngles: ['Dream Pop']
            });
          }
          const payload = JSON.parse(req.user) as { candidates: { albumId: string }[] };
          seenCandidateIds = payload.candidates.map((c) => c.albumId);
          return req.schema.parse({
            items: [
              { albumId: topTaste.id, slotType: 'preference', matchIndex: 95, confidence: 'high', reasons: ['契合 Slowdive'] },
              // Deliberately try to sneak hated album into preference -> guardrail must reject it!
              { albumId: hated.id, slotType: 'preference', matchIndex: 70, confidence: 'low', reasons: ['bad pick'] }
            ]
          });
        }
      };

      const recSet = await generateRecommendationsSmart(store, {}, mockAi);
      expect(seenCandidateIds.length).toBeLessThanOrEqual(35);
      expect(seenCandidateIds).toContain(topTaste.id);
      expect(recSet.items.map((i) => i.album.id)).toEqual([topTaste.id]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves retained albums inside MonthlyAiDraft during Runner auto_sync', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-runner-retained-'));
    const store = new Store(dir);
    try {
      const now = new Date();
      const month = new Intl.DateTimeFormat('en-US', {
        timeZone: defaultSettings.schedule.timezone,
        year: 'numeric',
        month: '2-digit'
      }).format(now).replace(/^(\d{2})\/(\d{4})$/, '$2-$1');
      // Better: match planner.ts exact month formatting
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: defaultSettings.schedule.timezone,
        year: 'numeric',
        month: '2-digit'
      }).formatToParts(now);
      const currentMonth = `${parts.find((p) => p.type === 'year')!.value}-${parts.find((p) => p.type === 'month')!.value}`;

      const retained = makeAlbum('Old Act', 'Kept Album', ['Indie']);
      retained.admittedMonth = currentMonth;
      retained.match = {
        id: 'ncm-old',
        originalId: 1,
        name: retained.title,
        artist: retained.artist,
        releaseDate: retained.releaseDate,
        tracks: [{ id: 'tr-old', originalId: 11, name: 'Old Track' }]
      };
      const fresh = makeAlbum('New Act', 'Fresh Album', ['Shoegaze']);

      store.saveAlbums([retained, fresh]);
      store.savePlaylist({
        month: currentMonth,
        id: 'pl-1',
        originalId: 500,
        name: `高分新专辑｜${currentMonth}`,
        url: 'https://music.163.com/#/playlist?id=500',
        albumIds: [retained.id],
        trackCount: 1,
        updatedAt: now.toISOString()
      });
      saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true, model: 'test-model' });

      const aiMock: LlmClient = {
        async checkConnection() {
          return { ok: true, message: 'ok', models: ['test-model'], checkedAt: new Date().toISOString() };
        },
        async completeJson<T>(req: LlmJsonRequest<T>): Promise<T> {
          if (req.system.includes('最终入单把关')) {
            return req.schema.parse({
              items: [{ albumId: fresh.id, decision: 'admit', reason: '风格统一适合入选' }]
            });
          }
          return req.schema.parse({
            description: '本月从温和吉他纹理出发，两张专辑在流畅旋律里彼此呼应，适合整段连续播放。'
          });
        }
      };

      const netease = {
        match: async (alb: Album) =>
          alb.id === fresh.id
            ? {
                id: 'ncm-fresh',
                originalId: 2,
                name: fresh.title,
                artist: fresh.artist,
                releaseDate: fresh.releaseDate,
                tracks: [{ id: 'tr-fresh', originalId: 22, name: 'Fresh Track' }]
              }
            : alb.match ?? null,
        sync: async (preview: SyncPreview, checkpoint: (p: Playlist) => void | Promise<void>) => {
          const pl: Playlist = {
            month: preview.month,
            id: 'pl-1',
            originalId: 500,
            name: preview.playlistName,
            url: 'https://music.163.com/#/playlist?id=500',
            albumIds: preview.albums.map((a) => a.id),
            trackCount: preview.trackCount,
            updatedAt: new Date().toISOString(),
            description: preview.description
          };
          await checkpoint(pl);
          return pl;
        }
      };

      const runner = new Runner(
        store,
        { refresh: async (_s: Settings, a: Album[], _p: (m: string) => void): Promise<{ albums: Album[]; statuses: SourceStatus[] }> => ({ albums: a, statuses: [] }) },
        netease,
        aiMock
      );

      runner.start('auto_sync');
      await runner.wait();

      const draft = JSON.parse(store.getValue('latest-monthly-ai-draft')!) as {
        admitted: { albumId: string; decision: string }[];
      };
      expect(draft.admitted).toEqual([
        expect.objectContaining({ albumId: retained.id, decision: 'retained' }),
        expect.objectContaining({ albumId: fresh.id, decision: 'admit' })
      ]);
      void month;
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('differentiates fit scores without saturation, avoids pref/explore inversion, sorts AI curator descending, and exposes fitScores', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-fit-score-'));
    const store = new Store(dir);
    try {
      const favoriteBand = makeAlbum('Slowdive', 'Starlight', ['Shoegaze', 'Dream Pop'], ['ethereal', 'lush'], { rym: 4.0, aoty: 88 });
      const genreBandA = makeAlbum('Genre Only A', 'Haze', ['Shoegaze', 'Dream Pop', 'Post-Punk', 'Indie Rock'], ['ethereal', 'lush'], { rym: 3.9, aoty: 85 });
      const genreBandB = makeAlbum('Genre Only B', 'Echo', ['Shoegaze'], ['melodic'], { rym: 3.75, aoty: 81 });
      const exploreAct = makeAlbum('Explore Techno', 'Pulse', ['Techno', 'IDM'], ['hypnotic'], { rym: 3.85, aoty: 84 });

      store.saveAlbums([favoriteBand, genreBandA, genreBandB, exploreAct]);
      importPersonalData(store, {
        source: 'netease',
        fileName: 'fav.txt',
        content: 'Slowdive - Alison\nSlowdive - Souvlaki Space Station'
      });
      recordAlbumFeedback(store, makeAlbum('Like Gaze', 'Velvet', ['Shoegaze', 'Dream Pop'], ['ethereal', 'lush']), 'liked', 'liked');

      // Repeat generation without applying any feedback.
      const rec1 = generateRecommendations(store, { preferenceSlots: 3, explorationSlots: 1 });
      const rec2 = generateRecommendations(store, { preferenceSlots: 3, explorationSlots: 1 });

      const prefItems = rec2.items.filter((i) => i.slotType === 'preference');
      const expItems = rec2.items.filter((i) => i.slotType === 'exploration');
      expect(prefItems.length).toBe(3);
      expect(expItems.length).toBe(1);

      // Preference items must be sorted descending by matchIndex and differentiate clearly
      for (let i = 1; i < prefItems.length; i++) {
        expect(prefItems[i - 1]!.matchIndex).toBeGreaterThanOrEqual(prefItems[i]!.matchIndex);
      }
      // The highest preference fit remains ahead of exploration.
      expect(prefItems[0]!.matchIndex).toBeGreaterThan(expItems[0]!.matchIndex);
      // Feature snapshots do not change fit or preference scores.
      const fav1 = rec1.items.find((i) => i.album.id === favoriteBand.id)!;
      const fav2 = rec2.items.find((i) => i.album.id === favoriteBand.id)!;
      expect(fav2.matchIndex).toBe(fav1.matchIndex);
      expect(fav2.breakdown.exposurePenalty).toBe(0);
      expect(fav2.breakdown.totalScore).toBe(fav1.breakdown.totalScore);

      // AI curator must sort returned items descending by calibrated matchIndex
      saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true, model: 'test-model' });
      const aiMock: LlmClient = {
        async checkConnection() {
          return { ok: true, message: 'ok', models: ['test-model'], checkedAt: new Date().toISOString() };
        },
        async completeJson<T>(req: LlmJsonRequest<T>): Promise<T> {
          if (req.system.includes('私人音乐品味顾问')) {
            return req.schema.parse({
              summary: '偏爱自赏与梦幻流行。',
              sonicSignatures: ['ethereal'],
              preferredGenres: ['Shoegaze'],
              avoidances: [],
              explorationAngles: ['IDM']
            });
          }
          // Return deliberately reversed order from LLM
          return req.schema.parse({
            items: [
              { albumId: genreBandB.id, slotType: 'preference', matchIndex: 70, confidence: 'medium', reasons: ['流派相近'] },
              { albumId: favoriteBand.id, slotType: 'preference', matchIndex: 96, confidence: 'high', reasons: ['常听艺人'] }
            ]
          });
        }
      };

      const aiSet = await generateRecommendationsSmart(store, { preferenceSlots: 3, explorationSlots: 1 }, aiMock);
      expect(aiSet.items.map((i) => i.album.id)).toEqual([favoriteBand.id, genreBandB.id]);
      expect(aiSet.items[0]!.matchIndex).toBeGreaterThan(aiSet.items[1]!.matchIndex);

      const app = await createApp({ dataDir: dir, scheduler: false });
      try {
        const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'fit-score-password' } });
        const cookie = setup.headers['set-cookie'] as string;
        const overviewRes = await app.inject({ url: '/api/personal/overview', headers: { cookie } });
        expect(overviewRes.statusCode).toBe(200);
        const overview = overviewRes.json();
        expect(overview.fitScores[favoriteBand.id].score).toBeGreaterThan(overview.fitScores[exploreAct.id].score);
      } finally {
        await app.close();
      }

      const maintained = await maintainWeeklyRecommendations(store, { preferenceSlots: 3, explorationSlots: 1 }, aiMock);
      expect(maintained.id).toBe(aiSet.id);
      expect(maintained.items).toEqual(aiSet.items);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it.each(['listened', 'liked', 'disliked', 'hard avoidance'] as const)(
  'keeps weekly order and AI fields after %s, fills only the gap, and starts a fresh set on local Monday',
  async (removal) => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-weekly-'));
    const store = new Store(dir);
    try {
      const now = new Date('2026-12-27T15:00:00Z');
      const nextWeek = new Date('2026-12-27T16:00:00Z');
      expect(getIsoWeekKey(now, 'Asia/Taipei')).toBe('2026-W52');
      expect(getIsoWeekKey(nextWeek, 'Asia/Taipei')).toBe('2026-W53');
      expect(getIsoWeekKey(new Date('2027-01-01T12:00:00Z'), 'Asia/Taipei')).toBe('2026-W53');
      const albums = Array.from({ length: 4 }, (_, i) => {
        const album = makeAlbum(`Artist ${i}`, `Album ${i}`, ['Indie Rock']);
        return { ...album, releaseDate: '2026-12-17', sources: album.sources.map((source) => ({ ...source, observedAt: now.toISOString() })) };
      });
      store.saveAlbums(albums);
      const client = { checkConnection: vi.fn(), completeJson: vi.fn() };
      const options = { preferenceSlots: 2, explorationSlots: 0, now };
      const [first, concurrent] = await Promise.all([
        maintainWeeklyRecommendations(store, options, client),
        maintainWeeklyRecommendations(store, options, client)
      ]);
      expect(concurrent.id).toBe(first.id);
      expect(first.items).toHaveLength(2);
      const [removed, kept] = first.items;
      const customized = { ...kept!, rank: 1, slotType: 'exploration', matchIndex: 99, reasons: ['AI reason'] };
      const seeded = { ...first, engine: 'ai', items: [customized, { ...removed!, rank: 2 }] };
      store.database.prepare('UPDATE recommendation_sets SET payload_json = ? WHERE id = ?').run(JSON.stringify(seeded), first.id);
      const impressions = () => store.database.prepare('SELECT * FROM recommendation_impressions ORDER BY rowid').all();
      const snapshot = impressions();
      expect((await maintainWeeklyRecommendations(store, options, client)).items).toEqual(seeded.items);

      if (removal === 'hard avoidance') {
        store.saveAlbums(albums.map((album) => album.id === removed!.album.id
          ? {
            ...album,
            sources: album.sources.map((source) => ({
              ...source, rawGenres: ['Black Metal'], genreEvidenceLevel: 'album' as const
            }))
          }
          : album));
        store.setValue(TASTE_CALIBRATION_KEY, JSON.stringify({
          version: 'v1', updatedAt: now.toISOString(), hardAvoidances: ['extreme_metal']
        }));
      } else {
        recordAlbumFeedback(store, removed!.album, removal);
      }
      const maintained = await maintainWeeklyRecommendations(store, options, client);
      expect(maintained.id).toBe(first.id);
      expect(maintained.items).toHaveLength(2);
      expect(maintained.items[0]).toEqual(customized);
      expect(maintained.items[1]!.rank).toBe(2);
      expect(maintained.items.map(({ album }) => album.id)).not.toContain(removed!.album.id);
      expect(listRecommendationSets(store)).toHaveLength(1);
      const afterMaintainedImpressions = impressions() as Array<{ album_id: string }>;
      expect(afterMaintainedImpressions.slice(0, snapshot.length)).toEqual(snapshot);
      expect(afterMaintainedImpressions).toHaveLength(snapshot.length + 1);
      expect(afterMaintainedImpressions.at(-1)!.album_id).toBe(maintained.items[1]!.album.id);
      expect(afterMaintainedImpressions.filter((row) => row.album_id === kept!.album.id)).toHaveLength(1);
      expect((await maintainWeeklyRecommendations(store, options, client)).items).toEqual(maintained.items);
      expect(impressions()).toHaveLength(snapshot.length + 1);
      expect(client.completeJson).not.toHaveBeenCalled();

      store.database.prepare(`
        INSERT INTO telegram_deliveries (id, album_id, chat_id, kind, delivered_at)
        VALUES ('prior', ?, 'chat', 'instant_pick', ?)
      `).run(kept!.album.id, '2026-12-27T15:59:59.999Z');
      const next = await maintainWeeklyRecommendations(store, { ...options, now: nextWeek }, client);
      expect(next.id).not.toBe(first.id);
      expect(next.items).toHaveLength(2);
      expect(next.items.map(({ album }) => album.id)).not.toContain(kept!.album.id);
      expect(listRecommendationSets(store)).toHaveLength(2);
      expect(impressions()).toHaveLength(snapshot.length + 3);

      const fallback = await maintainWeeklyRecommendations(store, {
        ...options, preferenceSlots: 3, forceRegenerate: true, now: new Date(nextWeek.getTime() + 1)
      }, client);
      expect(fallback.items.map(({ album }) => album.id)).toContain(kept!.album.id);
      expect(fallback.items).toHaveLength(3);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

it('keeps an exhausted weekly set stable across a month boundary within the same ISO week', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-weekly-exhausted-'));
  const store = new Store(dir);
  try {
    const now = new Date('2026-12-31T15:59:59Z');
    const nextMonth = new Date('2026-12-31T16:00:00Z');
    expect(getIsoWeekKey(now, 'Asia/Taipei')).toBe('2026-W53');
    expect(getIsoWeekKey(nextMonth, 'Asia/Taipei')).toBe('2026-W53');
    const album = makeAlbum('Exhausted Artist', 'Only Candidate', ['Indie Rock']);
    store.saveAlbums([{
      ...album,
      releaseDate: '2026-12-17',
      sources: album.sources.map((source) => ({ ...source, observedAt: now.toISOString() }))
    }]);
    const client = { checkConnection: vi.fn(), completeJson: vi.fn() };
    const options = { preferenceSlots: 1, explorationSlots: 0, now };
    const first = await maintainWeeklyRecommendations(store, options, client);
    expect(first.items).toHaveLength(1);
    recordAlbumFeedback(store, album, 'listened');
    const cleared = await maintainWeeklyRecommendations(store, options, client);
    expect(cleared.id).toBe(first.id);
    expect(cleared.items).toEqual([]);
    const repeated = await maintainWeeklyRecommendations(store, { ...options, now: nextMonth }, client);
    expect(repeated.id).toBe(first.id);
    expect(listRecommendationSets(store)).toHaveLength(1);
    expect(client.completeJson).not.toHaveBeenCalled();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps a same-week recommendation set empty when the AI puts every eligible album on hold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-weekly-hold-'));
  const store = new Store(dir);
  try {
    const album = makeAlbum('Slowdive', 'Starlight', ['Shoegaze', 'Dream Pop']);
    store.saveAlbums([album]);
    importPersonalData(store, {
      source: 'netease', fileName: 'fav.txt', content: 'Slowdive - Alison\nSlowdive - Souvlaki Space Station'
    });
    recordAlbumFeedback(store, makeAlbum('Like Gaze', 'Velvet', ['Shoegaze']), 'liked', 'liked');
    saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true, model: 'test-model' });
    const llmCall = vi.fn();
    const client: LlmClient = {
      checkConnection: vi.fn(),
      async completeJson<T>(req: LlmJsonRequest<T>): Promise<T> {
        llmCall();
        return req.schema.parse(req.system.includes('私人音乐品味顾问')
          ? {
              summary: 'Prefers shoegaze and dream pop.', sonicSignatures: ['ethereal'],
              preferredGenres: ['Shoegaze'], avoidances: [], explorationAngles: ['IDM']
            }
          : { items: [{ albumId: album.id, slotType: 'hold', matchIndex: 50, confidence: 'high', reasons: ['Hold'] }] });
      }
    };
    const options = { now: new Date(), preferenceSlots: 1, explorationSlots: 0 };

    const initial = await maintainWeeklyRecommendations(store, options, client);
    expect(initial).toMatchObject({ engine: 'ai', eligibleCount: 1, items: [] });
    llmCall.mockClear();

    const maintained = await maintainWeeklyRecommendations(store, options, client);
    expect(maintained).toMatchObject({ id: initial.id, eligibleCount: 1, items: [] });
    expect(listRecommendationSets(store)).toHaveLength(1);
    expect(llmCall).not.toHaveBeenCalled();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('uses settings.lookbackDays in ranker and profile for 120-day-old browser-capture albums', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-lookback-180-'));
  const store = new Store(dir);
  try {
    const now = new Date('2026-12-27T08:00:00Z');
    const oldMs = now.getTime() - 120 * 86_400_000;
    const oldIso = new Date(oldMs).toISOString();
    const oldDate = oldIso.slice(0, 10);
    const oldSelected = makeAlbum('Lookback Selected', '120 Days Old', ['Dream Pop'], ['lush'], { daysOld: 120 });
    oldSelected.releaseDate = oldDate;
    oldSelected.sources = oldSelected.sources.map((s) => ({ ...s, observedAt: oldIso }));
    const oldPending = makeAlbum('Lookback Pending', 'Needs Corroboration', ['Ambient'], [], { daysOld: 120 });
    oldPending.releaseDate = oldDate;
    oldPending.sources = [{ ...oldPending.sources[0]!, observedAt: oldIso, score: 3.6, votes: 150 }];

    store.saveSettings({ ...defaultSettings, lookbackDays: 180, allowSingleSourceAcclaim: false });
    store.saveAlbums([oldSelected, oldPending]);

    const taste = computeTasteData(store, now);
    expect(buildTasteProfile(store, now).coverage.eligibleCandidates).toBe(1);
    expect(scoreEligibleCandidates(store, taste, now).map((c) => c.album.id)).toEqual([oldSelected.id]);
    expect(generateRecommendations(store, { now, preferenceSlots: 3, explorationSlots: 0 }).items.map((i) => i.album.id)).toEqual([oldSelected.id]);
    expect(buildCorroborationQueue(store, now).map((i) => i.album.id)).toEqual([oldPending.id]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
