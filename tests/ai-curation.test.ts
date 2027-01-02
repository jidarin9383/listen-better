import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { DefaultLlmClient, extractJsonText, GEMINI_DEFAULT_BASE_URL, saveAiSettings, DEFAULT_AI_SETTINGS, type GeminiClientFactory, type LlmClient, type LlmJsonRequest } from '../server/ai/client.js';
import { buildMonthlyAiDraft, curateMonthlyPlaylistAlbums, generateAiPlaylistDescription } from '../server/ai/playlist.js';
import { computeAlbumEvidenceHash, computeSonicExtractionHash, generateAlbumAiReview, readAiReviewsMap, ReviewQueue } from '../server/ai/reviews.js';
import { createApp } from '../server/app.js';
import { NeteaseClient, type CommandRunner } from '../server/netease.js';
import { Runner } from '../server/runner.js';
import { importPersonalData } from '../server/personal/imports.js';
import { albumId, decide, defaultSettings } from '../server/policy.js';
import { generateRecommendationsSmart, getOrCreateTastePersona } from '../server/ai/curator.js';
import { computeTasteData, TASTE_CALIBRATION_KEY } from '../server/personal/profile.js';
import { generateRecommendations, scoreEligibleCandidates } from '../server/recommendations/ranker.js';
import { resolveAlbumVocabEvidence } from '../shared/taste-vocab.js';
import type { TasteCalibrationConfig } from '../shared/personal.js';
import { Store } from '../server/store.js';
import { getEffectiveAlbumDescriptors, hasAlbumReviewEvidence, normalizeLongReview, parseLongReviewBlocks } from '../shared/review-evidence.js';
import type { AiConnectionCheck, AiSettings, Album } from '../shared/types.js';

function makeAlbum(
  artist: string,
  title: string,
  genres: string[],
  opts: {
    rymScore?: number;
    aotyScore?: number;
    aotyCritic?: number;
    p4kScore?: number;
    bnm?: boolean;
    detailCaptured?: boolean;
    admittedMonth?: string;
    descriptors?: string[];
  } = {}
): Album {
  const now = new Date().toISOString();
  const releaseDate = new Date(Date.now() - 20 * 86400000).toISOString().slice(0, 10);
  const sources: Album['sources'] = [
    {
      source: 'rym',
      score: opts.rymScore ?? 3.85,
      scale: 5,
      votes: 2400,
      url: `https://rateyourmusic.com/release/album/x/${albumId(artist, title)}/`,
      observedAt: now,
      status: 'ok',
      collectionMethod: 'browser-capture',
      ...(opts.detailCaptured ? { detailCaptured: true } : {}),
      ...(opts.descriptors ? { descriptors: [...opts.descriptors] } : {})
    },
    {
      source: 'aoty',
      score: opts.aotyScore ?? 84,
      scale: 100,
      votes: 1800,
      url: `https://www.albumoftheyear.org/album/1-${albumId(artist, title)}.php`,
      observedAt: now,
      status: 'ok',
      collectionMethod: 'browser-capture',
      ...(opts.aotyCritic !== undefined ? { criticScore: opts.aotyCritic, criticVotes: 10 } : {}),
      ...(opts.detailCaptured ? { detailCaptured: true } : {})
    }
  ];
  if (opts.p4kScore !== undefined) {
    sources.push({
      source: 'pitchfork',
      score: opts.p4kScore,
      scale: 10,
      votes: null,
      bestNewMusic: Boolean(opts.bnm),
      url: `https://pitchfork.com/reviews/albums/${albumId(artist, title)}/`,
      observedAt: now,
      status: 'ok',
      collectionMethod: 'browser-capture',
      ...(opts.detailCaptured ? { detailCaptured: true, editorialSummary: 'Shimmery textures meet crisp melodies.' } : {})
    });
  }
  const album: Album = {
    id: albumId(artist, title),
    artist,
    title,
    releaseDate,
    format: 'LP',
    genres,
    ...(opts.descriptors ? { descriptors: [...opts.descriptors] } : {}),
    ...(opts.admittedMonth ? { admittedMonth: opts.admittedMonth } : {}),
    sources,
    excluded: false
  };
  album.decision = decide(album, defaultSettings, new Date().toISOString().slice(0, 10));
  return album;
}

