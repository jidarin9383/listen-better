import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_AI_SETTINGS, saveAiSettings } from '../server/ai/client.js';
import { createApp } from '../server/app.js';
import { saveTasteCalibration } from '../server/personal/calibration.js';
import { albumId, decide, defaultSettings } from '../server/policy.js';
import { generateRecommendations } from '../server/recommendations/ranker.js';
import { Runner } from '../server/runner.js';
import { Store } from '../server/store.js';
import { buildAlbumInlineKeyboard, formatLongReviewMessages, formatTelegramAlbumMessage } from '../server/telegram/formatter.js';
import { createFetchWithOptionalProxy, redactBotToken, TelegramService, type TelegramPatrolHealthSummary } from '../server/telegram/service.js';
import type { Album } from '../shared/types.js';

function makeAlbum(artist: string, title: string, opts: { coverUrl?: string } = {}): Album {
  const now = new Date().toISOString();
  const releaseDate = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
  const album: Album = {
    id: albumId(artist, title),
    artist,
    title,
    releaseDate,
    format: 'LP',
    coverUrl: opts.coverUrl ?? 'https://is1-ssl.mzstatic.com/image/thumb/x/300x300bb.jpg',
    genres: ['Dream Pop', 'Shoegaze'],
    descriptors: ['ethereal', 'lush'],
    excluded: false,
    sources: [
      {
        source: 'rym',
        score: 3.9,
        scale: 5,
        votes: 2200,
        votesDisplay: '2.2k',
        url: `https://rateyourmusic.com/release/album/x/${albumId(artist, title)}/`,
        observedAt: now,
        status: 'ok',
        collectionMethod: 'browser-capture',
        detailCaptured: true,
        descriptors: ['ethereal']
      },
      {
        source: 'aoty',
        score: 85,
        scale: 100,
        votes: 1400,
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

describe('Phase 2: Telegram Bot formatter, proxy/redaction, binding & feedback callbacks', () => {
  it('escapes HTML, gates AI review on full evidence, and enforces NetEase -> Spotify -> YouTube Music order', () => {
    const alb = makeAlbum('Tom & <Jerry>', 'Neon "Dreams"');
    const noReviewMsg = formatTelegramAlbumMessage({
      album: {
        ...alb,
        aiReview: {
          albumId: alb.id,
          evidenceHash: 'h',
          evidenceLevel: 'scores_only',
          shortReview: 'SHOULD NOT APPEAR',
          longReview: 'SHOULD NOT APPEAR',
          model: 'test',
          generatedAt: new Date().toISOString()
        }
      },
      slotType: 'preference',
      reasons: ['契合你偏爱的 Dream Pop']
    });
    expect(noReviewMsg).toContain('Tom &amp; &lt;Jerry&gt; — Neon &quot;Dreams&quot;');
    expect(noReviewMsg).not.toContain('SHOULD NOT APPEAR');
    expect(formatTelegramAlbumMessage({ album: alb })).not.toMatch(/\n\n|等待扩展补抓|📝/);
    expect(formatLongReviewMessages(alb)).toEqual(['暂无基于原页乐评素材生成的 AI 乐评（为避免编造，仅在采集到原页乐评素材后展示）。']);
    const idxNcm = noReviewMsg.indexOf('网易云音乐');
    const idxSp = noReviewMsg.indexOf('Spotify');
    const idxYt = noReviewMsg.indexOf('YouTube Music');
    expect(idxNcm).toBeGreaterThan(-1);
    expect(idxNcm).toBeLessThan(idxSp);
    expect(idxSp).toBeLessThan(idxYt);

    const fullMsg = formatTelegramAlbumMessage({
      album: {
        ...alb,
        aiReview: {
          albumId: alb.id,
          evidenceHash: 'h2',
          evidenceLevel: 'full',
          shortReview: '雾面吉他与空灵合成器层次分明。',
          longReview: '【声音质地】层次分明。',
          model: 'test',
          generatedAt: new Date().toISOString()
        }
      }
    });
    expect(fullMsg).toContain('📝 雾面吉他与空灵合成器层次分明。');

    const kb = buildAlbumInlineKeyboard({
      ...alb,
      aiReview: {
        albumId: alb.id,
        evidenceHash: 'h2',
        evidenceLevel: 'full',
        shortReview: '短评',
        longReview: '长评',
        model: 'test',
        generatedAt: new Date().toISOString()
      }
    });
    const callbacks = kb.inline_keyboard.flat().map((b) => ('callback_data' in b ? b.callback_data : 'url' in b ? b.url : ''));
    expect(kb.inline_keyboard[0]).toEqual([
      { text: '❤️ 喜欢', callback_data: `fb:like:${alb.id}` },
      { text: '✅ 听过', callback_data: `fb:listened:${alb.id}` },
      { text: '🔖 想听', callback_data: `fb:save:${alb.id}` },
      { text: '👎 不合口味', callback_data: `fb:dislike:${alb.id}` }
    ]);
    expect(buildAlbumInlineKeyboard(alb, { showReasonTags: true }).inline_keyboard.at(-1)).toEqual([
      { text: '⏭️ 仅跳过', callback_data: `fb:skip:${alb.id}` },
      { text: '✅ 完成', callback_data: `fbr:done:${alb.id}` }
    ]);
    expect(callbacks).toContain(`rv:${alb.id}`);

    expect(redactBotToken('Fetch https://api.telegram.org/bot123456:ABCDEF_secret_token_999/getMe failed', '123456:ABCDEF_secret_token_999')).not.toContain(
      'ABCDEF_secret_token_999'
    );
  });

  it('masks bot token in HTTP API, handles /bind + inline feedback callbacks, deduplicates pushes, and throttles challenge alerts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-tg-service-'));
    const alb1 = makeAlbum('Soft Halo', 'Glass Garden');
    const alb2 = makeAlbum('Echo Drift', 'Night Train', { coverUrl: 'https://cdn2.albumoftheyear.org/blocked.jpg' });
    const seed = new Store(dir);
    seed.saveAlbums([alb1, alb2]);
    seed.database
      .prepare(
        `INSERT INTO album_reviews_ai(album_id, evidence_hash, evidence_level, short_review, long_review, audience_summary, critic_summary, model, generated_at)
         VALUES (?, ?, 'full', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        alb1.id,
        'hash-1',
        '通透合成器铺底下的自赏旋律。',
        '【声音质地】音色清澈而有空气感。',
        '乐迷普遍称赞编曲。',
        '暂无媒体短评。',
        'qwen-test',
        new Date().toISOString()
      );
    seed.close();

    const tgCalls: { method: string; body: Record<string, unknown> }[] = [];
    let nextMsgId = 100;
    const fakeToken = '987654321:AAFakeBotTokenForUnitTestingOnly123';
    const mockTelegramFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('itunes.apple.com') || url.includes('api.deezer.com')) {
        return new Response(JSON.stringify({ results: [], data: [] }), { status: 200 });
      }
      if (url.includes('blocked.jpg')) {
        return new Response('Forbidden', { status: 403 });
      }
      const method = url.split('/').pop() ?? '';
      let body: Record<string, unknown> = {};
      if (typeof init?.body === 'string') {
        try {
          body = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          body = {};
        }
      }
      tgCalls.push({ method, body });

      if (method === 'getMe') {
        return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: 'ListenBetter', username: 'lb_test_bot' } }), { status: 200 });
      }
      if (method === 'sendPhoto') {
        // Simulate blocked photo upload on alb2 to verify fallback to sendMessage
        if (String(body.photo ?? '').includes('blocked.jpg')) {
          return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: failed to get HTTP URL content' }), { status: 400 });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: ++nextMsgId, chat: { id: 424242, type: 'private' }, date: 1 } }), { status: 200 });
      }
      if (method === 'sendMessage') {
        return new Response(JSON.stringify({ ok: true, result: { message_id: ++nextMsgId, chat: { id: 424242, type: 'private' }, date: 1, text: body.text } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    });

    const app = await createApp({ dataDir: dir, scheduler: false, telegramFetch: mockTelegramFetch as unknown as typeof fetch });
    try {
      const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'telegram-test-password' } });
      const cookie = setup.headers['set-cookie'] as string;

      const saveRes = await app.inject({
        method: 'PUT',
        url: '/api/telegram',
        headers: { cookie },
        payload: {
          enabled: true,
          botToken: fakeToken,
          chatId: '',
          apiBaseUrl: 'https://api.telegram.org/',
          proxyUrl: '',
          scheduledPush: { enabled: true, hour: 19, minute: 0, daysOfWeek: [1, 3, 5], maxAlbums: 2, waitForAiReview: false },
          instantPush: { enabled: true, quietStartHour: 23, quietEndHour: 9 },
          challengeAlerts: true
        }
      });
      expect(saveRes.statusCode).toBe(200);
      expect(saveRes.json().settings.hasBotToken).toBe(true);
      expect(saveRes.json().settings.apiBaseUrl).toBe('https://api.telegram.org');
      expect(JSON.stringify(saveRes.json())).not.toContain(fakeToken);

      const checkRes = await app.inject({ method: 'POST', url: '/api/telegram/check', headers: { cookie }, payload: {} });
      expect(checkRes.statusCode).toBe(200);
      expect(checkRes.json()).toMatchObject({ ok: true, botUsername: '@lb_test_bot' });

      const bindRes = await app.inject({ method: 'POST', url: '/api/telegram/bind-code', headers: { cookie } });
      expect(bindRes.statusCode).toBe(200);
      const bindCode = bindRes.json().code as string;
      expect(bindCode).toMatch(/^\d{6}$/);

      // Use TelegramService directly with same store & mock fetch for update injection tests
      const checkStore = new Store(dir);
      const tgSvc = new TelegramService({ store: checkStore, fetchImpl: mockTelegramFetch as unknown as typeof fetch, enablePolling: false });

      // Foreign /picks before binding is ignored
      await tgSvc.handleUpdate({
        update_id: 1,
        message: {
          message_id: 1,
          date: 1,
          chat: { id: 999999, type: 'private', first_name: 'Stranger' },
          from: { id: 999999, is_bot: false, first_name: 'Stranger' },
          text: '/picks',
          entities: [{ type: 'bot_command', offset: 0, length: 6 }]
        }
      });
      expect(tgCalls.filter((c) => c.method === 'sendMessage' && c.body.chat_id === 999999)).toHaveLength(0);

      // /bind <code> locks chat 424242
      await tgSvc.handleUpdate({
        update_id: 2,
        message: {
          message_id: 2,
          date: 1,
          chat: { id: 424242, type: 'private', first_name: 'Owner' },
          from: { id: 424242, is_bot: false, first_name: 'Owner' },
          text: `/bind ${bindCode}`,
          entities: [{ type: 'bot_command', offset: 0, length: 5 }]
        }
      });
      expect(tgSvc.getSettings().chatId).toBe('424242');

      // Push scheduled picks (alb1 uses sendPhoto, alb2 falls back cleanly to sendMessage)
      const firstPush = await tgSvc.pushPicks('scheduled_pick', { maxAlbums: 2 });
      expect(firstPush.sentCount).toBe(2);

      // Deduplication prevents re-pushing already delivered albums
      const secondPush = await tgSvc.pushPicks('scheduled_pick', { maxAlbums: 2 });
      expect(secondPush.sentCount).toBe(0);

      // Inline callback: fb:dislike -> switches markup to reason tags -> fbr:wrong_genre writes signal with reasonTags
      await tgSvc.handleUpdate({
        update_id: 3,
        callback_query: {
          id: 'cb-1',
          from: { id: 424242, is_bot: false, first_name: 'Owner' },
          chat_instance: 'ci-1',
          message: {
            message_id: 101,
            date: 1,
            chat: { id: 424242, type: 'private', first_name: 'Owner' },
            text: 'card'
          },
          data: `fb:dislike:${alb1.id}`
        }
      });
      await tgSvc.handleUpdate({
        update_id: 4,
        callback_query: {
          id: 'cb-2',
          from: { id: 424242, is_bot: false, first_name: 'Owner' },
          chat_instance: 'ci-1',
          message: {
            message_id: 101,
            date: 1,
            chat: { id: 424242, type: 'private', first_name: 'Owner' },
            text: 'card'
          },
          data: `fbr:wrong_genre:${alb1.id}`
        }
      });

      const updatedAlb = checkStore.albums().find((a) => a.id === alb1.id)!;
      expect(updatedAlb.listeningStatus).toBe('disliked');
      const sigRow = checkStore.database
        .prepare('SELECT reaction, context, reason_tags_json FROM preference_signals WHERE candidate_id = ? ORDER BY rowid DESC LIMIT 1')
        .get(alb1.id) as { reaction: string; context: string; reason_tags_json: string };
      expect(sigRow.reaction).toBe('disliked');
      expect(sigRow.context).toBe('telegram-bot');
      expect(JSON.parse(sigRow.reason_tags_json)).toEqual(['wrong_genre']);

      // Inline callback: rv:<albumId> sends AI long review
      const prevSendCount = tgCalls.filter((c) => c.method === 'sendMessage').length;
      await tgSvc.handleUpdate({
        update_id: 5,
        callback_query: {
          id: 'cb-3',
          from: { id: 424242, is_bot: false, first_name: 'Owner' },
          chat_instance: 'ci-1',
          message: {
            message_id: 101,
            date: 1,
            chat: { id: 424242, type: 'private', first_name: 'Owner' },
            text: 'card'
          },
          data: `rv:${alb1.id}`
        }
      });
      const newMsgs = tgCalls.filter((c) => c.method === 'sendMessage').slice(prevSendCount);
      expect(newMsgs.some((m) => String(m.body.text).includes('音色清澈而有空气感'))).toBe(true);

      // Challenge alert deduplicates within 24 hours per source
      const sent1 = await tgSvc.notifyChallenge({
        source: 'rym',
        state: 'challenge',
        message: '验证',
        url: 'https://rateyourmusic.com/charts/top/album/2026/1/',
        at: new Date().toISOString()
      });
      const sent2 = await tgSvc.notifyChallenge({
        source: 'rym',
        state: 'challenge',
        message: '验证',
        url: 'https://rateyourmusic.com/charts/top/album/2026/1/',
        at: new Date().toISOString()
      });
      expect(sent1).toBe(true);
      expect(sent2).toBe(false);

      await tgSvc.stop();
      checkStore.close();
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('bridges non-native AbortSignal instances from grammy so Node 24 native fetch accepts them and forwards aborts', async () => {
    const receivedSignals: unknown[] = [];
    const strictFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal && !(init.signal instanceof AbortSignal)) {
        throw new TypeError('RequestInit: Expected signal to be an instance of AbortSignal');
      }
      receivedSignals.push(init?.signal);
      return new Response(
        JSON.stringify({ ok: true, result: { id: 1001, is_bot: true, first_name: 'LB', username: 'lb_test_bot' } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const dir = mkdtempSync(join(tmpdir(), 'lb-tg-signal-'));
    const store = new Store(dir);
    try {
      const svc = new TelegramService({
        store,
        fetchImpl: strictFetch as unknown as typeof fetch,
        enablePolling: false
      });
      const check = await svc.checkConnection({ botToken: '123456:fake_token_signal_check' });
      expect(check).toMatchObject({ ok: true, botUsername: '@lb_test_bot' });
      expect(receivedSignals[0]).toBeInstanceOf(AbortSignal);

      // Verify abort propagation across a foreign AbortSignal object
      let listener: (() => void) | undefined;
      const foreignSignal = {
        aborted: false,
        addEventListener: (_type: string, cb: () => void) => {
          listener = cb;
        },
        removeEventListener: vi.fn()
      };
      const wrappedFetch = await createFetchWithOptionalProxy('', strictFetch as unknown as typeof fetch);
      await wrappedFetch('https://api.telegram.org/bot123/getMe', { signal: foreignSignal as unknown as AbortSignal });
      const bridgedSignal = receivedSignals[1] as AbortSignal;
      expect(bridgedSignal).toBeInstanceOf(AbortSignal);
      expect(bridgedSignal.aborted).toBe(false);
      listener?.();
      expect(bridgedSignal.aborted).toBe(true);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('arms scheduled cron immediately on /bind and updates schedule when timezone changes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-tg-bind-cron-'));
    const store = new Store(dir);
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/getMe')) {
        return new Response(JSON.stringify({ ok: true, result: { id: 1, is_bot: true, first_name: 'LB', username: 'lb_cron_bot' } }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, chat: { id: 4242, type: 'private' }, date: 1 } }), { status: 200 });
    });
    const svc = new TelegramService({
      store,
      fetchImpl: mockFetch as unknown as typeof fetch,
      enablePolling: false
    });
    try {
      await svc.saveSettings({
        enabled: true,
        botToken: '123456:fake_token_for_cron_test',
        chatId: '',
        scheduledPush: { enabled: true, hour: 19, minute: 0, daysOfWeek: [0, 1, 2, 3, 4, 5, 6], maxAlbums: 3, waitForAiReview: true }
      });
      expect(svc.nextScheduledPush()).toBeNull();

      const bind = svc.issueBindCode();
      await svc.handleUpdate({
        update_id: 10,
        message: {
          message_id: 10,
          date: 1,
          chat: { id: 4242, type: 'private', first_name: 'Owner' },
          from: { id: 4242, is_bot: false, first_name: 'Owner' },
          text: `/bind ${bind.code}`,
          entities: [{ type: 'bot_command', offset: 0, length: 5 }]
        }
      });

      const firstRun = svc.nextScheduledPush();
      expect(firstRun).toBeTruthy();
      expect(Number.isFinite(Date.parse(firstRun!))).toBe(true);

      const curSettings = store.settings();
      store.saveSettings({
        ...curSettings,
        schedule: { ...curSettings.schedule, timezone: 'America/New_York' }
      });
      svc.reconfigureSchedule();

      const nyRun = svc.nextScheduledPush();
      expect(nyRun).toBeTruthy();
      expect(nyRun).not.toBe(firstRun);
    } finally {
      await svc.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('logs redacted polling errors, reconnects automatically, and stops cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-tg-reconnect-'));
    const store = new Store(dir);
    const fakeToken = '99887766:AAFakeReconnectSecretTokenXYZ123456';
    let getMeCount = 0;
    let pollWaiters: (() => void)[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = String(input).split('/').pop() ?? '';
      if (method === 'getMe') {
        getMeCount++;
        if (getMeCount === 1) {
          return new Response(
            JSON.stringify({
              ok: false,
              error_code: 401,
              description: `Unauthorized: bot${fakeToken}`
            }),
            { status: 401 }
          );
        }
        return new Response(
          JSON.stringify({ ok: true, result: { id: 2, is_bot: true, first_name: 'LB', username: 'lb_retry_bot' } }),
          { status: 200 }
        );
      }
      if (method === 'getUpdates') {
        const parsedBody = typeof init?.body === 'string' ? (JSON.parse(init.body) as { timeout?: number }) : {};
        if (!init?.signal || !parsedBody.timeout) {
          return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
        }
        await new Promise<void>((resolve) => {
          if (init.signal!.aborted) {
            resolve();
            return;
          }
          init.signal!.addEventListener('abort', () => resolve(), { once: true });
          pollWaiters.push(resolve);
        });
        return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});

    const svc = new TelegramService({
      store,
      fetchImpl: mockFetch as unknown as typeof fetch,
      enablePolling: true,
      reconnectBaseDelayMs: 20
    });
    try {
      await svc.saveSettings({ enabled: true, botToken: fakeToken, chatId: '10001' });
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const st = svc.getStatus();
        if (st.connected && st.running) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const st = svc.getStatus();
      expect(st.connected).toBe(true);
      expect(st.running).toBe(true);
      expect(getMeCount).toBeGreaterThanOrEqual(2);
      expect(errSpy).toHaveBeenCalled();
      const loggedErrors = errSpy.mock.calls.flat().join('\n');
      expect(loggedErrors).toContain('[telegram] polling error:');
      expect(loggedErrors).not.toContain(fakeToken);
    } finally {
      await svc.stop();
      for (const resolve of pollWaiters) resolve();
      pollWaiters = [];
      errSpy.mockRestore();
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('routes resolvePublicCover and fallback cover downloads through wrapped proxy fetch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-tg-cover-proxy-'));
    const alb = makeAlbum('Glass Waves', 'Harbor Light', { coverUrl: 'https://cdn2.albumoftheyear.org/blocked.jpg' });
    const store = new Store(dir);
    store.saveAlbums([alb]);

    const seenUrls: string[] = [];
    const customFetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('itunes.apple.com')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                artistName: 'Glass Waves',
                collectionName: 'Harbor Light',
                artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/x/100x100bb.jpg'
              }
            ]
          }),
          { status: 200 }
        );
      }
      if (url.includes('mzstatic.com')) {
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }
      if (url.endsWith('/sendPhoto')) {
        // First sendPhoto sends URL string (simulate Telegram server failing to fetch URL), second sends multipart FormData
        if (typeof init?.body === 'string') {
          return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: failed to get HTTP URL content' }), {
            status: 400
          });
        }
        return new Response(JSON.stringify({ ok: true, result: { message_id: 77, chat: { id: 555, type: 'private' }, date: 1 } }), {
          status: 200
        });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    });

    const globalSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('global fetch bypassed customFetch'));
    const svc = new TelegramService({
      store,
      fetchImpl: customFetchMock as unknown as typeof fetch,
      enablePolling: false
    });
    try {
      await svc.saveSettings({ enabled: true, botToken: '123456:fake_cover_token', chatId: '555' });
      const res = await svc.pushPicks('manual_pick', { maxAlbums: 1 });
      expect(res.sentCount).toBe(1);
      expect(seenUrls.some((u) => u.includes('itunes.apple.com'))).toBe(true);
      expect(seenUrls.some((u) => u.includes('mzstatic.com') && u.includes('300x300bb.jpg'))).toBe(true);
      expect(globalSpy).not.toHaveBeenCalled();
    } finally {
      globalSpy.mockRestore();
      await svc.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


describe('P0-C: Telegram delivery and patrol health', () => {
  let dir: string;
  let store: Store;
  let svc: TelegramService;
  let health: TelegramPatrolHealthSummary;
  let calls: { method: string; body: Record<string, unknown> }[];
  let rejectNextMessage: boolean;

  const fetchTelegram: typeof fetch = async (input, init) => {
    const method = String(input).split('/').at(-1) ?? '';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    calls.push({ method, body });
    if (method === 'sendMessage' && rejectNextMessage) {
      rejectNextMessage = false;
      return Response.json({ ok: false, error_code: 400, description: 'Test delivery rejected' }, { status: 400 });
    }
    return Response.json({ ok: true, result: { message_id: calls.length } });
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'lb-tg-p0-c-'));
    store = new Store(dir);
    calls = [];
    rejectNextMessage = false;
    health = {
      checkedAt: '2026-12-27T08:00:00.000Z',
      date: '2026-12-27',
      dueServerTotal: 1,
      succeededToday: 0,
      failedToday: [{ targetId: 'error', sourceId: 'aoty', label: 'AOTY <榜单>', state: 'error', message: '请求超时' }],
      staleTargets: [{ targetId: 'stale', sourceId: 'pitchfork', label: 'Pitchfork', daysSinceSuccess: 8,
        lastSuccessAt: '2026-12-19T08:00:00.000Z', lastMessage: 'HTTP 503' }],
      majorityFailed: true
    };
    svc = new TelegramService({
      store,
      enablePolling: false,
      getPatrolHealth: () => health,
      fetchImpl: fetchTelegram
    });
    await svc.saveSettings({
      enabled: true,
      botToken: '123456:fake-p0-c-token',
      chatId: '4242',
      scheduledPush: { enabled: true, hour: 19, minute: 0, daysOfWeek: [0, 1, 2, 3, 4, 5, 6], maxAlbums: 3, waitForAiReview: true }
    });
  });

  afterEach(async () => {
    await svc.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function clickFeedback(data: string, updateId = 1, messageId = 1) {
    return svc.handleUpdate({
      update_id: updateId,
      callback_query: {
        id: `feedback-${updateId}`,
        from: { id: 4242, is_bot: false, first_name: 'Owner' },
        chat_instance: 'feedback-chat',
        message: {
          message_id: messageId,
          date: 1,
          chat: { id: 4242, type: 'private', first_name: 'Owner' },
          text: 'card'
        },
        data
      }
    });
  }

  it.each([
    { action: 'like', status: 'liked', queueState: 'listened', reaction: 'liked', slotType: 'preference' },
    { action: 'listened', status: 'listened', queueState: 'listened', reaction: null, slotType: 'exploration' },
    { action: 'dislike', status: 'disliked', queueState: 'skipped', reaction: 'disliked', slotType: 'exploration' },
    { action: 'skip', status: 'skipped', queueState: 'skipped', reaction: null, slotType: 'preference' },
    { action: 'save', status: 'saved', queueState: 'saved', reaction: null, slotType: 'preference' }
  ])('records Telegram $action with the latest matching recommendation while sync holds the lock', async ({
    action, status, queueState, reaction, slotType
  }) => {
    const album = makeAlbum('Feedback Artist', 'Feedback Record');
    store.saveAlbums([album]);
    const now = new Date();
    const preferenceSlots = Number(slotType === 'preference');
    const explorationSlots = Number(slotType === 'exploration');
    generateRecommendations(store, {
      now: new Date(now.getTime() - 2000),
      preferenceSlots: explorationSlots,
      explorationSlots: preferenceSlots
    });
    const matchingSet = generateRecommendations(store, {
      now: new Date(now.getTime() - 1000),
      preferenceSlots,
      explorationSlots
    });
    expect(matchingSet.items[0]).toMatchObject({ album: { id: album.id }, slotType });
    generateRecommendations(store, { now, preferenceSlots: 0, explorationSlots: 0 });
    store.setValue('latest-preview', 'existing preview');
    expect(store.acquireLock('busy-sync')).toBe(true);

    try {
      await clickFeedback(`fb:${action}:${album.id}`);

      expect(store.albums()[0]?.listeningStatus).toBe(status);
      expect(store.database.prepare(`
        SELECT context, queue_state, reaction, recommendation_set_id, slot_type
        FROM preference_signals WHERE candidate_id = ?
      `).all(album.id)).toEqual([{
        context: 'telegram-bot',
        queue_state: queueState,
        reaction,
        recommendation_set_id: matchingSet.id,
        slot_type: slotType
      }]);
      expect(store.getValue('latest-preview')).toBe(queueState === 'skipped' ? '' : 'existing preview');
      expect(store.database.prepare('SELECT owner FROM job_lock WHERE id = 1').get()).toMatchObject({ owner: 'busy-sync' });
      const reply = calls.find((call) => call.method === 'answerCallbackQuery');
      expect(reply?.body.text).toEqual(expect.stringContaining(action === 'dislike' ? '已记为不合口味' : '已更新推荐模型'));
      if (action === 'listened') {
        expect(reply?.body.text).toBe('✅ 已听过 · 已更新推荐模型');
        expect(calls.find((call) => call.method === 'editMessageReplyMarkup')?.body.reply_markup).toMatchObject({
          inline_keyboard: [expect.arrayContaining([
            { text: '↩️ 撤销（✅ 已听过）', callback_data: `fb:undo:${album.id}` }
          ])]
        });
      }
    } finally {
      store.releaseLock('busy-sync');
    }
  });

  it.each(['wrong_genre', 'too_harsh', 'too_bland', 'dislike_artist'])(
    'records reason %s with recommendation context while another job holds the lock',
    async (reason) => {
      const album = makeAlbum('Feedback Artist', 'Reasons');
      store.saveAlbums([album]);
      const set = generateRecommendations(store, { preferenceSlots: 0, explorationSlots: 1 });
      expect(set.items[0]?.album.id).toBe(album.id);
      expect(store.acquireLock('busy-sync')).toBe(true);

      try {
        await clickFeedback(`fb:dislike:${album.id}`);
        await clickFeedback(`fbr:${reason}:${album.id}`, 2);
        expect(store.albums()[0]?.listeningStatus).toBe('disliked');
        expect(store.database.prepare(`
          SELECT reaction, reason_tags_json, recommendation_set_id, slot_type
          FROM preference_signals WHERE candidate_id = ? ORDER BY rowid DESC LIMIT 1
        `).get(album.id)).toEqual({
          reaction: 'disliked',
          reason_tags_json: JSON.stringify([reason]),
          recommendation_set_id: set.id,
          slot_type: 'exploration'
        });
        expect(calls.filter(({ method }) => method === 'answerCallbackQuery').at(-1)?.body.text)
          .toBe('已补充避雷原因并更新模型');
        expect(store.database.prepare('SELECT owner FROM job_lock WHERE id = 1').get())
          .toMatchObject({ owner: 'busy-sync' });
      } finally {
        store.releaseLock('busy-sync');
      }
    }
  );

  it('records unmatched feedback and restores the main keyboard on undo while the lock is held', async () => {
    const album = makeAlbum('Feedback Artist', 'Without Recommendation');
    store.saveAlbums([album]);
    generateRecommendations(store, { preferenceSlots: 0, explorationSlots: 0 });
    expect(store.acquireLock('busy-sync')).toBe(true);

    try {
      await clickFeedback(`fb:listened:${album.id}`);
      expect(store.albums()[0]?.listeningStatus).toBe('listened');
      await clickFeedback(`fb:undo:${album.id}`, 2);
      expect(store.albums()[0]?.listeningStatus).toBe('unheard');
      expect(store.database.prepare(`
        SELECT queue_state, reaction, recommendation_set_id, slot_type
        FROM preference_signals WHERE candidate_id = ? ORDER BY rowid
      `).all(album.id)).toEqual(['listened', 'unheard'].map((queue_state) => ({
        queue_state, reaction: null, recommendation_set_id: null, slot_type: null
      })));
      expect(calls.filter(({ method }) => method === 'answerCallbackQuery').map(({ body }) => body.text))
        .toEqual(['✅ 已听过 · 已更新推荐模型', '已撤销反馈']);
      expect(calls.filter(({ method }) => method === 'editMessageReplyMarkup').at(-1)?.body.reply_markup)
        .toMatchObject({ inline_keyboard: buildAlbumInlineKeyboard(album).inline_keyboard });
      expect(store.database.prepare('SELECT owner FROM job_lock WHERE id = 1').get())
        .toMatchObject({ owner: 'busy-sync' });
    } finally {
      store.releaseLock('busy-sync');
    }
  });

  function recordPlays(entries: { album: Album; evidence: string; updatedAt: string }[]): void {
    store.setValue('netease-sync-state', JSON.stringify({
      attributions: Object.fromEntries(entries.map(({ album, evidence, updatedAt }) => [album.id, {
        albumKey: album.id, artist: album.artist, title: album.title, candidateId: album.id, evidence, updatedAt
      }]))
    }));
  }

  it('asks once about the latest played album that has no verdict', async () => {
    const [older, latest, rated, exposed] = ['Older', 'Latest <Live>', 'Rated', 'Exposed'].map((title) => makeAlbum('Played Artist', title)) as [Album, Album, Album, Album];
    rated.listeningStatus = 'liked';
    store.saveAlbums([older, latest, rated, exposed]);
    recordPlays([
      { album: older, evidence: 'positive_multi_track', updatedAt: '2026-12-01T00:00:00Z' },
      { album: latest, evidence: 'positive_cross_day_replay', updatedAt: '2026-12-05T00:00:00Z' },
      { album: rated, evidence: 'positive_favorite', updatedAt: '2026-12-09T00:00:00Z' },
      { album: exposed, evidence: 'exposure', updatedAt: '2026-12-10T00:00:00Z' }
    ]);

    expect(await svc.askAboutPlayedAlbum()).toBe(true);
    const questions = () => calls.filter(({ method }) => method === 'sendMessage');
    expect(questions()).toHaveLength(1);
    expect(questions()[0]!.body.text).toContain('Latest &lt;Live&gt;');
    expect(questions()[0]!.body.reply_markup).toMatchObject({ inline_keyboard: [
      [{ callback_data: `fb:like:${latest.id}` }, { callback_data: `fb:meh:${latest.id}` }],
      [{ callback_data: `fb:dislike:${latest.id}` }, { callback_data: `fb:unsure:${latest.id}` }]
    ] });
    expect(await svc.askAboutPlayedAlbum()).toBe(true);
    expect(questions()[1]!.body.text).toContain('Older');
    expect(await svc.askAboutPlayedAlbum()).toBe(false);
    expect(questions()).toHaveLength(2);
  });

  it('records an indifferent answer and ignores an album the user did not really listen to', async () => {
    const album = makeAlbum('Played Artist', 'Answer');
    store.saveAlbums([album]);
    const signals = () => store.database.prepare('SELECT queue_state, reaction, weight FROM preference_signals').all();

    await clickFeedback(`fb:unsure:${album.id}`);
    expect(signals()).toEqual([]);
    expect(calls.some(({ method }) => method === 'editMessageReplyMarkup')).toBe(true);

    await clickFeedback(`fb:meh:${album.id}`, 2);
    expect(signals()).toEqual([{ queue_state: 'listened', reaction: 'neutral', weight: -0.4 }]);
    expect(store.albums()[0]?.listeningStatus).toBe('listened');
  });

  it('preserves acknowledged listening status after a concurrent refresh saves its results', async () => {
    const album = makeAlbum('Feedback Artist', 'During Refresh');
    store.saveAlbums([album]);
    let markRefreshStarted!: () => void;
    let finishRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => { markRefreshStarted = resolve; });
    const refreshCanFinish = new Promise<void>((resolve) => { finishRefresh = resolve; });
    const runner = new Runner(store, {
      refresh: async (_settings, existing) => {
        markRefreshStarted();
        await refreshCanFinish;
        return { albums: existing, statuses: [] };
      }
    }, { match: async () => null, sync: async () => null });

    const run = runner.start('refresh');
    try {
      await refreshStarted;
      expect(store.database.prepare('SELECT owner FROM job_lock WHERE id = 1').get())
        .toMatchObject({ owner: run.id });
      await clickFeedback(`fb:listened:${album.id}`);
      expect(calls.find(({ method }) => method === 'answerCallbackQuery')?.body.text)
        .toBe('✅ 已听过 · 已更新推荐模型');
      expect(store.albums()[0]?.listeningStatus).toBe('listened');
    } finally {
      finishRefresh();
      await runner.wait();
    }
    expect(store.runs().find(({ id }) => id === run.id)?.status).toBe('succeeded');
    expect(store.albums()[0]?.listeningStatus).toBe('listened');
  });

  it('attributes feedback to the recommendation set and slot shown on the delivered card', async () => {
    const album = makeAlbum('Feedback Artist', 'Original Card');
    store.saveAlbums([album]);
    const now = new Date();
    const deliveredSet = generateRecommendations(store, {
      now: new Date(now.getTime() - 1000), preferenceSlots: 0, explorationSlots: 1
    });
    expect(await svc.pushPicks('manual_pick')).toMatchObject({ sentCount: 1 });
    const delivery = store.database.prepare(`
      SELECT message_id FROM telegram_deliveries WHERE album_id = ? AND kind = 'manual_pick'
    `).get(album.id) as { message_id: number } | undefined;
    assert.ok(delivery);
    const newerSet = generateRecommendations(store, { now, preferenceSlots: 1, explorationSlots: 0 });
    expect(newerSet.items[0]).toMatchObject({ album: { id: album.id }, slotType: 'preference' });

    await clickFeedback(`fb:listened:${album.id}`, 1, delivery.message_id);
    expect(store.database.prepare(`
      SELECT recommendation_set_id, slot_type FROM preference_signals WHERE candidate_id = ?
    `).get(album.id)).toEqual({ recommendation_set_id: deliveredSet.id, slot_type: 'exploration' });
  });

  it('fills three slots from the eligible pool after delivering all ten snapshot albums', async () => {
    const albums = Array.from({ length: 13 }, (_, i) => makeAlbum(`Artist ${i}`, `Record ${i}`));
    store.saveAlbums(albums);
    const snapshot = generateRecommendations(store);
    expect(snapshot.items).toHaveLength(10);

    expect(await svc.pushPicks('scheduled_pick', { maxAlbums: 10 })).toMatchObject({ sentCount: 10 });
    expect(await svc.pushPicks('scheduled_pick')).toMatchObject({ sentCount: 3 });
    expect(await svc.pushPicks('scheduled_pick')).toMatchObject({ sentCount: 0 });
    const rows = store.database.prepare("SELECT album_id FROM telegram_deliveries WHERE kind = 'scheduled_pick' ORDER BY rowid")
      .all() as { album_id: string }[];
    expect(rows).toHaveLength(13);
    expect(new Set(rows.slice(0, 10).map((r) => r.album_id))).toEqual(new Set(snapshot.items.map((item) => item.album.id)));
    expect(new Set(rows.map((r) => r.album_id))).toEqual(new Set(albums.map((album) => album.id)));
  });

  it('excludes a manual pick from the next scheduled push', async () => {
    store.saveAlbums([makeAlbum('First Artist', 'First Record'), makeAlbum('Second Artist', 'Second Record')]);
    expect(await svc.pushPicks('manual_pick', { maxAlbums: 1 })).toMatchObject({ sentCount: 1 });
    expect(await svc.pushPicks('scheduled_pick')).toMatchObject({ sentCount: 1 });
    const rows = store.database.prepare('SELECT album_id, kind FROM telegram_deliveries ORDER BY rowid')
      .all() as { album_id: string; kind: string }[];
    expect(rows.map((r) => r.kind)).toEqual(['manual_pick', 'scheduled_pick']);
    const [manual, scheduled] = rows;
    assert.ok(manual && scheduled, 'Expected both manual and scheduled deliveries');
    expect(manual.album_id).not.toBe(scheduled.album_id);
  });

  it('does not deliver the same album when manual and scheduled pushes overlap', async () => {
    const album = makeAlbum('Concurrent Artist', 'Concurrent Record');
    store.saveAlbums([album]);

    await Promise.all([svc.pushPicks('manual_pick'), svc.pushPicks('scheduled_pick')]);

    const rows = store.database.prepare('SELECT kind FROM telegram_deliveries WHERE album_id = ?').all(album.id);
    expect(rows).toHaveLength(1);
  });

  it('fills an exhausted snapshot with eligible albums despite unrelated delivery kinds', async () => {
    const delivered = makeAlbum('Delivered Artist', 'Delivered Record');
    const listened = { ...makeAlbum('Listened Artist', 'Listened Record'), listeningStatus: 'listened' as const };
    store.saveAlbums([delivered, { ...listened, listeningStatus: undefined }]);
    expect(generateRecommendations(store).items).toHaveLength(2);
    const eligible = Array.from({ length: 3 }, (_, i) => makeAlbum(`Eligible Artist ${i}`, `Eligible Record ${i}`));
    const hidden = { ...makeAlbum('Hidden Artist', 'Hidden Record'), excluded: true };
    const avoided = makeAlbum('Avoided Artist', 'Avoided Record');
    const [source] = avoided.sources;
    assert.ok(source, 'Expected a source for the avoided album');
    source.rawGenres = ['Black Metal'];
    source.genreEvidenceLevel = 'album';
    store.saveAlbums([delivered, listened, hidden, avoided, ...eligible]);
    saveTasteCalibration(store, { hardAvoidances: ['extreme_metal'] });
    const insert = store.database.prepare(`INSERT INTO telegram_deliveries
      (id, album_id, chat_id, kind, delivered_at) VALUES (?, ?, '4242', ?, ?)`);
    insert.run('manual', delivered.id, 'manual_pick', health.checkedAt);
    const [challengeAlbum, healthAlbum] = eligible;
    assert.ok(challengeAlbum && healthAlbum, 'Expected albums for both unrelated delivery kinds');
    insert.run('challenge', challengeAlbum.id, 'challenge_alert', health.checkedAt);
    insert.run('health', healthAlbum.id, 'patrol_health_alert', health.checkedAt);

    expect(await svc.pushPicks('scheduled_pick')).toMatchObject({ sentCount: 3 });
    const rows = store.database.prepare("SELECT album_id FROM telegram_deliveries WHERE kind = 'scheduled_pick'").all();
    expect(rows).toEqual(expect.arrayContaining(eligible.map(({ id }) => ({ album_id: id }))));
    expect(rows).toHaveLength(3);
  });

  it('rechecks hard avoidance for albums from a saved recommendation snapshot', async () => {
    const album = makeAlbum('Metal Artist', 'Previously Recommended Record');
    const [source] = album.sources;
    assert.ok(source, 'Expected a source for the previously recommended album');
    source.rawGenres = ['Black Metal'];
    source.genreEvidenceLevel = 'album';
    store.saveAlbums([album]);
    expect(generateRecommendations(store).items.map((item) => item.album.id)).toEqual([album.id]);
    saveTasteCalibration(store, { hardAvoidances: ['extreme_metal'] });

    expect(await svc.pushPicks('scheduled_pick')).toMatchObject({ sentCount: 0 });
  });

  it.each([true, false])('orders scheduled picks with review priority=%s', async (waitForAiReview) => {
    const { scheduledPush } = svc.getSettings();
    await svc.saveSettings({ scheduledPush: { ...scheduledPush, waitForAiReview } });
    saveAiSettings(store, { ...DEFAULT_AI_SETTINGS, enabled: true });
    store.saveAlbums(Array.from({ length: 3 }, (_, i) => makeAlbum(`New Artist ${i}`, `New Record ${i}`)));
    const [first, second, reviewed] = generateRecommendations(store).items;
    assert.ok(first && second && reviewed, 'Expected three recommendations for the scheduled push');
    store.database.prepare(`INSERT INTO album_reviews_ai
      (album_id, evidence_hash, evidence_level, short_review, long_review, model, generated_at)
      VALUES (?, 'hash', 'full', '完整短评', '完整长评', 'test', ?)`)
      .run(reviewed.album.id, new Date().toISOString());

    expect(await svc.pushPicks('scheduled_pick')).toMatchObject({ sentCount: 3, skippedCount: 0 });
    const captions = calls.filter((call) => call.method === 'sendPhoto').map((call) => String(call.body.caption));
    expect(captions).toHaveLength(3);
    const expectedOrder = waitForAiReview ? [reviewed, first, second] : [first, second, reviewed];
    expectedOrder.forEach(({ album }, index) => expect(captions[index]).toContain(album.title));
    expect(captions[waitForAiReview ? 0 : 2]).toContain('完整短评');
  });

  it.each([true, false])('reports the next local push in /status with health provider=%s', async (hasHealthProvider) => {
    if (!hasHealthProvider) {
      await svc.stop();
      svc = new TelegramService({ store, enablePolling: false, fetchImpl: fetchTelegram });
    }
    const [failure] = health.failedToday;
    assert.ok(failure, 'Expected a failed patrol target');
    failure.message = 'Timeout <upstream> & retry';
    const settings = store.settings();
    const timeZone = 'America/New_York';
    store.saveSettings({ ...settings, schedule: { ...settings.schedule, timezone: timeZone } });
    svc.reconfigureSchedule();
    const nextPush = svc.nextScheduledPush();
    expect(nextPush).toBeTruthy();

    await svc.handleUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        date: 1,
        chat: { id: 4242, type: 'private', first_name: 'Owner' },
        from: { id: 4242, is_bot: false, first_name: 'Owner' },
        text: '/status',
        entities: [{ type: 'bot_command', offset: 0, length: 7 }]
      }
    });
    const status = String(calls.find((call) => call.method === 'sendMessage')?.body.text);
    if (hasHealthProvider) {
      expect(status).toContain('今日巡检：成功 0 / 到期 1，失败 1');
      expect(status).toContain('AOTY &lt;榜单&gt;');
      expect(status).toContain('Timeout &lt;upstream&gt; &amp; retry');
      expect(status).toContain('Pitchfork');
    } else {
      expect(status).toContain('今日巡检：暂无服务端数据');
    }
    expect(status).toContain(new Date(nextPush!).toLocaleString('zh-CN', { timeZone, hour12: false }));
    expect(status).not.toContain('状态正常');
  });

  it('sends one combined patrol alert and deduplicates each condition by its own period', async () => {
    const now = new Date(health.checkedAt);
    expect(await Promise.all([svc.notifyPatrolHealth(health, now), svc.notifyPatrolHealth(health, now)]))
      .toEqual([true, false]);
    expect(await svc.notifyPatrolHealth(health, now)).toBe(false);
    const messages = () => calls.filter((call) => call.method === 'sendMessage');
    expect(messages()).toHaveLength(1);
    const [combined] = messages();
    assert.ok(combined, 'Expected a combined patrol alert');
    expect(combined.body).toMatchObject({ parse_mode: 'HTML' });
    expect(combined.body.text).toContain('过半失败');
    expect(combined.body.text).toContain('Pitchfork');
    expect(combined.body.text).toContain('HTTP 503');
    const deliveries = store.database.prepare(
      "SELECT album_id, message_id, delivered_at FROM telegram_deliveries WHERE kind = 'patrol_health_alert' ORDER BY album_id"
    ).all();
    expect(deliveries).toEqual([
      { album_id: 'patrol:majority:2026-12-27', message_id: 1, delivered_at: health.checkedAt },
      { album_id: 'patrol:stale:stale:2026-12-19T08:00:00.000Z', message_id: 1, delivered_at: health.checkedAt }
    ]);

    const nextDay = { ...health, date: '2026-12-28' };
    expect(await svc.notifyPatrolHealth(nextDay, new Date('2026-12-28T08:00:00.000Z'))).toBe(true);
    const [, nextDayAlert] = messages();
    assert.ok(nextDayAlert, 'Expected a new majority-failure alert on the next day');
    expect(nextDayAlert.body.text).toContain('过半失败');
    expect(nextDayAlert.body.text).not.toContain('Pitchfork');

    const [staleTarget] = health.staleTargets;
    assert.ok(staleTarget, 'Expected a stale patrol target');
    const staleAgain = {
      ...nextDay,
      date: '2027-01-06',
      majorityFailed: false,
      failedToday: [],
      staleTargets: [{ ...staleTarget, lastSuccessAt: '2026-12-29T08:00:00.000Z' }]
    };
    expect(await svc.notifyPatrolHealth(staleAgain, new Date('2027-01-06T08:00:00.000Z'))).toBe(true);
    expect(await svc.notifyPatrolHealth(staleAgain)).toBe(false);
    expect(messages()).toHaveLength(3);
    const [, , repeatStaleAlert] = messages();
    assert.ok(repeatStaleAlert, 'Expected an alert for the new stale period');
    expect(repeatStaleAlert.body.text).toContain('Pitchfork');
    expect(repeatStaleAlert.body.text).not.toContain('过半失败');
  });

  it('retries rejected patrol alerts and escapes source labels and error details', async () => {
    const [failure] = health.failedToday;
    const [staleTarget] = health.staleTargets;
    assert.ok(failure && staleTarget, 'Expected failed and stale patrol targets');
    failure.message = 'Request <limit> & retry';
    staleTarget.label = 'Pitchfork <daily> & weekly';
    staleTarget.lastMessage = 'HTTP <503> & retry';
    rejectNextMessage = true;
    const deliveries = store.database.prepare("SELECT album_id FROM telegram_deliveries WHERE kind = 'patrol_health_alert'");

    expect(await svc.notifyPatrolHealth(health)).toBe(false);
    expect(deliveries.all()).toHaveLength(0);
    expect(await svc.notifyPatrolHealth(health)).toBe(true);
    expect(await svc.notifyPatrolHealth(health)).toBe(false);
    expect(deliveries.all()).toHaveLength(2);
    const messages = calls.filter((call) => call.method === 'sendMessage');
    expect(messages).toHaveLength(2);
    const [, retry] = messages;
    assert.ok(retry, 'Expected a retry after the rejected patrol alert');
    const alert = retry.body.text;
    expect(alert).toContain('Request &lt;limit&gt; &amp; retry');
    expect(alert).toContain('Pitchfork &lt;daily&gt; &amp; weekly');
    expect(alert).toContain('HTTP &lt;503&gt; &amp; retry');
  });
});
