import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { albumId, decide, defaultSettings } from '../server/policy.js';
import { Store } from '../server/store.js';
import { buildAlbumInlineKeyboard, formatTelegramAlbumMessage } from '../server/telegram/formatter.js';
import { createFetchWithOptionalProxy, redactBotToken, TelegramService } from '../server/telegram/service.js';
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
    expect(callbacks).toContain(`fb:like:${alb.id}`);
    expect(callbacks).toContain(`fb:dislike:${alb.id}`);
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
});
