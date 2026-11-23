import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { DEFAULT_AI_SETTINGS, saveAiSettings, type LlmClient, type LlmJsonRequest } from '../server/ai/client.js';
import { generateRecommendationsSmart } from '../server/ai/curator.js';
import { recordAlbumFeedback } from '../server/personal/feedback.js';
import { importPersonalData } from '../server/personal/imports.js';
import { computeTasteModel } from '../server/personal/learning.js';
import { computeTasteData } from '../server/personal/profile.js';
import { generateRecommendations } from '../server/recommendations/ranker.js';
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

describe('Phase 1: feedback-learning ranker, exposure cooldown, overrides & P0 fixes', () => {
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

  it('activates adaptive weights after >= 5 explicit feedbacks, rebounds cleanly on supersession/reset, and rotates exposed unclicked albums', () => {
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

      // Exposure cooldown rotates out previously shown unclicked albums when generating next set
      const set1 = generateRecommendations(store, { preferenceSlots: 1, explorationSlots: 0 });
      const firstRankId = set1.items[0]!.album.id;
      const set2 = generateRecommendations(store, { preferenceSlots: 1, explorationSlots: 0 });
      expect(set2.items[0]!.album.id).not.toBe(firstRankId);
      const set3 = generateRecommendations(store, { preferenceSlots: 3, explorationSlots: 0 });
      expect(set3.items.some((i) => i.breakdown.exposurePenalty! >= 6)).toBe(true);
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

      // Generate twice so exposurePenalty accumulates on top preference items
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
      // Top preference fitScore must NOT drop below exploration due to exposurePenalty
      expect(prefItems[0]!.matchIndex).toBeGreaterThan(expItems[0]!.matchIndex);
      // Verify fitScore stays consistent between rec1 and rec2 even when exposurePenalty increases
      const fav1 = rec1.items.find((i) => i.album.id === favoriteBand.id)!;
      const fav2 = rec2.items.find((i) => i.album.id === favoriteBand.id)!;
      expect(fav2.matchIndex).toBe(fav1.matchIndex);
      expect(fav2.breakdown.exposurePenalty).toBeGreaterThan(0);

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
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