describe('Ollama / AI configuration, audience+critic reviews, taste curator, and extension detail backfill', () => {
  it('reuses a saved key only for the same provider and normalized endpoint', async () => {
    const checkConnection = vi.fn<LlmClient['checkConnection']>(async () => ({
      ok: true, message: 'Fixture', models: [], checkedAt: new Date().toISOString()
    }));
    const ai: LlmClient = { checkConnection, completeJson: async () => { throw new Error('Unexpected generation'); } };
    const dir = mkdtempSync(join(tmpdir(), 'relay-ai-key-scope-'));
    const app = await createApp({ dataDir: dir, scheduler: false, ai });
    const gemini = { ...DEFAULT_AI_SETTINGS, provider: 'gemini', baseUrl: GEMINI_DEFAULT_BASE_URL };
    const fixtureKey = 'synthetic-fixture-key';
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'fixture-admin-password' } });
      const headers = { cookie: setup.headers['set-cookie'] as string };
      const save = (payload: object) => app.inject({ method: 'PUT', url: '/api/ai', headers, payload });
      const probe = async (payload: object, expectedKey: string | null) => {
        const response = await app.inject({ method: 'POST', url: '/api/ai/check', headers, payload });
        expect(response.statusCode).toBe(200);
        expect(checkConnection).toHaveBeenLastCalledWith(expect.any(Object), expectedKey);
      };

      expect((await save({ ...gemini, apiKey: fixtureKey })).json().settings.hasApiKey).toBe(true);
      expect((await save({ ...gemini, model: 'another-model', baseUrl: `${gemini.baseUrl}/v1beta` })).json().settings.hasApiKey).toBe(true);
      await probe({ baseUrl: `${gemini.baseUrl}/v1beta/` }, fixtureKey);
      await probe({ baseUrl: 'https://alternate.example' }, null);
      await probe({ provider: 'openai_compatible' }, null);
      await probe({ clearApiKey: true }, null);
      await probe({ baseUrl: 'https://alternate.example', apiKey: 'replacement-fixture-key' }, 'replacement-fixture-key');
      expect((await save({ ...gemini, baseUrl: 'https://alternate.example' })).json().settings.hasApiKey).toBe(false);
      await probe({}, null);
      expect((await save({ ...gemini, apiKey: fixtureKey })).json().settings.hasApiKey).toBe(true);
      expect((await save({ ...gemini, provider: 'openai_compatible' })).json().settings.hasApiKey).toBe(false);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('discovers Ollama /api/tags models, strips <think> blocks, and masks API keys in /api/ai', async () => {
    const mockFetch = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s === 'http://198.51.100.10:11434/api/tags') {
        return new Response(
          JSON.stringify({ models: [{ name: 'qwen2.5:14b' }, { name: 'deepseek-r1:8b' }] }),
          { status: 200 }
        );
      }
      if (s === 'http://198.51.100.10:11434/v1/chat/completions') {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: '<think>Internal reasoning here</think>\n```json\n{"shortReview":"冷峻合成器与梦幻吉他交织。","longReview":"第一段：声景质感细腻。\\n\\n第二段：媒体与大众高度一致。\\n\\n第三段：建议夜间整张听。"}\n```'
                }
              }
            ]
          }),
          { status: 200 }
        );
      }
      throw new Error(`Unexpected URL: ${s}`);
    });

    const llm = new DefaultLlmClient(mockFetch as unknown as typeof fetch);
    const dir = mkdtempSync(join(tmpdir(), 'relay-ai-settings-'));
    const app = await createApp({ dataDir: dir, scheduler: false, ai: llm });
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'ai-settings-password' } });
      const cookie = setup.headers['set-cookie'] as string;

      // Root Ollama URL normalizes cleanly to /v1 and never echoes API key
      const saveRes = await app.inject({
        method: 'PUT',
        url: '/api/ai',
        headers: { cookie },
        payload: {
          enabled: true,
          provider: 'ollama',
          baseUrl: 'http://198.51.100.10:11434',
          model: 'qwen2.5:14b',
          apiKey: 'secret-token-should-not-echo',
          autoReviewSelected: false,
          timeoutMs: 30000
        }
      });
      expect(saveRes.statusCode).toBe(200);
      expect(saveRes.json().settings).toMatchObject({
        enabled: true,
        provider: 'ollama',
        baseUrl: 'http://198.51.100.10:11434/v1',
        model: 'qwen2.5:14b',
        hasApiKey: true
      });
      expect(JSON.stringify(saveRes.json())).not.toContain('secret-token-should-not-echo');

      const checkRes = await app.inject({
        method: 'POST',
        url: '/api/ai/check',
        headers: { cookie },
        payload: { provider: 'ollama', baseUrl: 'http://198.51.100.10:11434', model: 'qwen2.5:14b' }
      });
      expect(checkRes.statusCode).toBe(200);
      expect(checkRes.json()).toMatchObject({
        ok: true,
        models: ['qwen2.5:14b', 'deepseek-r1:8b']
      });

      expect(extractJsonText('<think>x</think>{"a":1}')).toBe('{"a":1}');

      // Clear API key
      const clearRes = await app.inject({
        method: 'PUT',
        url: '/api/ai',
        headers: { cookie },
        payload: {
          enabled: true,
          provider: 'ollama',
          baseUrl: 'http://198.51.100.10:11434/v1',
          model: 'qwen2.5:14b',
          clearApiKey: true
        }
      });
      expect(clearRes.json().settings.hasApiKey).toBe(false);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses scores-only fabrication, purges legacy scores_only rows on startup, and caches full evidence-backed reviews', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-ai-reviews-'));
    const alb = makeAlbum('Soft Halo', 'Glass Garden', ['Dream Pop'], {
      aotyCritic: 89,
      p4kScore: 8.4,
      bnm: true,
      detailCaptured: false
    });
    const seed = new Store(dir);
    seed.saveAlbums([alb]);
    seed.database
      .prepare(
        `INSERT INTO album_reviews_ai(
          album_id, evidence_hash, evidence_level, short_review, long_review,
          audience_summary, critic_summary, model, generated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        alb.id,
        'legacy-hash',
        'scores_only',
        '旧版凭评分猜写的短评',
        '旧版凭评分猜写的长评内容，用于验证启动时清理机制。',
        null,
        null,
        'qwen2.5:7b',
        new Date().toISOString()
      );
    seed.close();

    let callCount = 0;
    let lastSystemPrompt = '';
    const mockAi: LlmClient = {
      async checkConnection(): Promise<AiConnectionCheck> {
        return { ok: true, message: 'ok', models: ['qwen3.6:35b-a3b-mxfp8'], checkedAt: new Date().toISOString() };
      },
      async completeJson<T>(req: LlmJsonRequest<T>): Promise<T> {
        callCount++;
        lastSystemPrompt = req.system;
        return req.schema.parse({
          shortReview: '雾面吉他墙包裹下的冷调合成器叙事，张力内敛。',
          longReview:
            '【声音质地】混响吉他与合成器形成绵密雾面。\n\n【口碑拆解】媒体与乐迷一致推崇其音色统一性。',
          audienceSummary: 'RYM 与 AOTY 听众普遍认可其声景完成度。',
          criticSummary: '媒体高度推崇其声音统一性与制作细腻度。'
        });
      }
    };

    const app = await createApp({ dataDir: dir, scheduler: false, ai: mockAi });
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'ai-review-password' } });
      const cookie = setup.headers['set-cookie'] as string;

      // Legacy scores_only review was purged on startup
      const albumsBefore = await app.inject({ url: '/api/albums', headers: { cookie } });
      expect(albumsBefore.statusCode).toBe(200);
      expect(albumsBefore.json()[0].aiReview).toBeNull();

      await app.inject({
        method: 'PUT',
        url: '/api/ai',
        headers: { cookie },
        payload: {
          enabled: true,
          provider: 'ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:7b',
          autoReviewSelected: false
        }
      });

      // 1. Without original-page evidence, single & batch generation strictly refuse to fabricate
      const blocked = await app.inject({ method: 'POST', url: `/api/albums/${alb.id}/review`, headers: { cookie }, payload: {} });
      expect(blocked.statusCode).toBe(400);
      expect(blocked.json().error).toContain('暂无原页乐评素材');
      expect(callCount).toBe(0);

      const batchBlocked = await app.inject({ method: 'POST', url: '/api/ai/reviews/generate-selected', headers: { cookie }, payload: {} });
      expect(batchBlocked.statusCode).toBe(200);
      expect(batchBlocked.json()).toEqual({ queuedCount: 0, totalSelected: 1, eligibleCount: 0, skippedNoEvidenceCount: 1 });
      expect(callCount).toBe(0);

      // 2. Detail page evidence arrives via extension capture -> allowed & strictly evidence-grounded
      const token = (await app.inject({ method: 'POST', url: '/api/extension/token', headers: { cookie } })).json().token as string;
      const aotyDetailHtml = `
        <div class="artist">Soft Halo</div>
        <div class="albumTitle">Glass Garden</div>
        <div class="albumCriticScoreBox"><div class="albumCriticScore">89</div><div class="text numReviews">Based on <strong>12</strong> reviews</div></div>
        <div class="albumUserScore">84</div><div class="userScoreBox">Based on 1,800 ratings</div>
        <div class="detailRow">${alb.releaseDate} / release date</div><div class="detailRow">LP / format</div>
        <div id="critic-reviews"><div class="albumReviewRow"><div class="albumReviewPublication">The Quietus</div><div class="albumReviewRating">90</div><div class="albumReviewText">Luminous shoegaze textures.</div></div></div>
      `;
      const capRes = await app.inject({
        method: 'POST',
        url: '/api/ext/capture',
        headers: { authorization: `Bearer ${token}` },
        payload: { url: alb.sources[1]!.url, html: aotyDetailHtml }
      });
      expect(capRes.statusCode).toBe(200);

      const generated = await app.inject({ method: 'POST', url: `/api/albums/${alb.id}/review`, headers: { cookie }, payload: {} });
      expect(generated.statusCode).toBe(200);
      expect(generated.json().review.evidenceLevel).toBe('full');
      expect(callCount).toBe(1);
      expect(lastSystemPrompt).toContain('绝对禁止脑补与调用外部印象');
      expect(lastSystemPrompt).toContain('直接省略该小节');
      expect(lastSystemPrompt).not.toContain('结合你对艺人及所列流派的真实音乐美学认知');

      // 3. Repeated request with unchanged evidence hits SQLite cache
      const cached = await app.inject({ method: 'POST', url: `/api/albums/${alb.id}/review`, headers: { cookie }, payload: {} });
      expect(cached.statusCode).toBe(200);
      expect(callCount).toBe(1);

      // 4. Additional detail evidence from another source invalidates hash and regenerates cleanly
      const pitchforkDetailHtml = `
        <html><head><meta name="description" content="Sharp nocturnal synthesizers frame every hook." /></head>
        <body><article><p>Across nine focused tracks, Soft Halo trades haze for crystalline pulse and stark vocal poise.</p></article></body></html>
      `;
      const seed2 = new Store(dir);
      const latestAlb = seed2.albums()[0]!;
      const p4kObs = latestAlb.sources.find((s) => s.source === 'pitchfork')!;
      p4kObs.editorialSummary = 'Sharp nocturnal synthesizers frame every hook.';
      p4kObs.detailCaptured = true;
      seed2.saveAlbums([latestAlb]);
      seed2.close();
      void pitchforkDetailHtml;

      const regenerated = await app.inject({ method: 'POST', url: `/api/albums/${alb.id}/review`, headers: { cookie }, payload: {} });
      expect(regenerated.statusCode).toBe(200);
      expect(regenerated.json().review.evidenceLevel).toBe('full');
      expect(callCount).toBe(2);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses AI TastePersona + Curator Agent to avoid stuffing incompatible genres, filters hallucinated IDs, and falls back gracefully on errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-ai-curator-'));
    const dreamPopAlb = makeAlbum('Lush Echo', 'Velvet Morning', ['Dream Pop', 'Shoegaze']);
    const exploreAlb = makeAlbum('Ambient Drift', 'Polar Light', ['Ambient', 'Electronic']);
    const noiseMetalAlb = makeAlbum('Iron Brutality', 'Mangle', ['Sludge Metal', 'Noise Rock']);

    const seed = new Store(dir);
    seed.saveAlbums([dreamPopAlb, exploreAlb, noiseMetalAlb]);
    // Import Spotify favorites WITHOUT genre columns (simulating real TuneMyMusic CSV!)
    importPersonalData(seed, {
      source: 'spotify',
      fileName: 'My_Spotify.csv',
      content: 'Track name,Artist name,Album,Playlist name,Type\n"Sugar Hiccup","Cocteau Twins","Head over Heels","Favorite Songs","Favorite"\n"Alison","Slowdive","Souvlaki","Favorite Songs","Favorite"'
    });
    seed.close();

    let shouldFail = false;
    const mockAi: LlmClient = {
      async checkConnection(): Promise<AiConnectionCheck> {
        return { ok: true, message: 'ok', models: ['qwen2.5:7b'], checkedAt: new Date().toISOString() };
      },
      async completeJson<T>(req: LlmJsonRequest<T>): Promise<T> {
        if (shouldFail) throw new Error('Ollama timeout');
        if (req.system.includes('私人音乐品味顾问')) {
          return req.schema.parse({
            summary: '长期偏爱以 Cocteau Twins、Slowdive 为代表的梦幻流行与自赏摇滚，重视空灵人声与混响氛围。',
            sonicSignatures: ['空灵混响吉他', '柔和梦幻人声', '氛围层叠'],
            preferredGenres: ['Dream Pop', 'Shoegaze', 'Ambient'],
            avoidances: ['Sludge Metal', '极端噪音金属'],
            explorationAngles: ['Atmosphere / Ambient Electronic']
          });
        }
        return req.schema.parse({
          items: [
            {
              albumId: dreamPopAlb.id,
              slotType: 'preference',
              matchIndex: 92,
              confidence: 'high',
              reasons: ['契合你常听的 Cocteau Twins 与 Slowdive 的梦幻吉他质感']
            },
            {
              albumId: noiseMetalAlb.id,
              slotType: 'hold',
              matchIndex: 12,
              confidence: 'high',
              reasons: ['极端污泥金属与你的梦幻氛围听感相悖，不硬塞推荐']
            },
            {
              albumId: exploreAlb.id,
              slotType: 'exploration',
              matchIndex: 74,
              confidence: 'medium',
              reasons: ['在氛围电子方向为你延伸相近的空灵空间感']
            },
            {
              albumId: 'hallucinated-nonexistent-id',
              slotType: 'preference',
              matchIndex: 99,
              confidence: 'high',
              reasons: ['should be filtered out']
            }
          ]
        });
      }
    };

    const app = await createApp({ dataDir: dir, scheduler: false, ai: mockAi });
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'curator-test-password' } });
      const cookie = setup.headers['set-cookie'] as string;

      await app.inject({
        method: 'PUT',
        url: '/api/ai',
        headers: { cookie },
        payload: {
          enabled: true,
          provider: 'ollama',
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:7b',
          autoReviewSelected: false
        }
      });

      const genRes = await app.inject({
        method: 'POST',
        url: '/api/recommendations/generate',
        headers: { cookie },
        payload: { preferenceSlots: 7, explorationSlots: 3 }
      });
      expect(genRes.statusCode).toBe(200);
      const recSet = genRes.json();
      expect(recSet.engine).toBe('ai');
      expect(recSet.persona.preferredGenres).toContain('Dream Pop');
      // Only Dream Pop (preference) + Ambient (exploration); Sludge Metal held back; hallucinated ID dropped
      expect(recSet.items.map((i: { album: { id: string } }) => i.album.id)).toEqual([dreamPopAlb.id, exploreAlb.id]);
      expect(recSet.items[0].slotType).toBe('preference');
      expect(recSet.items[1].slotType).toBe('exploration');

      const overview = (await app.inject({ url: '/api/personal/overview', headers: { cookie } })).json();
      expect(overview.aiEnabled).toBe(true);
      expect(overview.persona.summary).toContain('Cocteau Twins');

      // Simulate Ollama failure -> falls back cleanly to heuristic engine with explicit note
      shouldFail = true;
      const fallbackRes = await app.inject({
        method: 'POST',
        url: '/api/recommendations/generate',
        headers: { cookie },
        payload: {}
      });
      expect(fallbackRes.statusCode).toBe(200);
      expect(fallbackRes.json().engine).toBe('heuristic');
      expect(fallbackRes.json().notes[0]).toContain('AI 策展模型暂不可用');
      expect(fallbackRes.json().items.length).toBe(3);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prioritizes zero-evidence selected albums breadth-first (AOTY -> RYM) in /api/ext/config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-ext-backfill-'));
    const unadmittedSelected = makeAlbum('Act One', 'Priority LP', ['Rock'], { detailCaptured: false });
    const admittedSelected = makeAlbum('Act Two', 'Already In Playlist', ['Rock'], { detailCaptured: false, admittedMonth: '2026-11' });
    const alreadyDetailed = makeAlbum('Act Three', 'Detailed LP', ['Rock'], { detailCaptured: true });
    const hasP4kSnippetFromChart = makeAlbum('Act Four', 'Has Summary LP', ['Rock'], { p4kScore: 8.2, detailCaptured: false });
    hasP4kSnippetFromChart.sources[2]!.editorialSummary = 'Chart dek already captured.';
    unadmittedSelected.sources.push({
      source: 'pitchfork',
      score: null,
      scale: 10,
      votes: null,
      url: 'https://pitchfork.com/search/?q=Act+One',
      observedAt: new Date().toISOString(),
      status: 'missing'
    });

    const seed = new Store(dir);
    seed.saveAlbums([admittedSelected, unadmittedSelected, alreadyDetailed, hasP4kSnippetFromChart]);
    seed.close();

    const app = await createApp({ dataDir: dir, scheduler: false });
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'backfill-test-password' } });
      const cookie = setup.headers['set-cookie'] as string;
      const token = (await app.inject({ method: 'POST', url: '/api/extension/token', headers: { cookie } })).json().token as string;

      const cfgDefault = (await app.inject({ url: '/api/ext/config', headers: { authorization: `Bearer ${token}` } })).json();
      expect(cfgDefault.detailBackfill).toBeUndefined();

      // Disable detailBackfill -> omits detailBackfill field cleanly
      await app.inject({
        method: 'PUT',
        url: '/api/extension/refresh',
        headers: { cookie },
        payload: {
          enabled: true,
          hour: 10,
          targets: ['https://rateyourmusic.com/charts/top/album/{year}/1/'],
          detailBackfill: false
        }
      });
      const cfgOff = (await app.inject({ url: '/api/ext/config', headers: { authorization: `Bearer ${token}` } })).json();
      expect(cfgOff.detailBackfill).toBeUndefined();

      // Enable detailBackfill with batchSize = 2: picks 1 primary AOTY URL per zero-evidence album (covering BOTH albums)
      const putRes = await app.inject({
        method: 'PUT',
        url: '/api/extension/refresh',
        headers: { cookie },
        payload: {
          enabled: true,
          hour: 10,
          targets: ['https://rateyourmusic.com/charts/top/album/{year}/1/'],
          detailBackfill: true,
          detailBatchSize: 2
        }
      });
      expect(putRes.statusCode).toBe(200);
      expect(putRes.json().pendingDetailCount).toBe(6);

      const cfgBatch2 = (await app.inject({ url: '/api/ext/config', headers: { authorization: `Bearer ${token}` } })).json();
      expect(cfgBatch2.detailBackfill).toMatchObject({
        enabled: true,
        batchSize: 2,
        pendingCount: 6
      });
      expect(cfgBatch2.detailBackfill.targets).toEqual([
        unadmittedSelected.sources[1]!.url, // Act One AOTY (excludes search URL, prefers AOTY over RYM)
        admittedSelected.sources[1]!.url    // Act Two AOTY (covers 2nd zero-evidence album before 1st album's RYM)
      ]);

      // Even a canonical Pitchfork URL is reserved for server backfill.
      unadmittedSelected.sources[2]!.url = 'https://pitchfork.com/reviews/albums/act-one-priority-lp/';
      unadmittedSelected.sources[2]!.status = 'ok';
      const seed2 = new Store(dir);
      seed2.saveAlbums([admittedSelected, unadmittedSelected, alreadyDetailed, hasP4kSnippetFromChart]);
      seed2.close();

      await app.inject({
        method: 'PUT',
        url: '/api/extension/refresh',
        headers: { cookie },
        payload: {
          enabled: true,
          hour: 10,
          targets: ['https://rateyourmusic.com/charts/top/album/{year}/1/'],
          detailBackfill: true,
          detailBatchSize: 4
        }
      });
      const cfgBatch4 = (await app.inject({ url: '/api/ext/config', headers: { authorization: `Bearer ${token}` } })).json();
      expect(cfgBatch4.detailBackfill.targets).toEqual([
        unadmittedSelected.sources[1]!.url, // Pass 1: Act One AOTY
        admittedSelected.sources[1]!.url,   // Pass 1: Act Two AOTY
        unadmittedSelected.sources[0]!.url, // Pass 2: Act One RYM
        hasP4kSnippetFromChart.sources[1]!.url // Pass 2: next eligible album
      ]);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports native Gemini Interactions API provider config, discovery, structured JSON, 400 fallback, and key redaction', async () => {
    const createCalls: Record<string, unknown>[] = [];
    let forceBadSchemaOnce = true;

    const fakeGeminiFactory: GeminiClientFactory = () => ({
      models: {
        list: async () => ({
          async *[Symbol.asyncIterator]() {
            yield { name: 'models/gemini-2.5-flash' };
            yield { name: 'models/text-embedding-004' };
            yield { name: 'models/gemini-4-argon' };
            yield { name: 'models/gemini-3.8-flash' };
            yield { name: 'models/gemini-4-hydrogen' };
            yield { name: 'models/gemini-3.5-flash-lite' };
          }
        })
      },
      interactions: {
        create: async (params) => {
          createCalls.push(params as unknown as Record<string, unknown>);
          if (!params.response_format) {
            return { status: 'completed', output_text: 'OK' };
          }
          if (forceBadSchemaOnce) {
            forceBadSchemaOnce = false;
            throw new Error('400 INVALID_ARGUMENT: thinking_level not supported on AIzaSecretKey12345');
          }
          return {
            output_text: JSON.stringify({
              shortReview: '硬朗极简鼓组切分下藏着冷峻都市叙事。',
              longReview: '第一段：主创把极简碎拍和低频贝斯压得很紧，人声偏冷、字句密度极高。\n\n第二段：大众与乐评人几乎一致给出高评价。\n\n第三段：适合先听前两首进入律动再整张推进。'
            })
          };
        }
      }
    });

    const llm = new DefaultLlmClient(fetch, fakeGeminiFactory);
    const dir = mkdtempSync(join(tmpdir(), 'relay-gemini-provider-'));
    const app = await createApp({ dataDir: dir, scheduler: false, ai: llm });
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'gemini-provider-password' } });
      const cookie = setup.headers['set-cookie'] as string;

      // Missing API key fails connection check clearly
      const missingKeyCheck = await app.inject({
        method: 'POST',
        url: '/api/ai/check',
        headers: { cookie },
        payload: { provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-4-hydrogen' }
      });
      expect(missingKeyCheck.statusCode).toBe(200);
      expect(missingKeyCheck.json()).toMatchObject({ ok: false, message: '请先填写 Gemini API Key' });

      // Save Gemini config with trailing /v1 -> normalized cleanly without exposing secret
      const saveRes = await app.inject({
        method: 'PUT',
        url: '/api/ai',
        headers: { cookie },
        payload: {
          enabled: true,
          provider: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1',
          model: 'gemini-4-hydrogen',
          apiKey: 'AIzaSecretKey12345',
          autoReviewSelected: false,
          timeoutMs: 45000
        }
      });
      expect(saveRes.statusCode).toBe(200);
      expect(saveRes.json().settings).toMatchObject({
        enabled: true,
        provider: 'gemini',
        baseUrl: GEMINI_DEFAULT_BASE_URL,
        model: 'gemini-4-hydrogen',
        hasApiKey: true
      });
      expect(JSON.stringify(saveRes.json())).not.toContain('AIzaSecretKey12345');

      // Saved API key powers connection check (list + lightweight probe) and ranks recommended models first
      const checkRes = await app.inject({
        method: 'POST',
        url: '/api/ai/check',
        headers: { cookie },
        payload: { provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-4-hydrogen' }
      });
      expect(checkRes.statusCode).toBe(200);
      expect(checkRes.json().ok).toBe(true);
      expect(checkRes.json().models).toEqual(['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-4-argon']);

      // completeJson uses store: false + stripped JSON schema, and retries cleanly on 400
      const schema = z.object({
        shortReview: z.string().min(10),
        longReview: z.string().min(40)
      });
      const out = await llm.completeJson({
        settings: saveRes.json().settings,
        apiKey: 'AIzaSecretKey12345',
        system: 'You are a concise music critic.',
        user: '{"artist":"Test"}',
        schema
      });
      expect(out.shortReview).toContain('极简鼓组');
      const generationCalls = createCalls.filter((c) => c.response_format);
      expect(generationCalls).toHaveLength(2);
      expect(generationCalls[0]).toMatchObject({
        model: 'gemini-4-hydrogen',
        store: false,
        system_instruction: 'You are a concise music critic.',
        generation_config: { thinking_level: 'low' }
      });
      const rf0 = generationCalls[0]!.response_format as { schema?: Record<string, unknown> };
      expect(rf0.schema).toBeDefined();
      expect(rf0.schema!.$schema).toBeUndefined();
      expect(rf0.schema!.additionalProperties).toBeUndefined();
      expect(generationCalls[1]!.generation_config).toBeUndefined();
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { status: 'incomplete', output_text: 'partial output' },
    { status: 'completed', output_text: '' }
  ])('rejects unsuccessful or empty Gemini probes ($status)', async (interaction) => {
    const llm = new DefaultLlmClient(fetch, () => ({
      models: { list: async () => ({ async *[Symbol.asyncIterator]() {
        yield { name: 'models/gemini-fixture' };
      } }) },
      interactions: { create: async () => interaction }
    }));
    const result = await llm.checkConnection({
      ...DEFAULT_AI_SETTINGS, provider: 'gemini', baseUrl: GEMINI_DEFAULT_BASE_URL,
      model: 'gemini-fixture', hasApiKey: true
    }, 'synthetic-fixture-key');
    expect(result.ok).toBe(false);
    expect(result.models).toEqual(['gemini-fixture']);
  });

  it('surfaces clear Chinese HTTP 402 billing/model diagnostics without httpMeta noise and preserves discovered models during check', async () => {
    const fake402Factory: GeminiClientFactory = () => ({
      models: {
        list: async () => ({
          async *[Symbol.asyncIterator]() {
            yield { name: 'models/gemini-4-hydrogen' };
            yield { name: 'models/gemini-3.8-flash' };
          }
        })
      },
      interactions: {
        create: async () => {
          const err = new Error('402 API error occurred: {"httpMeta":{"response":{},"request":{}}}') as Error & {
            statusCode: number;
            body: string;
          };
          err.statusCode = 402;
          err.body = JSON.stringify({ error: { message: 'Prepay credit balance depleted for AIzaSecretKey999' } });
          throw err;
        }
      }
    });

    const llm = new DefaultLlmClient(fetch, fake402Factory);
    const settings: AiSettings = {
      enabled: true,
      provider: 'gemini',
      baseUrl: GEMINI_DEFAULT_BASE_URL,
      model: 'gemini-4-hydrogen',
      autoReviewSelected: false,
      timeoutMs: 45_000
    };

    const check = await llm.checkConnection(settings, 'AIzaSecretKey999');
    expect(check.ok).toBe(false);
    expect(check.message).toContain('HTTP 402');
    expect(check.message).toContain('Prepay');
    expect(check.message).toContain('gemini-3.8-flash');
    expect(check.message).not.toContain('httpMeta');
    expect(check.message).not.toContain('AIzaSecretKey999');
    expect(check.models).toEqual(['gemini-4-hydrogen', 'gemini-3.8-flash']);

    await expect(
      llm.completeJson({
        settings,
        apiKey: 'AIzaSecretKey999',
        system: 'sys',
        user: 'usr',
        schema: z.object({ ok: z.boolean() })
      })
    ).rejects.toThrow(/HTTP 402.*Prepay.*\[REDACTED\]/);
  });

  it('sends reasoning_effort=none for Ollama and falls back on 400 when unsupported', async () => {
    const payloads: Record<string, unknown>[] = [];
    const mockFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      payloads.push(body);
      if (payloads.length === 1) {
        return new Response('unknown field reasoning_effort', { status: 400 });
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }),
        { status: 200 }
      );
    });
    const llm = new DefaultLlmClient(mockFetch as unknown as typeof fetch);
    const out = await llm.completeJson({
      settings: {
        enabled: true,
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen3.5:4b',
        autoReviewSelected: false,
        timeoutMs: 20_000
      },
      apiKey: null,
      system: 'sys',
      user: 'usr',
      schema: z.object({ ok: z.boolean() })
    });
    expect(out.ok).toBe(true);
    expect(payloads[0]!.reasoning_effort).toBe('none');
    expect(payloads[1]!.reasoning_effort).toBeUndefined();
  });

  it('uses active AI engine for monthly playlist curation, coherent playlist description, /api/playlists/preview-ai, and Runner auto_sync', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-monthly-ai-'));
    const keepAlb = makeAlbum('Dreamy Act', 'Velvet Horizon', ['Dream Pop', 'Shoegaze'], { rymScore: 3.9, aotyScore: 86 });
    const clashAlb = makeAlbum('Harsh Wreck', 'Static Scream', ['Sludge Metal', 'Noise Rock'], { rymScore: 3.85, aotyScore: 85 });

    const seed = new Store(dir);
    seed.saveAlbums([keepAlb, clashAlb]);
    saveAiSettings(seed, { ...DEFAULT_AI_SETTINGS, enabled: true, provider: 'gemini', baseUrl: GEMINI_DEFAULT_BASE_URL, model: 'gemini-4-hydrogen', apiKey: 'AIzaTest' });
    seed.close();

    const aiMock: LlmClient = {
      async checkConnection() {
        return { ok: true, message: 'ok', models: ['gemini-4-hydrogen'], checkedAt: new Date().toISOString() };
      },
      async completeJson<T>(req: LlmJsonRequest<T>): Promise<T> {
        if (req.system.includes('最终入单把关')) {
          return req.schema.parse({
            items: [
              { albumId: keepAlb.id, decision: 'admit', reason: '双站高口碑且兼具梦幻流行柔光质感，适合日常连贯聆听' },
              { albumId: clashAlb.id, decision: 'hold', reason: '重型噪音金属噪度较高，暂缓混入本期温和精选月单' }
            ]
          });
        }
        return req.schema.parse({
          description: '十一月的新声流向在柔和混响与精密节拍之间铺开，Dreamy Act 用朦胧的吉他层叠为整期奠定克制而透明的听觉主线。'
        });
      }
    };

    const app = await createApp({ dataDir: dir, scheduler: false, ai: aiMock });
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'monthly-ai-password' } });
      const cookie = setup.headers['set-cookie'] as string;

      // HTTP /api/playlists/preview-ai persists draft with coherent prose + AI admit/hold decisions
      const draftRes = await app.inject({ method: 'POST', url: '/api/playlists/preview-ai', headers: { cookie }, payload: {} });
      expect(draftRes.statusCode).toBe(200);
      const { draft } = draftRes.json();
      expect(draft.engine).toBe('ai');
      expect(draft.provider).toBe('gemini');
      expect(draft.model).toBe('gemini-4-hydrogen');
      expect(draft.admitted.map((x: { albumId: string }) => x.albumId)).toEqual([keepAlb.id]);
      expect(draft.held.map((x: { albumId: string }) => x.albumId)).toEqual([clashAlb.id]);
      expect(draft.description).toContain('柔和混响');
      expect(draft.description).not.toContain('入选理由：');

      const getDraft = await app.inject({ url: '/api/playlists/draft', headers: { cookie } });
      expect(getDraft.statusCode).toBe(200);
      expect(getDraft.json().draft.description).toBe(draft.description);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // Runner auto_sync uses AI curation + AI coherent description cleanly
    const runDir = mkdtempSync(join(tmpdir(), 'relay-runner-monthly-ai-'));
    const store = new Store(runDir);
    store.saveAlbums([keepAlb, clashAlb]);
    saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.6:35b-a3b-mxfp8' });
    let described = '';
    const cmd: CommandRunner = async (args) => {
      if (args[0] === 'search' && args[1] === 'album') {
        const kw = args[args.indexOf('--keyword') + 1] ?? '';
        if (kw.includes('Dreamy Act')) {
          return {
            code: 200,
            data: {
              records: [{
                id: 'ncm-keep', originalId: 101, name: keepAlb.title,
                artists: [{ name: keepAlb.artist }],
                publishTime: Date.parse(`${keepAlb.releaseDate}T00:00:00+08:00`)
              }]
            }
          };
        }
        return { code: 200, data: { records: [] } };
      }
      if (args[0] === 'album' && args[1] === 'tracks') return { code: 200, data: [{ id: 'tr-1', originalId: 11, name: 'Track 1' }] };
      if (args[0] === 'playlist' && args[1] === 'create') return { code: 200, data: { id: 'pl-1', originalId: 500 } };
      if (args[0] === 'playlist' && args[1] === 'tracks') return { code: 200, data: [{ id: 'tr-1', originalId: 11, name: 'Track 1' }] };
      if (args[0] === 'playlist' && args[1] === 'updateDesc') {
        described = args[args.indexOf('--desc') + 1] ?? '';
        return { code: 200, data: {} };
      }
      if (args[0] === 'playlist' && args[1] === 'get') {
        return { code: 200, data: { name: '高分新专辑', describe: described, trackCount: 1 } };
      }
      return { code: 200, data: {} };
    };
    const netease = new NeteaseClient(runDir, { command: cmd });
    const runner = new Runner(store, { refresh: vi.fn() }, netease, aiMock);
    try {
      const curation = await curateMonthlyPlaylistAlbums(store, [keepAlb, clashAlb], aiMock, { month: '2026-11' });
      expect(curation.admittedAlbums.map((a) => a.id)).toEqual([keepAlb.id]);
      const intro = await generateAiPlaylistDescription(store, '2026-11', '高分新专辑｜2026-11', [keepAlb], 1000, aiMock);
      expect(intro).toContain('柔和混响');

      runner.start('auto_sync');
      await runner.wait();
      const pls = store.playlists();
      expect(pls).toHaveLength(1);
      expect(pls[0]!.albumIds).toEqual([keepAlb.id]); // held clashAlb is NOT admitted
      expect(pls[0]!.description).toContain('柔和混响');
      expect(described).toContain('柔和混响');
    } finally {
      await netease.close();
      store.close();
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it('normalizes literal \\n\\n, single newlines, inline headings, and markdown wrappers in AI longReview', () => {
    const screenshotPayload =
      '【声音质地】以男声为主导，旋律流畅且兼具明亮、振奋与苦乐参半的质感。 \\n\\n 【风格坐标】横跨新迷幻、迷幻流行与声音拼贴等脉络。 \\n\\n 【口碑拆解】在海量乐迷投票中收获稳固的高分共识。 \\n\\n 【适听与劝退】偏爱精致旋律化迷幻流行的听众容易被打动。';
    expect(parseLongReviewBlocks(screenshotPayload)).toEqual([
      { label: '声音质地', body: '以男声为主导，旋律流畅且兼具明亮、振奋与苦乐参半的质感。' },
      { label: '风格坐标', body: '横跨新迷幻、迷幻流行与声音拼贴等脉络。' },
      { label: '口碑拆解', body: '在海量乐迷投票中收获稳固的高分共识。' },
      { label: '适听与劝退', body: '偏爱精致旋律化迷幻流行的听众容易被打动。' }
    ]);

    const mixedDecorated =
      '### **【声音质地】**：\n音色清冷。\n**【风格坐标】**：Dream Pop 与 Shoegaze 【口碑拆解】媒体与乐迷高度一致。【适听与劝退】\n';
    expect(normalizeLongReview(mixedDecorated)).toBe(
      '【声音质地】音色清冷。\n\n【风格坐标】Dream Pop 与 Shoegaze\n\n【口碑拆解】媒体与乐迷高度一致。\n\n【适听与劝退】'
    );
    expect(parseLongReviewBlocks(mixedDecorated)).toEqual([
      { label: '声音质地', body: '音色清冷。' },
      { label: '风格坐标', body: 'Dream Pop 与 Shoegaze' },
      { label: '口碑拆解', body: '媒体与乐迷高度一致。' }
    ]);

    const plainLiteral = '第一段概述声景纹理。\\n\\n第二段概括口碑共识。';
    expect(parseLongReviewBlocks(plainLiteral)).toEqual([
      { label: null, body: '第一段概述声景纹理。' },
      { label: null, body: '第二段概括口碑共识。' }
    ]);
  });

  it('normalizes literal \\n\\n during generation and cleans stored Not published snippets, Published suffixes, and malformed reviews on startup', async () => {
    const genDir = mkdtempSync(join(tmpdir(), 'relay-gen-normalize-'));
    const genAlbum = makeAlbum('Test Band', 'Crystal Dawn', ['Psychedelic Pop'], {
      detailCaptured: true,
      descriptors: ['melodic', 'lush']
    });
    const seedGen = new Store(genDir);
    seedGen.saveAlbums([genAlbum]);
    seedGen.close();

    let capturedSystem = '';
    const literalMockAi: LlmClient = {
      async checkConnection() {
        return { ok: true, message: 'ok', models: ['gemini-4-hydrogen'], checkedAt: new Date().toISOString() };
      },
      async completeJson<T>(req: LlmJsonRequest<T>): Promise<T> {
        capturedSystem = req.system;
        return req.schema.parse({
          shortReview: '明亮而细腻的迷幻流行声景，\\n旋律流畅。',
          longReview:
            '【声音质地】男声旋律流畅且饱满。 \\n\\n 【风格坐标】延续新迷幻与室内流行脉络。',
          audienceSummary: '核心乐迷高分认可，\\n反馈积极。',
          criticSummary: '暂无媒体评分与乐评摘录'
        });
      }
    };

    const genApp = await createApp({ dataDir: genDir, scheduler: false, ai: literalMockAi });
    try {
      const setup = await genApp.inject({ method: 'POST', url: '/api/setup', payload: { password: 'normalize-test-password' } });
      const cookie = setup.headers['set-cookie'] as string;
      await genApp.inject({
        method: 'PUT',
        url: '/api/ai',
        headers: { cookie },
        payload: { enabled: true, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3.6:35b-a3b-mxfp8' }
      });

      const genRes = await genApp.inject({ method: 'POST', url: `/api/albums/${genAlbum.id}/review`, headers: { cookie }, payload: {} });
      expect(genRes.statusCode).toBe(200);
      expect(capturedSystem).not.toContain('\\n\\n');
      const review = genRes.json().review;
      expect(review.shortReview).toBe('明亮而细腻的迷幻流行声景， 旋律流畅。');
      expect(review.audienceSummary).toBe('核心乐迷高分认可， 反馈积极。');
      expect(review.longReview).toBe('【声音质地】男声旋律流畅且饱满。\n\n【风格坐标】延续新迷幻与室内流行脉络。');
      expect(review.longReview).not.toContain('\\n');
    } finally {
      await genApp.close();
      rmSync(genDir, { recursive: true, force: true });
    }

    // Startup migration cleanup for legacy stored snippets & literal \n\n reviews
    const dir = mkdtempSync(join(tmpdir(), 'relay-startup-cleanup-'));
    const onlyUnpublishedAlb = makeAlbum('Ghost Draft', 'Empty Note', ['Ambient'], { detailCaptured: true });
    onlyUnpublishedAlb.sources[0]!.reviewSnippets = [{ kind: 'user', author: 'example_user', text: 'Not published' }];

    const mixedAlbum = makeAlbum('The Olivia Tremor Control', 'The Same Place', ['Neo-Psychedelia'], { detailCaptured: true });
    mixedAlbum.sources[0]!.reviewSnippets = [
      { kind: 'user', author: 'example_user', text: 'Not published' },
      { kind: 'user', author: 'Turtlechris08', text: '초반 후반은 aoty급으로 좋은데 중반이 ㄹㅈㄷ로 루즈함Published' }
    ];

    const seed = new Store(dir);
    seed.saveAlbums([onlyUnpublishedAlb, mixedAlbum]);
    const insertReview = seed.database.prepare(
      `INSERT INTO album_reviews_ai(
        album_id, evidence_hash, evidence_level, short_review, long_review,
        audience_summary, critic_summary, model, generated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insertReview.run(
      onlyUnpublishedAlb.id,
      'hash-1',
      'full',
      '凭无效草稿生成的短评',
      '【声音质地】应随无效证据一并清除的长评内容。',
      null,
      null,
      'gemini-4-hydrogen',
      new Date().toISOString()
    );
    insertReview.run(
      mixedAlbum.id,
      'hash-2',
      'full',
      '精致珍贵的遗作迷幻流行，\\n首尾惊艳而中段略显拖沓。',
      '【声音质地】以男声为主导，旋律流畅。 \\n\\n 【风格坐标】横跨新迷幻与室内流行。 \\n\\n 【口碑拆解】高分共识。 \\n\\n 【适听与劝退】偏爱精致迷幻流行的听众易被打动。',
      '乐迷高分认可。\\n部分听众认为中段拖沓。',
      '暂无媒体评分与乐评摘录',
      'gemini-4-hydrogen',
      new Date().toISOString()
    );
    seed.close();

    const app = await createApp({ dataDir: dir, scheduler: false });
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'cleanup-test-password' } });
      const cookie = setup.headers['set-cookie'] as string;
      const albumsRes = await app.inject({ url: '/api/albums', headers: { cookie } });
      expect(albumsRes.statusCode).toBe(200);
      const albums = albumsRes.json() as Album[];

      const cleanedGhost = albums.find((a) => a.id === onlyUnpublishedAlb.id)!;
      expect(cleanedGhost.sources[0]!.reviewSnippets).toBeUndefined();
      expect(hasAlbumReviewEvidence(cleanedGhost)).toBe(false);
      expect(cleanedGhost.aiReview).toBeNull();

      const cleanedMixed = albums.find((a) => a.id === mixedAlbum.id)!;
      expect(cleanedMixed.sources[0]!.reviewSnippets).toEqual([
        {
          kind: 'user',
          author: 'Turtlechris08',
          text: '초반 후반은 aoty급으로 좋은데 중반이 ㄹㅈㄷ로 루즈함'
        }
      ]);
      expect(cleanedMixed.aiReview).not.toBeNull();
      expect(cleanedMixed.aiReview!.shortReview).toBe('精致珍贵的遗作迷幻流行， 首尾惊艳而中段略显拖沓。');
      expect(cleanedMixed.aiReview!.audienceSummary).toBe('乐迷高分认可。 部分听众认为中段拖沓。');
      expect(cleanedMixed.aiReview!.longReview).not.toContain('\\n');
      expect(parseLongReviewBlocks(cleanedMixed.aiReview!.longReview)).toHaveLength(4);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('queues both selected albums and up to 8 recent unrated editorial picks for Chinese AI digests', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-review-queue-editorial-'));
    const store = new Store(dir);
    try {
      saveAiSettings(store, {
        ...DEFAULT_AI_SETTINGS,
        enabled: true,
        provider: 'ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen3.6:35b-a3b-mxfp8',
        autoReviewSelected: true
      });
      const selected = makeAlbum('Core Band', 'Selected Record', ['Post-Rock'], {
        detailCaptured: true,
        descriptors: ['dynamic']
      });
      const editorialPending: Album[] = Array.from({ length: 10 }, (_, idx) => ({
        id: albumId(`Editorial Artist ${idx}`, `Editorial Title ${idx}`),
        artist: `Editorial Artist ${idx}`,
        title: `Editorial Title ${idx}`,
        releaseDate: `2026-11-${String(10 + idx).padStart(2, '0')}`,
        format: 'LP',
        genres: ['Experimental'],
        excluded: false,
        decision: { status: 'pending', qualifyingSources: [], reasons: ['未达入选门槛'] },
        sources: [
          {
            source: 'the_quietus',
            score: null,
            scale: 10,
            votes: null,
            editorialPick: true,
            editorialSummary: `Dense tape loops and electroacoustic textures shape album number ${idx}.`,
            url: `https://thequietus.com/quietus-reviews/ed-${idx}/`,
            observedAt: new Date().toISOString(),
            status: 'ok'
          }
        ]
      }));
      store.saveAlbums([selected, ...editorialPending]);

      let calls = 0;
      const mockLlm: LlmClient = {
        completeJson: async <T,>(req: LlmJsonRequest<T>) => {
          calls++;
          return req.schema.parse({
            shortReview: '磁带循环与原声电子交织出克制而富张力的声景。',
            longReview: '【声音质地】磁带循环与原声电子纹理构建出克制紧凑的声音质感，层次分明、旋律动人且氛围格外凝练。'
          });
        },
        checkConnection: async (): Promise<AiConnectionCheck> => ({ ok: true, message: 'ok', models: [], checkedAt: '' })
      };

      const queue = new ReviewQueue();
      const enqueueResult = queue.enqueueSelected(store, mockLlm);
      expect(enqueueResult).toEqual({
        queuedCount: 9,
        totalSelected: 1,
        eligibleCount: 1,
        skippedNoEvidenceCount: 0
      });
      const deadline = Date.now() + 2000;
      while (readAiReviewsMap(store).size < 9 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      await queue.stop();
      expect(calls).toBe(9);
      const saved = readAiReviewsMap(store);
      expect(saved.size).toBe(9);
      expect(saved.has(selected.id)).toBe(true);
      expect(saved.has(editorialPending[9]!.id)).toBe(true);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('subtracts retained albums from the first-week AI draft allowance', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-weekly-ai-'));
    const store = new Store(dir);
    try {
      const now = new Date('2027-01-01T04:00:00Z');
      const albums = Array.from({ length: 12 }, (_, i) => {
        const album = makeAlbum(`Artist ${i}`, `Album ${i}`, ['Ambient']);
        return {
          ...album, releaseDate: '2026-12-12',
          sources: album.sources.map((o) => ({ ...o, observedAt: '2026-11-30T00:00:00Z' }))
        };
      });
      albums[0]!.admittedMonth = '2027-01';
      store.saveAlbums(albums);

      const draft = await buildMonthlyAiDraft(store, new DefaultLlmClient(), now);
      expect(draft.maxAlbums).toBe(12);
      expect(draft.admitted.map((item) => item.decision)).toEqual(['retained', 'admit', 'admit']);
      expect(draft.held).toHaveLength(9);
      expect(store.albums().every((a) => a.sources.every((o) => o.status === 'ok'))).toBe(true);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces maxAlbumsPerMonth even without AI, backfills NetEase misses without admitting AI-held items, and supports draft edit/sync/prune & staging env', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-29T04:00:00Z'));
    onTestFinished(() => { vi.useRealTimers(); });
    const dir = mkdtempSync(join(tmpdir(), 'relay-monthly-cap-prune-'));
    const alb1 = makeAlbum('Top Act 1', 'Album 1', ['Shoegaze'], { rymScore: 4.1, aotyScore: 89 });
    const alb2 = makeAlbum('Top Act 2', 'Album 2', ['Dream Pop'], { rymScore: 3.9, aotyScore: 86 }); // will miss on NetEase
    const alb3 = makeAlbum('Top Act 3', 'Album 3', ['Ambient'], { rymScore: 3.85, aotyScore: 84 }); // should backfill
    const heldAlb = makeAlbum('Held Heavy', 'Noise Slab', ['Sludge Metal'], { rymScore: 4.2, aotyScore: 90 });

    const seed = new Store(dir);
    seed.saveSettings({
      ...defaultSettings,
      playlist: {
        ...defaultSettings.playlist,
        maxAlbumsPerMonth: 2,
        aiCurated: false,
        aiDescription: false
      }
    });
    seed.saveAlbums([alb1, alb2, alb3, heldAlb]);
    seed.close();

    // 1. Without AI, auto_sync still enforces maxAlbumsPerMonth = 2 and backfills alb3 when alb2 misses NetEase
    let nextPlaylistSeq = 1;
    const cmd: CommandRunner = async (args) => {
      if (args[0] === 'search' && args[1] === 'album') {
        const kw = args[args.indexOf('--keyword') + 1] ?? '';
        const match = [alb1, alb3, heldAlb].find((a) => kw.includes(a.artist));
        if (!match) return { code: 200, data: { records: [] } };
        return {
          code: 200,
          data: {
            records: [{
              id: `ncm-${match.id}`,
              originalId: 100,
              name: match.title,
              artists: [{ name: match.artist }],
              publishTime: Date.parse(`${match.releaseDate}T00:00:00+08:00`)
            }]
          }
        };
      }
      if (args[0] === 'album' && args[1] === 'tracks') {
        const albumIdArg = args[args.indexOf('--albumId') + 1] ?? '';
        return { code: 200, data: [{ id: `tr-${albumIdArg}`, originalId: 1, name: 'Track 1' }] };
      }
      if (args[0] === 'playlist' && args[1] === 'create') {
        const idNum = nextPlaylistSeq++;
        return { code: 200, data: { id: `pl-${idNum}`, originalId: 700 + idNum } };
      }
      if (args[0] === 'playlist' && args[1] === 'tracks') return { code: 200, data: [] };
      if (args[0] === 'playlist' && args[1] === 'add') return { code: 200, data: {} };
      if (args[0] === 'playlist' && args[1] === 'reorder') return { code: 200, data: {} };
      if (args[0] === 'playlist' && args[1] === 'updateDesc') return { code: 200, data: {} };
      if (args[0] === 'playlist' && args[1] === 'get') {
        return { code: 200, data: { name: 'P', describe: '', trackCount: 0 } };
      }
      return { code: 200, data: {} };
    };

    const s1 = new Store(dir);
    let netease = new NeteaseClient(dir, { command: cmd });
    // Use a lightweight custom Target that tracks written tracks cleanly for executePlan validation
    const tracksMap = new Map<string, { id: string; originalId: number; name: string }[]>();
    const descMap = new Map<string, string>();
    const cmdFull: CommandRunner = async (args) => {
      if (args[0] === 'playlist' && args[1] === 'create') {
        const idNum = nextPlaylistSeq++;
        const pid = `pl-${idNum}`;
        tracksMap.set(pid, []);
        return { code: 200, data: { id: pid, originalId: 700 + idNum } };
      }
      if (args[0] === 'playlist' && args[1] === 'tracks') {
        const pid = args[args.indexOf('--playlistId') + 1]!;
        return { code: 200, data: tracksMap.get(pid) ?? [] };
      }
      if (args[0] === 'playlist' && args[1] === 'add') {
        const pid = args[args.indexOf('--playlistId') + 1]!;
        const ids = JSON.parse(args[args.indexOf('--songIdList') + 1]!) as string[];
        const cur = tracksMap.get(pid) ?? [];
        tracksMap.set(pid, [...cur, ...ids.map((id, i) => ({ id, originalId: 10 + i, name: id }))]);
        return { code: 200, data: {} };
      }
      if (args[0] === 'playlist' && args[1] === 'reorder') {
        const pid = args[args.indexOf('--playlistId') + 1]!;
        const ids = JSON.parse(args[args.indexOf('--trackIds') + 1]!) as string[];
        const cur = tracksMap.get(pid) ?? [];
        tracksMap.set(pid, ids.map((id) => cur.find((t) => t.id === id)!));
        return { code: 200, data: {} };
      }
      if (args[0] === 'playlist' && args[1] === 'updateDesc') {
        const pid = args[args.indexOf('--playlistId') + 1]!;
        descMap.set(pid, args[args.indexOf('--desc') + 1] ?? '');
        return { code: 200, data: {} };
      }
      if (args[0] === 'playlist' && args[1] === 'get') {
        const pid = args[args.indexOf('--playlistId') + 1]!;
        return { code: 200, data: { name: 'P', describe: descMap.get(pid) ?? '', trackCount: (tracksMap.get(pid) ?? []).length } };
      }
      return cmd(args);
    };
    await netease.close();
    netease = new NeteaseClient(dir, { command: cmdFull });
    const runner = new Runner(s1, { refresh: vi.fn() }, netease);
    runner.start('auto_sync');
    await runner.wait();
    const plsAfterCap = s1.playlists();
    expect(plsAfterCap).toHaveLength(1);
    expect(plsAfterCap[0]!.albumIds).toHaveLength(2);
    expect(plsAfterCap[0]!.albumIds).not.toContain(alb2.id); // alb2 missed NetEase -> backfilled cleanly
    await netease.close();
    s1.close();

    // 2. Test staging env flag, draft edit, and prune endpoint
    const prevEnv = process.env.LISTEN_BETTER_ENV;
    process.env.LISTEN_BETTER_ENV = 'staging';
    const neteaseApp = new NeteaseClient(dir, { command: cmdFull });
    const app = await createApp({ dataDir: dir, scheduler: false, netease: neteaseApp });
    try {
      const health = (await app.inject({ url: '/api/health' })).json();
      expect(health.env).toBe('staging');
      const session = (await app.inject({ url: '/api/session' })).json();
      expect(session.env).toBe('staging');

      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'prune-test-password' } });
      const cookie = setup.headers['set-cookie'] as string;

      // Preview -> PUT /api/playlists/draft -> prune to 1 album
      const pRes = await app.inject({ method: 'POST', url: '/api/playlists/preview-ai', headers: { cookie }, payload: {} });
      expect(pRes.statusCode).toBe(200);
      const draftIdList = pRes.json().draft.admitted.map((x: { albumId: string }) => x.albumId);
      const editRes = await app.inject({
        method: 'PUT',
        url: '/api/playlists/draft',
        headers: { cookie },
        payload: { admittedIds: draftIdList, description: '人工调整后的测试月单导语，简洁连贯。' }
      });
      expect(editRes.statusCode).toBe(200);
      expect(editRes.json().draft.manualOverrides).toBe(true);
      expect(editRes.json().draft.description).toContain('人工调整');

      const month = plsAfterCap[0]!.month;
      const pruneRes = await app.inject({
        method: 'POST',
        url: `/api/playlists/${month}/prune`,
        headers: { cookie },
        payload: { targetCount: 1, syncMode: 'recreate_netease' }
      });
      expect(pruneRes.statusCode).toBe(200);
      expect(pruneRes.json().playlist.albumIds).toHaveLength(1);
      expect(pruneRes.json().removedIds).toHaveLength(1);
      expect(pruneRes.json().modeUsed).toBe('recreate_netease');

      vi.setSystemTime(new Date('2027-01-07T04:00:00Z'));
      const keptIds: string[] = pruneRes.json().playlist.albumIds;
      const manualIds = [keptIds[0]!, alb2.id];
      const manualEdit = await app.inject({
        method: 'PUT', url: '/api/playlists/draft', headers: { cookie },
        payload: { admittedIds: manualIds, description: '第一周手动补充至月上限。' }
      });
      expect(manualEdit.statusCode).toBe(200);
      expect(manualEdit.json().draft.admitted.map((item: { albumId: string }) => item.albumId)).toEqual(manualIds);

      const beforeOverLimit = await app.inject({ url: '/api/playlists/draft', headers: { cookie } });
      expect(beforeOverLimit.statusCode).toBe(200);
      const overMonthlyLimit = await app.inject({
        method: 'PUT', url: '/api/playlists/draft', headers: { cookie },
        payload: { admittedIds: [...manualIds, alb3.id], description: '测试手动草稿的月上限。' }
      });
      expect(overMonthlyLimit.statusCode).toBe(400);
      expect(overMonthlyLimit.json()).toEqual({ error: '本月歌单最多收录 2 张专辑' });
      const persisted = await app.inject({ url: '/api/playlists/draft', headers: { cookie } });
      expect(persisted.statusCode).toBe(200);
      expect(persisted.json().draft).toEqual(beforeOverLimit.json().draft);

      const addedIds = [alb1.id, alb3.id, heldAlb.id].filter((id) => !keptIds.includes(id));
      expect(keptIds).toHaveLength(1);
      expect(addedIds).toHaveLength(2);
      const syncOverLimit = await app.inject({
        method: 'POST', url: '/api/playlists/draft/sync', headers: { cookie },
        payload: { admittedIds: addedIds, description: '检查同步是否计入已有专辑。' }
      });
      expect(syncOverLimit.statusCode).toBe(400);
    } finally {
      if (prevEnv === undefined) delete process.env.LISTEN_BETTER_ENV;
      else process.env.LISTEN_BETTER_ENV = prevEnv;
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const calibrationFixture = (now: Date): TasteCalibrationConfig => ({
  version: 'v1', updatedAt: now.toISOString(), preferredBuckets: [], preferredStyles: ['dream_pop'],
  preferredSonicPoles: [], hardAvoidances: [], albumVotes: {}
});

const personaFixture = {
  summary: 'A fixture persona drawn to dreamy arrangements.',
  sonicSignatures: ['Atmospheric'], preferredGenres: ['Dream Pop'],
  avoidances: [], explorationAngles: ['Acoustic arrangements']
};

it('applies 7+3 and strong-only hard avoidance in both engines and rejects a real out-of-window ID', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-curator-contract-'));
  const store = new Store(dir);
  try {
    const calibration = { ...calibrationFixture(new Date()), hardAvoidances: ['extreme_metal'] };
    store.setValue(TASTE_CALIBRATION_KEY, JSON.stringify(calibration));
    saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true });
    const ordinary = Array.from({ length: 30 }, (_, index) => makeAlbum(`Artist ${index}`, 'Album', ['Dream Pop']));
    const strong = makeAlbum('Strong metal', 'Album', ['Black Metal']);
    strong.sources[0]!.rawGenres = ['Black Metal'];
    strong.sources[0]!.genreEvidenceLevel = 'album';
    const medium = makeAlbum('Medium metal', 'Album', ['Black Metal']);
    const weak = makeAlbum('Weak metal', 'Album', []);
    weak.sources[0]!.rawGenres = ['Black Metal'];
    weak.sources[0]!.genreEvidenceLevel = 'media-prior';
    store.saveAlbums([...ordinary, strong, medium, weak]);
    const now = new Date();
    const limits = { now, preferenceSlots: 20, explorationSlots: 10 };
    const eligibleIds = scoreEligibleCandidates(store, computeTasteData(store, now), now).map(({ album }) => album.id);
    expect(eligibleIds).toContain(medium.id);
    expect(eligibleIds).toContain(weak.id);
    expect(eligibleIds).not.toContain(strong.id);
    const heuristic = generateRecommendations(store, limits);
    expect(heuristic.eligibleCount).toBe(eligibleIds.length);

    let windowIds: string[] = [];
    let outsideId: string | undefined;
    const ai: LlmClient = {
      checkConnection: async () => { throw new Error('Unexpected connection check'); },
      completeJson: async ({ schema, user }) => {
        const packet = JSON.parse(user) as { candidates?: { albumId: string }[] };
        if (!packet.candidates) return schema.parse(personaFixture);
        windowIds = packet.candidates.map(({ albumId }) => albumId);
        outsideId = eligibleIds.find(id => !windowIds.includes(id));
        const pick = (albumId: string, slotType: 'preference' | 'exploration') => ({
          albumId, slotType, matchIndex: 90, confidence: 'high', reasons: ['Fixture recommendation']
        });
        return schema.parse({ items: [
          pick(strong.id, 'preference'), pick(outsideId!, 'preference'),
          ...windowIds.slice(0, 9).map(id => pick(id, 'preference')),
          ...windowIds.slice(9, 14).map(id => pick(id, 'exploration'))
        ] });
      }
    };
    const curated = await generateRecommendationsSmart(store, limits, ai);
    expect(curated.engine).toBe('ai');
    expect(outsideId).toBeDefined();
    expect(windowIds).not.toContain(strong.id);
    expect(curated.items.every(({ album }) => windowIds.includes(album.id))).toBe(true);
    for (const set of [heuristic, curated]) {
      expect(set.items.filter(({ slotType }) => slotType === 'preference')).toHaveLength(7);
      expect(set.items.filter(({ slotType }) => slotType === 'exploration')).toHaveLength(3);
      expect(set.items.map(({ album }) => album.id)).not.toContain(strong.id);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('invalidates the persona cache when only the chosen avoidance boundary changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-persona-boundary-'));
  const store = new Store(dir);
  try {
    const now = new Date();
    const config = calibrationFixture(now);
    const personaCalls = vi.fn();
    const completeJson: LlmClient['completeJson'] = async ({ schema }) => {
      personaCalls();
      return schema.parse(personaFixture);
    };
    const client: LlmClient = {
      completeJson, checkConnection: async () => { throw new Error('Unexpected connection check'); }
    };
    store.setValue(TASTE_CALIBRATION_KEY, JSON.stringify(config));
    const initial = computeTasteData(store, now);
    await getOrCreateTastePersona(store, initial, client);
    await getOrCreateTastePersona(store, initial, client);
    expect(personaCalls).toHaveBeenCalledTimes(1);
    store.setValue(TASTE_CALIBRATION_KEY, JSON.stringify({ ...config, hardAvoidances: ['harsh_noise'] }));
    const updated = computeTasteData(store, now);
    expect(updated.profile.revision).not.toBe(initial.profile.revision);
    await getOrCreateTastePersona(store, updated, client);
    expect(personaCalls).toHaveBeenCalledTimes(2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('extracts grounded weak sonic tags in one review call and hashes text independently from scores and votes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-sonic-extract-'));
  const store = new Store(dir);
  try {
    saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true });
    const album = makeAlbum('Fixture Artist', 'Fixture Album', [], { p4kScore: 8, detailCaptured: true });
    album.sources[2]!.editorialSummary = 'The album uses abrasive textures and dense arrangements.';
    store.saveAlbums([album]);
    const calibration = { ...calibrationFixture(new Date()), hardAvoidances: ['harsh_noise'] };
    store.setValue(TASTE_CALIBRATION_KEY, JSON.stringify(calibration));
    expect(computeTasteData(store).weakSonicIdsByAlbum?.has(album.id)).toBe(false);
    const reviewCalls = vi.fn();
    const completeJson: LlmClient['completeJson'] = async ({ schema }) => {
      reviewCalls();
      return schema.parse({
        shortReview: 'Abrasive textures with dense arrangements.',
        longReview: '【声音质地】The review highlights abrasive textures and dense arrangements throughout the album.',
        sonicTags: [
          { id: 'raw_abrasive', evidence: 'abrasive textures' },
          { id: 'invalid-id', evidence: 'abrasive textures' },
          { id: 'atmospheric', evidence: '' },
          { id: 'dark_brooding', evidence: 'a phrase absent from the source' }
        ]
      });
    };
    const review = await generateAlbumAiReview(store, album, {
      completeJson, checkConnection: async () => { throw new Error('Unexpected connection check'); }
    });
    expect(reviewCalls).toHaveBeenCalledTimes(1);
    expect(review.extractedSonicTags).toEqual([{ id: 'raw_abrasive', evidence: 'abrasive textures' }]);
    const updated = structuredClone(album);
    updated.sources[0]!.score = 4;
    updated.sources[0]!.votes = 3000;
    expect(computeSonicExtractionHash(updated)).toBe(review.sonicExtractHash);
    store.saveAlbums([updated]);
    const taste = computeTasteData(store);
    const ids = taste.weakSonicIdsByAlbum?.get(album.id);
    expect(ids).toEqual(['raw_abrasive']);
    expect(resolveAlbumVocabEvidence(updated, ids).sonicPoles.get('raw_abrasive')?.tier).toBe('weak');
    expect(scoreEligibleCandidates(store, taste).map(candidate => candidate.album.id)).toContain(album.id);
    updated.sources[2]!.editorialSummary = 'The arrangements are stripped back.';
    expect(computeSonicExtractionHash(updated)).not.toBe(review.sonicExtractHash);
    store.saveAlbums([updated]);
    expect(computeTasteData(store).weakSonicIdsByAlbum?.has(album.id)).toBe(false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('monthly draft fallback metadata', () => {
  it.each([
    { reason: 'weekly_cap_reached', retained: 3, enabled: true, hasCandidate: true },
    { reason: 'monthly_cap_reached', retained: 12, enabled: true, hasCandidate: true },
    { reason: 'ai_disabled', retained: 0, enabled: false, hasCandidate: true },
    { reason: 'ai_error', retained: 0, enabled: true, hasCandidate: true },
    { reason: 'no_candidates', retained: 0, enabled: true, hasCandidate: false },
    { reason: undefined, retained: 0, enabled: true, hasCandidate: true }
  ])('reports fallback $reason with the first-week allowance', async ({ reason, retained, enabled, hasCandidate }) => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-draft-fallback-'));
    const store = new Store(dir);
    const now = new Date('2027-01-02T04:00:00Z');
    const candidate = makeAlbum('Mixed Sources', 'Fresh Album', ['Ambient']);
    const observedAt = '2027-01-01T00:00:00Z';
    candidate.releaseDate = '2026-12-20';
    candidate.sources = [
      { ...candidate.sources[0]!, observedAt, source: 'metacritic', score: 88, scale: 100, votes: 12 },
      { ...candidate.sources[0]!, observedAt, source: 'douban', score: 8.8, scale: 10, votes: 1500 },
      { ...candidate.sources[0]!, observedAt, source: 'fantano', score: 9, scale: 10, votes: null },
      { ...candidate.sources[0]!, observedAt, source: 'post_trash', score: null, scale: 100, votes: null, editorialPick: true },
      { ...candidate.sources[0]!, observedAt, source: 'listenbrainz', score: null, votes: null }
    ];
    const curationPackets = vi.fn();
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const completeJson: LlmClient['completeJson'] = async ({ user, schema }) => {
      const packet = JSON.parse(user);
      if (packet.candidates) {
        curationPackets(packet);
        if (reason === 'ai_error') throw new Error('Fixture curation failure');
        return schema.parse({ items: [{ albumId: candidate.id, decision: 'admit', reason: '跨站口碑一致，适合本期歌单。' }] });
      }
      return schema.parse({ description: '这期歌单从低回的氛围音乐出发，沿着渐次浮现的旋律，串起几张相互呼应的新专辑。' });
    };
    try {
      saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled });
      store.saveAlbums([
        ...Array.from({ length: retained }, (_, i) => ({
          ...makeAlbum(`Retained Artist ${i}`, 'Retained Album', []),
          admittedMonth: '2027-01'
        })),
        ...(hasCandidate ? [candidate] : [])
      ]);
      const draft = await buildMonthlyAiDraft(store, {
        completeJson,
        checkConnection: async () => { throw new Error('Unexpected connection check'); }
      }, now);
      expect(draft.weeklyAllowance).toBe(3);
      expect(draft.engine).toBe(reason ? 'heuristic' : 'ai');
      if (reason) expect(draft.fallbackReason).toBe(reason);
      else expect(draft).not.toHaveProperty('fallbackReason');

      const expectedBriefs = ['Metacritic 88', '豆瓣音乐 8.8', 'Fantano 9/10', 'Post-Trash 推荐', '艺人雷达 常听艺人新专'];
      if (reason === 'ai_disabled' || reason === 'ai_error') {
        const brief = draft.admitted.find((item) => item.albumId === candidate.id)?.reason;
        expect(brief).not.toContain('undefined');
        for (const expected of expectedBriefs) expect(brief).toContain(expected);
      }
      if (reason === 'ai_error' || !reason) {
        expect(curationPackets).toHaveBeenCalledTimes(1);
        const brief = curationPackets.mock.calls[0]![0].candidates[0].acclaim;
        expect(brief).not.toContain('undefined');
        for (const expected of expectedBriefs) expect(brief).toContain(expected);
      } else {
        expect(curationPackets).not.toHaveBeenCalled();
      }
    } finally {
      warnings.mockRestore();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports ai_disabled when playlist.aiCurated is false and ai_error when AI returns only unknown IDs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-draft-fallback-edges-'));
    const store = new Store(dir);
    const now = new Date('2027-01-02T04:00:00Z');
    const candidate = makeAlbum('Boundary Artist', 'Boundary Album', ['Ambient']);
    candidate.releaseDate = '2026-12-20';
    candidate.sources = candidate.sources.map((s) => ({ ...s, observedAt: '2027-01-01T00:00:00Z' }));
    try {
      saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true });
      store.saveAlbums([candidate]);
      store.saveSettings({
        ...defaultSettings,
        playlist: { ...defaultSettings.playlist, aiCurated: false }
      });

      const disabledDraft = await buildMonthlyAiDraft(store, {
        completeJson: async ({ user, schema }) => {
          const parsed = JSON.parse(user);
          if (parsed.candidates) throw new Error('Should not invoke AI curation when aiCurated is false');
          return schema.parse({ description: '这期歌单延续克制而细腻的器乐脉络，收录近期跨站口碑一致的新作。' });
        },
        checkConnection: async () => { throw new Error('Unexpected connection check'); }
      }, now);
      expect(disabledDraft.engine).toBe('heuristic');
      expect(disabledDraft.fallbackReason).toBe('ai_disabled');
      expect(disabledDraft.weeklyAllowance).toBe(3);

      store.saveSettings(defaultSettings);
      const hallucinatedDraft = await buildMonthlyAiDraft(store, {
        completeJson: async ({ user, schema }) => {
          const parsed = JSON.parse(user);
          if (parsed.candidates) {
            return schema.parse({ items: [{ albumId: 'nonexistent-id', decision: 'admit', reason: '幻觉编造的专辑编号' }] });
          }
          return schema.parse({ description: '这期歌单延续克制而细腻的器乐脉络，收录近期跨站口碑一致的新作。' });
        },
        checkConnection: async () => { throw new Error('Unexpected connection check'); }
      }, now);
      expect(hallucinatedDraft.engine).toBe('heuristic');
      expect(hallucinatedDraft.fallbackReason).toBe('ai_error');
      expect(hallucinatedDraft.weeklyAllowance).toBe(3);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('keeps vote-only review fingerprints stable and sends valid sources beyond RYM, AOTY and Pitchfork', async () => {
  const album = makeAlbum('Fixture Artist', 'All Sources', ['Ambient'], { aotyCritic: 86 });
  album.sources.push(
    { ...album.sources[1]!, source: 'metacritic', score: 88, editorialSummary: 'The arrangements gradually open up.' },
    { ...album.sources[0]!, source: 'douban', score: 8.8, scale: 10,
      reviewSnippets: [{ kind: 'user', text: '稀疏的编排留下了充足的空间。' }] },
    { ...album.sources[1]!, source: 'post_trash', score: null, editorialPick: true },
    { ...album.sources[1]!, source: 'fantano', status: 'error', editorialSummary: 'Unavailable evidence.' }
  );
  const changed = structuredClone(album);
  changed.sources[0]!.votes = 1005;
  changed.sources[0]!.votesDisplay = '1.005k';
  changed.sources[1]!.criticVotes = 15;
  const originalHash = computeAlbumEvidenceHash(album);
  expect(computeAlbumEvidenceHash(changed)).toBe(originalHash);
  changed.sources[2]!.score = 89;
  expect(computeAlbumEvidenceHash(changed)).not.toBe(originalHash);
  changed.sources[2]!.score = 88;
  changed.sources[2]!.bestNewMusic = true;
  expect(computeAlbumEvidenceHash(changed)).not.toBe(originalHash);
  delete changed.sources[2]!.bestNewMusic;
  changed.sources[2]!.editorialSummary = 'Dense textures dominate the arrangements.';
  expect(computeAlbumEvidenceHash(changed)).not.toBe(originalHash);
  changed.sources[2]!.editorialSummary = album.sources[2]!.editorialSummary;
  changed.sources[3]!.reviewSnippets![0]!.text = '缓慢舒展的旋律很有层次。';
  expect(computeAlbumEvidenceHash(changed)).not.toBe(originalHash);

  const dir = mkdtempSync(join(tmpdir(), 'relay-all-review-sources-'));
  const store = new Store(dir);
  try {
    saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true });
    const completeJson: LlmClient['completeJson'] = async ({ user, schema }) => {
      const packet = JSON.parse(user);
      expect(packet.allSources.map((source: { source: string }) => source.source))
        .toEqual(['rym', 'aoty', 'metacritic', 'douban', 'post_trash']);
      expect(packet.allSources).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: 'Metacritic', score: 88, scale: 100, editorialSummary: 'The arrangements gradually open up.' }),
        expect.objectContaining({ label: '豆瓣音乐', score: 8.8, scale: 10,
          snippets: [{ kind: 'user', text: '稀疏的编排留下了充足的空间。' }] }),
        expect.objectContaining({ label: 'Post-Trash', score: null, editorialPick: true })
      ]));
      expect(packet.sonicEvidence).not.toContain('Unavailable evidence.');
      return schema.parse({
        shortReview: '稀疏的编排为逐层展开的旋律留出空间。',
        longReview: '【声音质地】评论提到编排逐步展开，听众也留意到稀疏编排留下的空间，这些反馈共同指向较为疏朗的整体质感。'
      });
    };
    const review = await generateAlbumAiReview(store, album, {
      completeJson,
      checkConnection: async () => { throw new Error('Unexpected connection check'); }
    });
    expect(review.shortReview).toContain('稀疏的编排');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('excludes failed source descriptors even when they also exist in the album aggregate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-failed-source-descriptors-'));
  const store = new Store(dir);
  const album = makeAlbum('Fixture Artist', 'Mixed Evidence', ['Ambient'], {
    detailCaptured: true,
    descriptors: ['sparse']
  });
  album.sources.push({
    ...album.sources[0]!,
    source: 'pitchfork',
    status: 'error',
    descriptors: ['dense tape loops']
  });
  album.descriptors!.push('dense tape loops');
  try {
    saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true });
    await generateAlbumAiReview(store, album, {
      completeJson: async ({ user, schema }) => {
        const packet = JSON.parse(user);
        expect(packet.allSources.map((source: { source: string }) => source.source)).toEqual(['rym', 'aoty']);
        expect(packet.album.descriptors).toEqual(['sparse']);
        expect(packet.sonicEvidence).not.toContain('dense tape loops');
        return schema.parse({
          shortReview: '原页描述词体现了这张专辑的疏朗质感。',
          longReview: '【声音质地】原页描述词指出了专辑的疏朗质感，这构成了输入对声音的具体描述，也是本条提炼的依据。'
        });
      },
      checkConnection: async () => { throw new Error('Unexpected connection check'); }
    });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('writes the notes for the next albums first and leaves answered albums alone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-review-upcoming-'));
  const store = new Store(dir);
  const queue = new ReviewQueue();
  const evidence = { detailCaptured: true, descriptors: ['sparse'] };
  const [first, next, heard] = ['First', 'Next', 'Heard'].map((name) => makeAlbum(`${name} Artist`, `${name} Album`, ['Ambient'], evidence)) as [Album, Album, Album];
  const written: string[] = [];
  const client: LlmClient = {
    completeJson: async ({ user, schema }) => {
      const { album } = JSON.parse(user);
      written.push(album.title);
      return schema.parse({
        shortReview: '安静稀疏的氛围音乐，声音留得很空。',
        longReview: '【声音质地】原页描述词指出了专辑的疏朗质感，这构成了输入对声音的具体描述，也是本条提炼的依据。'
      });
    },
    checkConnection: async () => { throw new Error('Unexpected connection check'); }
  };
  try {
    saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true });
    store.saveAlbums([first, next, heard]);
    await generateAlbumAiReview(store, heard, client);
    // The note was written for older evidence, but the album has been listened to since.
    store.database.prepare("UPDATE album_reviews_ai SET evidence_hash = 'old'").run();
    store.saveAlbums([first, next, { ...heard, listeningStatus: 'listened' }]);
    written.length = 0;
    queue.enqueueSelected(store, client);
    queue.enqueueUpcoming(store, client, [next]);
    await vi.waitFor(() => expect(readAiReviewsMap(store).size).toBe(3));
    await queue.stop();
    expect(written).toEqual([first.title, next.title]);
  } finally {
    await queue.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('warns and processes the next queued review after generation fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-review-queue-failure-'));
  const store = new Store(dir);
  const queue = new ReviewQueue();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const first = makeAlbum('First Artist', 'First Album', ['Ambient'], { detailCaptured: true, descriptors: ['sparse'] });
  const second = makeAlbum('Second Artist', 'Second Album', ['Ambient'], { detailCaptured: true, descriptors: ['sparse'] });
  const attempts: string[] = [];
  try {
    saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true });
    store.saveAlbums([first, second]);
    const result = queue.enqueueSelected(store, {
      completeJson: async ({ user, schema }) => {
        const { album } = JSON.parse(user);
        attempts.push(album.title);
        if (album.title === first.title) throw new Error('Fixture review failure');
        return schema.parse({
          shortReview: '原页描述词体现了这张专辑的疏朗质感。',
          longReview: '【声音质地】原页描述词指出了专辑的疏朗质感，这构成了输入对声音的具体描述，也是本条提炼的依据。'
        });
      },
      checkConnection: async () => { throw new Error('Unexpected connection check'); }
    });
    expect(result.queuedCount).toBe(2);
    await vi.waitFor(() => expect(readAiReviewsMap(store).has(second.id)).toBe(true));
    expect(attempts).toEqual([first.title, second.title]);
    expect(readAiReviewsMap(store).has(first.id)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(first.title), 'Fixture review failure');
  } finally {
    await queue.stop();
    warn.mockRestore();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('isolates failed source descriptors under shared array references without deleting ok-source matches', () => {
  const sharedError = ['abrasive', 'noisy'];
  const errorOnlyAlbum = makeAlbum('Error Act', 'Bad Capture', ['Rock']);
  errorOnlyAlbum.descriptors = sharedError;
  errorOnlyAlbum.sources = [
    { ...errorOnlyAlbum.sources[0]!, status: 'error', descriptors: sharedError }
  ];
  expect(getEffectiveAlbumDescriptors(errorOnlyAlbum)).toEqual([]);
  expect(resolveAlbumVocabEvidence(errorOnlyAlbum).sonicPoles.size).toBe(0);

  const sharedOk = ['ethereal', 'lush'];
  const mixedAlbum = makeAlbum('Mixed Act', 'Shared Ref', ['Dream Pop']);
  mixedAlbum.descriptors = sharedOk;
  mixedAlbum.sources = [
    { ...mixedAlbum.sources[0]!, status: 'ok', descriptors: sharedOk },
    { ...mixedAlbum.sources[1]!, status: 'error', descriptors: ['ethereal', 'abrasive'] }
  ];
  expect(getEffectiveAlbumDescriptors(mixedAlbum)).toEqual(['ethereal', 'lush']);
  const evidence = resolveAlbumVocabEvidence(mixedAlbum);
  expect(evidence.sonicPoles.has('atmospheric')).toBe(true);
  expect(evidence.sonicPoles.has('raw_abrasive')).toBe(false);

  const cleanVersion = structuredClone(mixedAlbum);
  cleanVersion.sources = [cleanVersion.sources[0]!];
  expect(computeAlbumEvidenceHash(mixedAlbum)).toBe(computeAlbumEvidenceHash(cleanVersion));
});

it('invalidates stale cross-month drafts, allows over-limit description edits, and enforces cap on PUT additions', async ({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2027-02-10T04:00:00Z'));
  onTestFinished(() => { vi.useRealTimers(); });

  const dir = mkdtempSync(join(tmpdir(), 'relay-monthly-draft-guards-'));
  const prevAlbum = makeAlbum('Prev Artist', 'Prev Album', ['Ambient'], { rymScore: 3.9, aotyScore: 86 });
  prevAlbum.admittedMonth = '2027-01';
  const cur1 = makeAlbum('Cur Artist 1', 'Cur Album 1', ['Shoegaze'], { rymScore: 4.0, aotyScore: 88 });
  cur1.admittedMonth = '2027-02';
  const cur2 = makeAlbum('Cur Artist 2', 'Cur Album 2', ['Dream Pop'], { rymScore: 3.95, aotyScore: 87 });
  cur2.admittedMonth = '2027-02';
  const cur3 = makeAlbum('Cur Artist 3', 'Cur Album 3', ['Folk'], { rymScore: 3.9, aotyScore: 85 });
  cur3.admittedMonth = '2027-02';
  const candidate = makeAlbum('New Candidate', 'Fresh LP', ['Post-Rock'], { rymScore: 3.85, aotyScore: 84 });

  const seed = new Store(dir);
  seed.saveSettings({
    ...defaultSettings,
    playlist: { ...defaultSettings.playlist, maxAlbumsPerMonth: 2, aiCurated: false, aiDescription: false }
  });
  seed.saveAlbums([prevAlbum, cur1, cur2, cur3, candidate]);
  seed.savePlaylist({
    month: '2027-01',
    id: 'pl-jan',
    originalId: 101,
    name: '高分新专辑｜2027-01',
    url: 'https://music.163.com/#/playlist?id=101',
    albumIds: [prevAlbum.id],
    trackCount: 1,
    description: '一月原简介',
    updatedAt: '2027-01-31T00:00:00Z'
  });
  seed.savePlaylist({
    month: '2027-02',
    id: 'pl-feb',
    originalId: 102,
    name: '高分新专辑｜2027-02',
    url: 'https://music.163.com/#/playlist?id=102',
    albumIds: [cur1.id, cur2.id, cur3.id],
    trackCount: 3,
    description: '二月原简介',
    updatedAt: '2027-02-05T00:00:00Z'
  });
  // Seed a stale cross-month draft from 2027-01
  seed.setValue('latest-monthly-ai-draft', JSON.stringify({
    month: '2027-01',
    playlistName: '高分新专辑｜2027-01',
    engine: 'heuristic',
    description: '过期的上月草稿',
    admitted: [{ albumId: prevAlbum.id, artist: prevAlbum.artist, title: prevAlbum.title, decision: 'retained', reason: '一月保留' }],
    held: [],
    generatedAt: '2027-01-28T00:00:00Z'
  }));
  seed.close();

  const updatedDescs = new Map<string, string>();
  const cmd: CommandRunner = async (args) => {
    if (args[0] === 'playlist' && args[1] === 'updateDesc') {
      updatedDescs.set(args[args.indexOf('--playlistId') + 1]!, args[args.indexOf('--desc') + 1] ?? '');
      return { code: 200, data: {} };
    }
    return { code: 200, data: {} };
  };
  const netease = new NeteaseClient(dir, { command: cmd });
  const app = await createApp({ dataDir: dir, scheduler: false, netease });
  try {
    const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'draft-guard-password' } });
    const headers = { cookie: setup.headers['set-cookie'] as string };

    // 1. Cross-month stale draft is rebuilt to 2027-02 and never touches 2027-01 playlist
    const rewriteRes = await app.inject({ method: 'POST', url: '/api/playlists/draft/rewrite-description', headers, payload: {} });
    expect(rewriteRes.statusCode).toBe(200);
    expect(rewriteRes.json().draft.month).toBe('2027-02');

    // 2. Even when already over limit (3 > maxAlbums 2), pure description edit via PUT and sync succeeds (200)
    // and keeps all 3 retained items as 'retained' without moving any to 'held'
    const putDescRes = await app.inject({
      method: 'PUT',
      url: '/api/playlists/draft',
      headers,
      payload: { admittedIds: [cur1.id], description: '已超限但仅修改二月歌单导语。' }
    });
    expect(putDescRes.statusCode).toBe(200);
    expect(putDescRes.json().draft.month).toBe('2027-02');
    expect(putDescRes.json().draft.admitted.map((i: { albumId: string; decision: string }) => [i.albumId, i.decision])).toEqual([
      [cur1.id, 'retained'],
      [cur2.id, 'retained'],
      [cur3.id, 'retained']
    ]);
    expect(putDescRes.json().draft.held.map((i: { albumId: string }) => i.albumId)).not.toContain(cur2.id);

    // Sync description update against 2027-02 playlist (after resetting draft back to 2027-01 to verify sync cross-month rebuild too)
    const verifyStore = new Store(dir);
    verifyStore.setValue('latest-monthly-ai-draft', JSON.stringify({
      month: '2027-01',
      playlistName: '高分新专辑｜2027-01',
      engine: 'heuristic',
      description: '再次模拟上月旧草稿',
      admitted: [{ albumId: prevAlbum.id, artist: prevAlbum.artist, title: prevAlbum.title, decision: 'retained', reason: '一月保留' }],
      held: [],
      generatedAt: '2027-01-28T00:00:00Z'
    }));
    verifyStore.close();

    const syncDescRes = await app.inject({
      method: 'POST',
      url: '/api/playlists/draft/sync',
      headers,
      payload: { description: '仅同步二月新导语，绝不改一月歌单。' }
    });
    expect(syncDescRes.statusCode).toBe(200);
    expect(syncDescRes.json().mode).toBe('description_updated');
    expect(syncDescRes.json().playlist.month).toBe('2027-02');
    expect(updatedDescs.get('pl-feb')).toBe('仅同步二月新导语，绝不改一月歌单。');
    expect(updatedDescs.has('pl-jan')).toBe(false);

    // 3. Attempting to add a new album via PUT (even omitting retained IDs) is blocked with 400
    const putAddOverLimit = await app.inject({
      method: 'PUT',
      url: '/api/playlists/draft',
      headers,
      payload: { admittedIds: [candidate.id], description: '试图绕过 retainedIds 强塞新专。' }
    });
    expect(putAddOverLimit.statusCode).toBe(400);
    expect(putAddOverLimit.json()).toEqual({ error: '本月歌单最多收录 2 张专辑' });
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
