import { randomInt, randomUUID } from 'node:crypto';
import { Cron } from 'croner';
import { Api, Bot, InputFile, type RawApi } from 'grammy';
import type { Update } from 'grammy/types';
import type { FeedbackReasonTag } from '../../shared/personal.js';
import { getSharedSourceLabel } from '../../shared/sources.js';
import type {
  Album,
  AlbumAiReview,
  ExtensionReport,
  ExtensionState,
  ListeningStatus,
  TelegramSettings,
  TelegramStatus
} from '../../shared/types.js';
import { getAiSettings } from '../ai/client.js';
import { readAiReviewsMap } from '../ai/reviews.js';
import type { AutomationCoordinator } from '../automation.js';
import { isDirectlyLoadableCover, resolvePublicCover } from '../covers.js';
import { buildListenLinks, readListenLinksCacheMap } from '../links.js';
import { recordAlbumFeedback } from '../personal/feedback.js';
import { getNeteaseSyncStatus, readNeteaseListenedAlbumIds } from '../personal/netease-sync.js';
import { computeTasteData } from '../personal/profile.js';
import { generateRecommendations, listRecommendationSets, scoreDiscoveryCandidates, scoreEligibleCandidates } from '../recommendations/ranker.js';
import type { Runner } from '../runner.js';
import type { Store } from '../store.js';
import {
  buildAlbumInlineKeyboard,
  buildRatingAskKeyboard,
  formatTelegramRatingAsk,
  escapeHtml,
  formatChallengeAlert,
  formatLongReviewMessages,
  formatPatrolHealthAlert,
  formatPatrolHealthIssues,
  formatTelegramAlbumMessage
} from './formatter.js';

const TG_SETTINGS_KEY = 'telegram-settings';
const TG_TOKEN_KEY = 'telegram-bot-token';
const TG_BIND_KEY = 'telegram-bind-code';
const TG_LAST_PUSH_KEY = 'telegram-last-push-at';
const TG_MESSAGE_CONTEXT_KEY = 'telegram-message-context';
const TG_MESSAGE_CONTEXT_LIMIT = 200;
const TG_DEFAULT_API_BASE = 'https://api.telegram.org';
const BIND_TTL_MS = 10 * 60_000;

interface TelegramMessageContext {
  albumId: string;
  recommendationSetId?: string;
  slotType: 'preference' | 'exploration';
}

export const DEFAULT_TELEGRAM_SETTINGS: Omit<TelegramSettings, 'hasBotToken'> = {
  enabled: false,
  botUsername: '',
  chatId: '',
  apiBaseUrl: TG_DEFAULT_API_BASE,
  proxyUrl: '',
  scheduledPush: {
    enabled: true,
    hour: 19,
    minute: 0,
    daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
    maxAlbums: 3,
    waitForAiReview: true
  },
  instantPush: {
    enabled: false,
    quietStartHour: 23,
    quietEndHour: 9
  },
  challengeAlerts: true
};

export function normalizeTelegramApiBaseUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return TG_DEFAULT_API_BASE;
  const parsed = new URL(trimmed);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('Telegram API 地址仅支持 http 或 https 协议');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export function normalizeTelegramProxyUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const parsed = new URL(trimmed);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('代理地址仅支持 http 或 https 协议');
  }
  return trimmed.replace(/\/+$/, '');
}

export function redactBotToken(text: string, token?: string | null): string {
  let out = text
    .replace(/bot\d{5,}:[A-Za-z0-9_-]{10,}/gi, 'bot[REDACTED]')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]');
  if (token && token.trim().length >= 8) {
    out = out.split(token.trim()).join('[REDACTED]');
  }
  return out;
}

export function isWithinQuietHours(now: Date, startHour: number, endHour: number, timezone: string): boolean {
  if (startHour === endHour) return false;
  const hourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour: '2-digit',
    hour12: false
  }).format(now);
  const hour = Number.parseInt(hourStr, 10) % 24;
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

export function formatTelegramError(err: unknown, token?: string | null, fallback = 'Telegram 请求失败'): string {
  const parts: string[] = [];
  const mainMsg = err instanceof Error ? err.message : fallback;
  if (mainMsg) parts.push(mainMsg);
  const inner = (err as { error?: unknown } | null | undefined)?.error;
  if (inner instanceof Error && inner.message && !parts.some((p) => p.includes(inner.message))) {
    parts.push(inner.message);
  }
  const cause =
    (inner as { cause?: unknown } | null | undefined)?.cause ??
    (err as { cause?: unknown } | null | undefined)?.cause;
  if (cause instanceof Error && cause.message && !parts.some((p) => p.includes(cause.message))) {
    parts.push(cause.message);
  }
  return redactBotToken(parts.join(' | ') || fallback, token);
}

export async function createFetchWithOptionalProxy(
  proxyUrl: string,
  baseFetch: typeof fetch
): Promise<typeof fetch> {
  let dispatcher: unknown = undefined;
  if (baseFetch === fetch) {
    const hasEnvProxy = Boolean(
      process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        process.env.ALL_PROXY ||
        process.env.all_proxy
    );
    if (proxyUrl) {
      const undici = await import('undici');
      dispatcher = new undici.ProxyAgent(proxyUrl);
    } else if (hasEnvProxy) {
      try {
        const undici = await import('undici');
        dispatcher = new undici.EnvHttpProxyAgent();
      } catch {
        dispatcher = undefined;
      }
    }
  }
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const cleanInit = init ? ({ ...init } as Record<string, unknown>) : {};
    if ('agent' in cleanInit) delete cleanInit.agent;
    if (dispatcher) cleanInit.dispatcher = dispatcher;

    const foreign = cleanInit.signal as
      | {
          aborted?: boolean;
          addEventListener?: (t: string, cb: () => void, o?: { once?: boolean }) => void;
          removeEventListener?: (t: string, cb: () => void) => void;
        }
      | undefined;
    let cleanup: (() => void) | undefined;
    if (foreign && !(foreign instanceof AbortSignal)) {
      const ac = new AbortController();
      if (foreign.aborted) {
        ac.abort();
      } else if (typeof foreign.addEventListener === 'function') {
        const onAbort = () => ac.abort();
        foreign.addEventListener('abort', onAbort, { once: true });
        cleanup = () => foreign.removeEventListener?.('abort', onAbort);
      }
      cleanInit.signal = ac.signal;
    }

    try {
      return await baseFetch(input, cleanInit as RequestInit);
    } catch (err) {
      cleanup?.();
      throw err;
    }
  }) as typeof fetch;
}

interface PendingBind {
  code: string;
  expiresAt: string;
}

type PickKind = 'scheduled_pick' | 'instant_pick' | 'manual_pick';
type PickOptions = { maxAlbums?: number; now?: Date };

export interface TelegramPatrolHealthSummary {
  checkedAt: string;
  date: string;
  dueServerTotal: number;
  succeededToday: number;
  failedToday: { targetId: string; sourceId: string; label: string; state: 'error' | 'challenge'; message: string }[];
  staleTargets: { targetId: string; sourceId: string; label: string; lastSuccessAt?: string; daysSinceSuccess: number | null; lastMessage?: string }[];
  majorityFailed: boolean;
}

export interface TelegramServiceDeps {
  store: Store;
  runner?: Runner;
  getExtensionState?: () => ExtensionState;
  getPatrolHealth?: () => TelegramPatrolHealthSummary;
  fetchImpl?: typeof fetch;
  enablePolling?: boolean;
  reconnectBaseDelayMs?: number;
}

export class TelegramService {
  private readonly pendingPatrolAlerts = new Set<string>();
  private readonly pushQueues = new Map<string, Promise<void>>();
  private bot: Bot | null = null;
  private pollingPromise: Promise<void> | null = null;
  private cron: Cron | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private generation = 0;
  private automation: AutomationCoordinator | null = null;
  private lastError = '';
  private connected = false;
  private running = false;
  private stopped = false;

  constructor(private readonly deps: TelegramServiceDeps) {}

  setAutomation(automation: AutomationCoordinator | null): void {
    this.automation = automation;
  }

  getBotToken(): string | null {
    const raw = this.deps.store.getValue(TG_TOKEN_KEY);
    return raw && raw.trim() ? raw.trim() : null;
  }

  getSettings(): TelegramSettings {
    const hasBotToken = Boolean(this.getBotToken());
    const raw = this.deps.store.getValue(TG_SETTINGS_KEY);
    if (!raw) return { ...structuredClone(DEFAULT_TELEGRAM_SETTINGS), hasBotToken };
    try {
      const parsed = JSON.parse(raw) as Partial<TelegramSettings>;
      return {
        enabled: Boolean(parsed.enabled),
        botUsername: typeof parsed.botUsername === 'string' ? parsed.botUsername : '',
        chatId: typeof parsed.chatId === 'string' ? parsed.chatId.trim() : '',
        apiBaseUrl: parsed.apiBaseUrl ? normalizeTelegramApiBaseUrl(parsed.apiBaseUrl) : TG_DEFAULT_API_BASE,
        proxyUrl: parsed.proxyUrl ? normalizeTelegramProxyUrl(parsed.proxyUrl) : '',
        scheduledPush: {
          enabled: parsed.scheduledPush?.enabled ?? DEFAULT_TELEGRAM_SETTINGS.scheduledPush.enabled,
          hour: parsed.scheduledPush?.hour ?? DEFAULT_TELEGRAM_SETTINGS.scheduledPush.hour,
          minute: parsed.scheduledPush?.minute ?? DEFAULT_TELEGRAM_SETTINGS.scheduledPush.minute,
          daysOfWeek: Array.isArray(parsed.scheduledPush?.daysOfWeek) && parsed.scheduledPush.daysOfWeek.length
            ? parsed.scheduledPush.daysOfWeek
            : [...DEFAULT_TELEGRAM_SETTINGS.scheduledPush.daysOfWeek],
          maxAlbums: Math.max(1, Math.min(10, parsed.scheduledPush?.maxAlbums ?? DEFAULT_TELEGRAM_SETTINGS.scheduledPush.maxAlbums)),
          waitForAiReview: parsed.scheduledPush?.waitForAiReview ?? DEFAULT_TELEGRAM_SETTINGS.scheduledPush.waitForAiReview
        },
        instantPush: {
          enabled: parsed.instantPush?.enabled ?? DEFAULT_TELEGRAM_SETTINGS.instantPush.enabled,
          quietStartHour: parsed.instantPush?.quietStartHour ?? DEFAULT_TELEGRAM_SETTINGS.instantPush.quietStartHour,
          quietEndHour: parsed.instantPush?.quietEndHour ?? DEFAULT_TELEGRAM_SETTINGS.instantPush.quietEndHour
        },
        challengeAlerts: parsed.challengeAlerts ?? DEFAULT_TELEGRAM_SETTINGS.challengeAlerts,
        hasBotToken
      };
    } catch {
      return { ...structuredClone(DEFAULT_TELEGRAM_SETTINGS), hasBotToken };
    }
  }

  private getPendingBind(): PendingBind | null {
    const raw = this.deps.store.getValue(TG_BIND_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as PendingBind;
      if (!parsed.code || !parsed.expiresAt || Date.parse(parsed.expiresAt) <= Date.now()) {
        this.deps.store.deleteValue(TG_BIND_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  getStatus(): TelegramStatus {
    const settings = this.getSettings();
    const bind = this.getPendingBind();
    const lastPushAt = this.deps.store.getValue(TG_LAST_PUSH_KEY) || undefined;
    return {
      configured: Boolean(settings.hasBotToken),
      running: this.running,
      connected: this.connected,
      ...(settings.botUsername ? { botUsername: settings.botUsername } : {}),
      ...(settings.chatId ? { boundChatId: settings.chatId } : {}),
      ...(lastPushAt ? { lastPushAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(bind ? { pendingBindCode: bind.code, pendingBindExpiresAt: bind.expiresAt } : {})
    };
  }

  async saveSettings(
    input: Partial<TelegramSettings> & { botToken?: string; clearBotToken?: boolean }
  ): Promise<TelegramSettings> {
    const current = this.getSettings();
    const apiBaseUrl = normalizeTelegramApiBaseUrl(input.apiBaseUrl ?? current.apiBaseUrl);
    const proxyUrl = normalizeTelegramProxyUrl(input.proxyUrl ?? current.proxyUrl);

    const next: Omit<TelegramSettings, 'hasBotToken'> = {
      enabled: input.enabled ?? current.enabled,
      botUsername: input.botUsername ?? current.botUsername ?? '',
      chatId: typeof input.chatId === 'string' ? input.chatId.trim() : current.chatId,
      apiBaseUrl,
      proxyUrl,
      scheduledPush: {
        enabled: input.scheduledPush?.enabled ?? current.scheduledPush.enabled,
        hour: Math.max(0, Math.min(23, Math.round(input.scheduledPush?.hour ?? current.scheduledPush.hour))),
        minute: Math.max(0, Math.min(59, Math.round(input.scheduledPush?.minute ?? current.scheduledPush.minute))),
        daysOfWeek: input.scheduledPush?.daysOfWeek?.length
          ? [...new Set(input.scheduledPush.daysOfWeek.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
          : current.scheduledPush.daysOfWeek,
        maxAlbums: Math.max(1, Math.min(10, Math.round(input.scheduledPush?.maxAlbums ?? current.scheduledPush.maxAlbums))),
        waitForAiReview: input.scheduledPush?.waitForAiReview ?? current.scheduledPush.waitForAiReview
      },
      instantPush: {
        enabled: input.instantPush?.enabled ?? current.instantPush.enabled,
        quietStartHour: Math.max(0, Math.min(23, Math.round(input.instantPush?.quietStartHour ?? current.instantPush.quietStartHour))),
        quietEndHour: Math.max(0, Math.min(23, Math.round(input.instantPush?.quietEndHour ?? current.instantPush.quietEndHour)))
      },
      challengeAlerts: input.challengeAlerts ?? current.challengeAlerts
    };

    this.deps.store.transaction(() => {
      this.deps.store.setValue(TG_SETTINGS_KEY, JSON.stringify(next));
      if (input.clearBotToken) {
        this.deps.store.deleteValue(TG_TOKEN_KEY);
      } else if (typeof input.botToken === 'string' && input.botToken.trim()) {
        this.deps.store.setValue(TG_TOKEN_KEY, input.botToken.trim());
      }
    });

    await this.restart();
    return this.getSettings();
  }

  issueBindCode(): PendingBind {
    const code = String(randomInt(100000, 1000000));
    const expiresAt = new Date(Date.now() + BIND_TTL_MS).toISOString();
    const bind: PendingBind = { code, expiresAt };
    this.deps.store.setValue(TG_BIND_KEY, JSON.stringify(bind));
    return bind;
  }

  private async createFetch(proxyUrl: string): Promise<typeof fetch> {
    return createFetchWithOptionalProxy(proxyUrl, this.deps.fetchImpl ?? fetch);
  }

  private async createApi(token: string, apiBaseUrl: string, proxyUrl: string): Promise<Api<RawApi>> {
    const customFetch = await this.createFetch(proxyUrl);
    return new Api(token, { apiRoot: apiBaseUrl, fetch: customFetch as never });
  }

  async checkConnection(draft?: {
    botToken?: string;
    clearBotToken?: boolean;
    apiBaseUrl?: string;
    proxyUrl?: string;
  }): Promise<{ ok: boolean; message: string; botUsername?: string }> {
    const saved = this.getSettings();
    const token = draft?.clearBotToken ? null : draft?.botToken?.trim() || this.getBotToken();
    if (!token) {
      return { ok: false, message: '请先填写 Telegram Bot Token' };
    }
    try {
      const apiBaseUrl = normalizeTelegramApiBaseUrl(draft?.apiBaseUrl ?? saved.apiBaseUrl);
      const proxyUrl = normalizeTelegramProxyUrl(draft?.proxyUrl ?? saved.proxyUrl);
      const api = await this.createApi(token, apiBaseUrl, proxyUrl);
      const me = await api.getMe();
      const botUsername = me.username ? `@${me.username}` : me.first_name || 'Bot';
      this.connected = true;
      this.lastError = '';
      if (!draft?.botToken && saved.botUsername !== botUsername) {
        const stored = this.getSettings();
        this.deps.store.setValue(TG_SETTINGS_KEY, JSON.stringify({ ...stored, botUsername }));
      }
      return { ok: true, message: `连接成功：${botUsername}`, botUsername };
    } catch (e) {
      const msg = formatTelegramError(e, token, 'Telegram 连接失败');
      this.connected = false;
      this.lastError = msg;
      return { ok: false, message: `连接失败：${msg}` };
    }
  }

  private async buildBotInstance(token: string, settings: TelegramSettings): Promise<Bot> {
    const customFetch = await this.createFetch(settings.proxyUrl);
    const bot = new Bot(token, {
      client: {
        apiRoot: settings.apiBaseUrl,
        fetch: customFetch as never
      }
    });

    const isAuthorizedChat = (chatId?: number | string): boolean => {
      const bound = this.getSettings().chatId;
      return Boolean(bound && chatId !== undefined && String(chatId) === bound);
    };

    const handleBindAttempt = async (chatId: number | string, rawArg: string, reply: (text: string) => Promise<unknown>) => {
      const code = rawArg.trim();
      const pending = this.getPendingBind();
      if (!pending || !code || code !== pending.code) {
        if (isAuthorizedChat(chatId)) {
          await reply('绑定码无效或已过期，请在「听点好的 → 设置 → 连接」重新生成。');
        }
        return;
      }
      const cur = this.getSettings();
      const next = { ...cur, chatId: String(chatId) };
      delete next.hasBotToken;
      this.deps.store.setValue(TG_SETTINGS_KEY, JSON.stringify(next));
      this.deps.store.deleteValue(TG_BIND_KEY);
      this.configureSchedule();
      await reply(`✅ 绑定成功！当前对话（${escapeHtml(String(chatId))}）已设为「听点好的」专属推送通道。\n\n可用指令：\n/picks — 获取最新推荐专辑\n/status — 查看资料库与巡检状态\n/sync — 立即同步网易云月度歌单`);
    };

    bot.command('bind', async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      await handleBindAttempt(chatId, ctx.match || '', (t) => ctx.reply(t, { parse_mode: 'HTML' }));
    });

    bot.command('start', async (ctx) => {
      const chatId = ctx.chat?.id;
      if (chatId === undefined) return;
      const arg = (ctx.match || '').trim();
      if (arg) {
        await handleBindAttempt(chatId, arg, (t) => ctx.reply(t, { parse_mode: 'HTML' }));
        return;
      }
      if (!isAuthorizedChat(chatId)) return;
      await ctx.reply('🎧 「听点好的」推送机器人已就绪。发送 /picks 获取最新推荐，/status 查看状态。');
    });

    bot.command('picks', async (ctx) => {
      if (!isAuthorizedChat(ctx.chat?.id)) return;
      const res = await this.pushPicks('manual_pick', { maxAlbums: this.getSettings().scheduledPush.maxAlbums });
      if (res.sentCount === 0) {
        await ctx.reply(res.message);
      }
    });

    bot.command('status', async (ctx) => {
      if (!isAuthorizedChat(ctx.chat?.id)) return;
      const albums = this.deps.store.albums();
      const selected = albums.filter((a) => !a.excluded && a.decision?.status === 'selected').length;
      const playlists = this.deps.store.playlists();
      const latestPl = playlists[0];
      const ext = this.deps.getExtensionState?.();
      const challenges = ext?.reports.filter((r) => r.state === 'challenge') ?? [];
      const health = this.deps.getPatrolHealth?.();
      const nextPush = this.nextScheduledPush();
      const timeZone = this.deps.store.settings().schedule.timezone;
      const lines = [
        '📊 <b>「听点好的」系统状态</b>',
        `• 已入选高分专辑：<b>${selected}</b> 张（总资料库 ${albums.length} 张）`,
        latestPl ? `• 最新月度歌单：《${escapeHtml(latestPl.name)}》（${latestPl.albumIds.length} 张）` : '• 最新月度歌单：暂未同步',
        ext
          ? `• Chrome 扩展：${ext.paired ? (ext.lastSeen ? `已配对（最近在线 ${escapeHtml(new Date(ext.lastSeen).toLocaleString('zh-CN'))}）` : '已配对') : '未配对'}${typeof ext.pendingDetailCount === 'number' ? ` · 待补抓详情 ${ext.pendingDetailCount} 页` : ''}`
          : '• Chrome 扩展：未知',
        `• 下次定时推送：${nextPush ? escapeHtml(new Date(nextPush).toLocaleString('zh-CN', { timeZone, hour12: false })) : '暂无计划'}`,
        health
          ? `• 今日巡检：成功 ${health.succeededToday} / 到期 ${health.dueServerTotal}，失败 ${health.failedToday.length}`
          : '• 今日巡检：暂无服务端数据'
      ];
      if (health) lines.push(...formatPatrolHealthIssues(health.failedToday, health.staleTargets));
      if (challenges.length) {
        lines.push(`• ⚠️ 待人工验证站点：${challenges.map((c) => escapeHtml(getSharedSourceLabel(c.source, 'short'))).join('、')}`);
      }
      await ctx.reply(lines.join('\n'), { parse_mode: 'HTML' });
    });

    bot.command('sync', async (ctx) => {
      if (!isAuthorizedChat(ctx.chat?.id)) return;
      if (!this.deps.runner) {
        await ctx.reply('当前服务实例未挂载自动同步器。');
        return;
      }
      try {
        const run = this.deps.runner.start('auto_sync');
        await ctx.reply(`🔄 已启动网易云月度歌单同步（任务 ID：<code>${escapeHtml(run.id.slice(0, 8))}</code>），请稍后用 /status 查看结果。`, {
          parse_mode: 'HTML'
        });
      } catch (e) {
        await ctx.reply(`无法启动同步：${escapeHtml(e instanceof Error ? e.message : '已有任务运行中')}`);
      }
    });

    bot.on('callback_query:data', async (ctx) => {
      const chatId = ctx.callbackQuery.message?.chat.id ?? ctx.chat?.id;
      if (!isAuthorizedChat(chatId)) {
        await ctx.answerCallbackQuery({ text: '未授权对话' });
        return;
      }
      const message = { chatId, messageId: ctx.callbackQuery.message?.message_id };
      const data = ctx.callbackQuery.data;
      const parts = data.split(':');
      const kind = parts[0];
      const action = kind === 'rv' ? '' : (parts[1] ?? '');
      const albumId = (kind === 'rv' ? parts.slice(1) : parts.slice(2)).join(':');
      if (!albumId) {
        await ctx.answerCallbackQuery();
        return;
      }

      const album = this.findAlbumWithExtras(albumId);
      if (!album) {
        await ctx.answerCallbackQuery({ text: '资料库中未找到该专辑' });
        return;
      }

      if (kind === 'rv') {
        await ctx.answerCallbackQuery();
        const chunks = formatLongReviewMessages(album);
        for (const chunk of chunks) {
          await ctx.reply(chunk, { parse_mode: 'HTML' });
        }
        return;
      }

      if (kind === 'fb') {
        const statusMap: Record<string, { status: ListeningStatus; label: string; reaction?: 'liked' | 'neutral' | 'disliked' }> = {
          like: { status: 'liked', label: '❤️ 已喜欢', reaction: 'liked' },
          listened: { status: 'listened', label: '✅ 已听过' },
          meh: { status: 'listened', label: '😐 一般', reaction: 'neutral' },
          save: { status: 'saved', label: '🔖 已想听' },
          dislike: { status: 'disliked', label: '👎 不合口味', reaction: 'disliked' },
          skip: { status: 'skipped', label: '⏭️ 已跳过' },
          undo: { status: 'unheard', label: '' }
        };
        if (action === 'unsure') {
          await ctx.answerCallbackQuery({ text: '好的，这张不计入口味' });
          await ctx.editMessageReplyMarkup().catch(() => {});
          return;
        }
        const mapped = statusMap[action ?? ''];
        if (!mapped) {
          await ctx.answerCallbackQuery();
          return;
        }
        const ok = this.applyAlbumStatus(album.id, mapped.status, message, mapped.reaction);
        if (!ok) {
          await ctx.answerCallbackQuery({ text: '资料库中未找到该专辑' });
          return;
        }
        if (action === 'dislike') {
          await ctx.answerCallbackQuery({ text: '已记为不合口味，可选填原因帮助模型避雷' });
          await ctx.editMessageReplyMarkup({
            reply_markup: buildAlbumInlineKeyboard(album, { showReasonTags: true })
          }).catch(() => {});
          return;
        }
        if (action === 'undo') {
          await ctx.answerCallbackQuery({ text: '已撤销反馈' });
          await ctx.editMessageReplyMarkup({
            reply_markup: buildAlbumInlineKeyboard(album)
          }).catch(() => {});
          return;
        }
        await ctx.answerCallbackQuery({ text: `${mapped.label} · 已更新推荐模型` });
        await ctx.editMessageReplyMarkup({
          reply_markup: buildAlbumInlineKeyboard(album, { feedbackDone: mapped.label })
        }).catch(() => {});
        return;
      }

      if (kind === 'fbr') {
        if (action === 'done') {
          await ctx.answerCallbackQuery({ text: '已记录你的负向偏好' });
          await ctx.editMessageReplyMarkup({
            reply_markup: buildAlbumInlineKeyboard(album, { feedbackDone: '👎 不合口味' })
          }).catch(() => {});
          return;
        }
        const validTags: FeedbackReasonTag[] = ['wrong_genre', 'too_harsh', 'too_bland', 'dislike_artist'];
        if (action && validTags.includes(action as FeedbackReasonTag)) {
          const ok = this.applyAlbumStatus(album.id, 'disliked', message, 'disliked', [action as FeedbackReasonTag]);
          if (!ok) {
            await ctx.answerCallbackQuery({ text: '资料库中未找到该专辑' });
            return;
          }
          await ctx.answerCallbackQuery({ text: '已补充避雷原因并更新模型' });
          await ctx.editMessageReplyMarkup({
            reply_markup: buildAlbumInlineKeyboard(album, { feedbackDone: '👎 已避雷' })
          }).catch(() => {});
        }
      }
    });

    return bot;
  }

  private applyAlbumStatus(
    albumId: string,
    listeningStatus: ListeningStatus,
    { chatId, messageId }: { chatId?: number; messageId?: number },
    reaction?: 'liked' | 'neutral' | 'disliked',
    reasonTags?: FeedbackReasonTag[]
  ): boolean {
    const { store } = this.deps;
    const updated = store.setUserAlbumState(albumId, { listeningStatus }, (target) => {
      let context = chatId !== undefined && messageId !== undefined
        ? this.readMessageContexts()[`${chatId}:${messageId}`]
        : undefined;
      if (context?.albumId !== albumId) {
        context = undefined;
        for (const set of listRecommendationSets(store, 6)) {
          const item = set.items.find((entry) => entry.album.id === albumId);
          if (item) {
            context = { albumId, recommendationSetId: set.id, slotType: item.slotType };
            break;
          }
        }
      }

      recordAlbumFeedback(store, target, listeningStatus, reaction, 'telegram-bot', {
        reasonTags,
        recommendationSetId: context?.recommendationSetId,
        slotType: context?.slotType
      });
      if (reaction === 'disliked') {
        store.setValue('latest-preview', '');
      }
    });
    if (updated) this.automation?.scheduleAfterTasteChange(false);
    return updated !== null;
  }

  private findAlbumWithExtras(albumId: string): Album | null {
    const album = this.deps.store.albums().find((a) => a.id === albumId);
    if (!album) return null;
    return this.decorateAlbum(album);
  }

  private decorateAlbum(
    album: Album,
    covers = this.deps.store.covers(),
    linksMap = readListenLinksCacheMap(this.deps.store),
    reviewsMap = readAiReviewsMap(this.deps.store)
  ): Album {
    const cover = isDirectlyLoadableCover(album.coverUrl) ? album.coverUrl : covers[album.id];
    const copy: Album = { ...album };
    if (cover) copy.coverUrl = cover;
    else delete copy.coverUrl;
    copy.listenLinks = buildListenLinks(copy, linksMap.get(album.id));
    copy.aiReview = reviewsMap.get(album.id) ?? null;
    return copy;
  }

  /** Exposed for offline unit tests and webhook/custom update injection. */
  async handleUpdate(update: Update): Promise<void> {
    const settings = this.getSettings();
    const token = this.getBotToken();
    if (!token) throw new Error('尚未配置 Telegram Bot Token');
    if (!this.bot) {
      this.bot = await this.buildBotInstance(token, settings);
      this.bot.botInfo = {
        id: 1,
        is_bot: true,
        first_name: 'ListenBetter',
        username: settings.botUsername?.replace(/^@/, '') || 'listen_better_bot',
        can_join_groups: false,
        can_read_all_group_messages: false,
        supports_inline_queries: false,
        can_connect_to_business: false,
        has_main_web_app: false,
        has_topics_enabled: false,
        allows_users_to_create_topics: false,
        can_manage_bots: false,
        supports_join_request_queries: false
      };
    }
    await this.bot.handleUpdate(update);
  }

  start(): void {
    this.stopped = false;
    void this.restart();
  }

  private configureSchedule(): void {
    this.cron?.stop();
    this.cron = null;
    if (this.stopped) return;
    const settings = this.getSettings();
    const token = this.getBotToken();
    if (!settings.enabled || !token || !settings.scheduledPush.enabled || !settings.chatId) return;

    const appSettings = this.deps.store.settings();
    const days = settings.scheduledPush.daysOfWeek.length ? settings.scheduledPush.daysOfWeek.join(',') : '*';
    const expr = `${settings.scheduledPush.minute} ${settings.scheduledPush.hour} * * ${days}`;
    this.cron = new Cron(expr, { timezone: appSettings.schedule.timezone, protect: true }, async () => {
      try {
        const latest = this.getSettings();
        const res = await this.pushPicks('scheduled_pick', { maxAlbums: latest.scheduledPush.maxAlbums });
        if (res.sentCount === 0 && this.lastError) {
          console.error(`[telegram] scheduled push failed: ${this.lastError}`);
        } else {
          console.info(`[telegram] scheduled push completed: sent=${res.sentCount} skipped=${res.skippedCount}`);
        }
        await this.askAboutPlayedAlbum();
      } catch (err) {
        const msg = formatTelegramError(err, this.getBotToken(), '定时推送失败');
        this.lastError = msg;
        console.error(`[telegram] scheduled push failed: ${msg}`);
      }
    });
  }

  reconfigureSchedule(): void {
    this.configureSchedule();
  }

  nextScheduledPush(): string | null {
    return this.cron?.nextRun()?.toISOString() ?? null;
  }

  private schedulePollingRetry(gen: number, errMsg: string): void {
    if (this.stopped || gen !== this.generation) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const base = this.deps.reconnectBaseDelayMs ?? 5_000;
    let delay = Math.min(300_000, base * 2 ** Math.min(this.reconnectAttempts, 6));
    if ((errMsg.includes('409') || errMsg.includes('Conflict')) && this.deps.reconnectBaseDelayMs === undefined) {
      delay = Math.max(60_000, delay);
    }
    this.reconnectAttempts++;
    console.warn(`[telegram] reconnecting polling in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempts})`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.startPolling(gen);
    }, delay);
    this.retryTimer.unref?.();
  }

  private async startPolling(gen: number): Promise<void> {
    if (this.stopped || gen !== this.generation || this.deps.enablePolling === false) return;
    const settings = this.getSettings();
    const token = this.getBotToken();
    if (!settings.enabled || !token) return;

    try {
      const bot = await this.buildBotInstance(token, settings);
      if (this.stopped || gen !== this.generation) return;
      this.bot = bot;
      this.running = true;
      this.pollingPromise = bot
        .start({
          drop_pending_updates: false,
          onStart: (info) => {
            if (gen !== this.generation) return;
            this.connected = true;
            this.lastError = '';
            this.reconnectAttempts = 0;
            const botUsername = info.username ? `@${info.username}` : info.first_name;
            const stored = this.getSettings();
            if (stored.botUsername !== botUsername) {
              const plain = { ...stored, botUsername };
              delete plain.hasBotToken;
              this.deps.store.setValue(TG_SETTINGS_KEY, JSON.stringify(plain));
            }
            console.info(`[telegram] bot polling started (${botUsername})`);
          }
        })
        .catch((err) => {
          if (gen !== this.generation) return;
          this.running = false;
          this.connected = false;
          this.lastError = formatTelegramError(err, token, 'Telegram 轮询异常');
          console.error(`[telegram] polling error: ${this.lastError}`);
          if (this.bot === bot) this.bot = null;
          this.pollingPromise = null;
          this.schedulePollingRetry(gen, this.lastError);
        });
    } catch (err) {
      if (gen !== this.generation) return;
      this.running = false;
      this.connected = false;
      this.lastError = formatTelegramError(err, token, 'Telegram 初始化失败');
      console.error(`[telegram] polling error: ${this.lastError}`);
      this.bot = null;
      this.pollingPromise = null;
      this.schedulePollingRetry(gen, this.lastError);
    }
  }

  async restart(): Promise<void> {
    await this.stopRuntimeOnly();
    if (this.stopped) return;
    const gen = this.generation;
    this.configureSchedule();
    await this.startPolling(gen);
  }

  private async stopRuntimeOnly(): Promise<void> {
    this.generation++;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.reconnectAttempts = 0;
    this.cron?.stop();
    this.cron = null;
    if (this.bot) {
      try {
        await this.bot.stop();
      } catch {
        // Ignore stop errors if polling had not started.
      }
      this.bot = null;
    }
    if (this.pollingPromise) {
      await Promise.race([this.pollingPromise.catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
      this.pollingPromise = null;
    }
    this.running = false;
    this.connected = false;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.stopRuntimeOnly();
  }

  isInstantPushReady(): boolean {
    const settings = this.getSettings();
    return Boolean(settings.enabled && settings.instantPush.enabled && settings.chatId && this.getBotToken());
  }

  private getDeliveredAlbumIds(chatId: string): Set<string> {
    const rows = this.deps.store.database
      .prepare("SELECT DISTINCT album_id FROM telegram_deliveries WHERE chat_id = ? AND kind IN ('scheduled_pick', 'instant_pick', 'manual_pick')")
      .all(chatId) as { album_id: string }[];
    return new Set(rows.map((r) => r.album_id));
  }

  private recordDelivery(albumId: string, chatId: string, kind: string, messageId?: number, now = new Date()): void {
    const deliveredAt = now.toISOString();
    this.deps.store.database
      .prepare(
        'INSERT INTO telegram_deliveries(id, album_id, chat_id, kind, message_id, delivered_at) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(randomUUID(), albumId, chatId, kind, messageId ?? null, deliveredAt);
    this.deps.store.setValue(TG_LAST_PUSH_KEY, deliveredAt);
  }

  private readMessageContexts(): Record<string, TelegramMessageContext> {
    const raw = this.deps.store.getValue(TG_MESSAGE_CONTEXT_KEY);
    if (!raw) return {};
    try {
      const contexts = JSON.parse(raw);
      return contexts && typeof contexts === 'object' && !Array.isArray(contexts) ? contexts : {};
    } catch {
      return {};
    }
  }

  private recordMessageContext(chatId: string, messageId: number, context: TelegramMessageContext): void {
    const contexts = this.readMessageContexts();
    const key = `${chatId}:${messageId}`;
    delete contexts[key];
    contexts[key] = context;
    const recent = Object.entries(contexts).slice(-TG_MESSAGE_CONTEXT_LIMIT);
    this.deps.store.setValue(TG_MESSAGE_CONTEXT_KEY, JSON.stringify(Object.fromEntries(recent)));
  }

  async pushPicks(
    kind: PickKind,
    options: PickOptions = {}
  ): Promise<{ sentCount: number; skippedCount: number; message: string }> {
    const settings = this.getSettings();
    const token = this.getBotToken();
    if (!token) return { sentCount: 0, skippedCount: 0, message: '尚未配置 Telegram Bot Token' };
    const { chatId } = settings;
    if (!chatId) return { sentCount: 0, skippedCount: 0, message: '尚未绑定 Telegram 对话，请先发送 /bind 绑定码' };

    const previous = this.pushQueues.get(chatId) ?? Promise.resolve();
    const push = previous.then(() => this.sendPicks(kind, options, settings, token));
    // Keep later pushes runnable even when this caller receives an error.
    const tail = push.then(() => undefined, () => undefined);
    this.pushQueues.set(chatId, tail);
    try {
      return await push;
    } finally {
      if (this.pushQueues.get(chatId) === tail) this.pushQueues.delete(chatId);
    }
  }

  private async sendPicks(kind: PickKind, options: PickOptions, settings: TelegramSettings, token: string) {
    const now = options.now ?? new Date();
    const limit = Math.max(1, Math.min(10, options.maxAlbums ?? settings.scheduledPush.maxAlbums));
    const latestSet = listRecommendationSets(this.deps.store, 1)[0] ?? generateRecommendations(this.deps.store, { now });

    const taste = computeTasteData(this.deps.store, now);
    const eligibleCandidates = scoreEligibleCandidates(this.deps.store, taste, now);
    const eligibleIds = new Set(eligibleCandidates.map((candidate) => candidate.album.id));
    const albumsMap = new Map(eligibleCandidates.map(({ album }) => [album.id, album]));
    const covers = this.deps.store.covers();
    const linksMap = readListenLinksCacheMap(this.deps.store);
    const reviewsMap = readAiReviewsMap(this.deps.store);
    const delivered = this.getDeliveredAlbumIds(settings.chatId);
    const collected = new Set<string>();
    let skippedCount = 0;
    const candidates: {
      album: Album;
      slotType: TelegramMessageContext['slotType'];
      recommendationSetId?: string;
      reasons: string[];
      hasReview: boolean;
    }[] = [];

    const addCandidate = (
      album: Album, slotType: TelegramMessageContext['slotType'], reasons: string[], recommendationSetId?: string
    ) => {
      if (collected.has(album.id) || album.excluded) return;
      if (album.listeningStatus && ['liked', 'listened', 'skipped', 'disliked'].includes(album.listeningStatus)) return;
      if (delivered.has(album.id)) {
        skippedCount++;
        return;
      }

      const decorated = this.decorateAlbum(album, covers, linksMap, reviewsMap);
      candidates.push({ album: decorated, slotType, recommendationSetId, reasons, hasReview: decorated.aiReview?.evidenceLevel === 'full' });
      collected.add(album.id);
    };

    for (const item of latestSet.items) {
      const live = albumsMap.get(item.album.id) ?? item.album;
      if (!eligibleIds.has(live.id)) continue;
      addCandidate(live, item.slotType, item.reasons, latestSet.id);
    }

    if (candidates.length < limit) {
      const recommendedIds = new Set(latestSet.items.map((item) => item.album.id));
      eligibleCandidates.sort((a, b) => b.preferenceScore - a.preferenceScore);
      for (const candidate of eligibleCandidates) {
        if (recommendedIds.has(candidate.album.id)) continue;
        const reasons: string[] = [];
        if (candidate.matchedArtists.length) reasons.push(`常听 ${candidate.matchedArtists.join('、')}`);
        if (candidate.matchedGenres.length) reasons.push(`契合你偏爱的 ${candidate.matchedGenres.slice(0, 3).join(' / ')}`);
        if (candidate.matchedDescriptors.length) reasons.push(`贴近你偏爱的 ${candidate.matchedDescriptors.slice(0, 2).join(' / ')} 听感`);
        const slotType = reasons.length ? 'preference' : 'exploration';
        if (!reasons.length) reasons.push(`高分来源：${candidate.qualifyingSources.map((s) => getSharedSourceLabel(s, 'short')).join('、')}`);
        addCandidate(candidate.album, slotType, reasons);
      }
    }

    if (candidates.length < limit && latestSet.items.some((item) => item.discovery)) {
      const discoveries = new Map(scoreDiscoveryCandidates(this.deps.store, taste, now).map(({ album }) => [album.id, album]));
      for (const item of latestSet.items) {
        const live = item.discovery ? discoveries.get(item.album.id) : undefined;
        if (live) addCandidate(live, item.slotType, item.reasons, latestSet.id);
      }
    }

    if (settings.scheduledPush.waitForAiReview && getAiSettings(this.deps.store).enabled) {
      candidates.sort((a, b) => Number(b.hasReview) - Number(a.hasReview));
    }
    const toSend = candidates.slice(0, limit);

    const customFetch = await this.createFetch(settings.proxyUrl);
    const api = new Api(token, { apiRoot: settings.apiBaseUrl, fetch: customFetch as never });

    if (!toSend.length) {
      if (kind === 'manual_pick') {
        await api.sendMessage(
          settings.chatId,
          '🎧 「听点好的」连接正常：当前暂无未推送的新推荐专辑（已推送或已听完的专辑已自动去重）。'
        );
        return { sentCount: 0, skippedCount, message: '连接正常，当前暂无新的未推送专辑（已发送确认提示到 Telegram）。' };
      }
      return { sentCount: 0, skippedCount, message: '暂无新的待推送推荐专辑' };
    }

    let sentCount = 0;
    for (const entry of toSend) {
      const caption = formatTelegramAlbumMessage(entry);
      const replyMarkup = buildAlbumInlineKeyboard(entry.album);
      let msgId: number | undefined;
      try {
        let coverUrl = entry.album.coverUrl;
        if (!isDirectlyLoadableCover(coverUrl)) {
          coverUrl = (await resolvePublicCover(entry.album.artist, entry.album.title, customFetch)) ?? undefined;
          if (coverUrl) this.deps.store.saveCover(entry.album.id, coverUrl);
        }
        if (coverUrl) {
          try {
            const sent = await api.sendPhoto(settings.chatId, coverUrl, {
              caption,
              parse_mode: 'HTML',
              reply_markup: replyMarkup
            });
            msgId = sent.message_id;
          } catch {
            // Try uploading photo bytes as InputFile before falling back to text message
            let uploaded = false;
            try {
              const imgRes = await customFetch(coverUrl, { signal: AbortSignal.timeout(8000) });
              if (imgRes.ok) {
                const buf = Buffer.from(await imgRes.arrayBuffer());
                const sent = await api.sendPhoto(settings.chatId, new InputFile(buf, 'cover.jpg'), {
                  caption,
                  parse_mode: 'HTML',
                  reply_markup: replyMarkup
                });
                msgId = sent.message_id;
                uploaded = true;
              }
            } catch {
              uploaded = false;
            }
            if (!uploaded) {
              const sent = await api.sendMessage(settings.chatId, caption, {
                parse_mode: 'HTML',
                reply_markup: replyMarkup,
                link_preview_options: { is_disabled: true }
              });
              msgId = sent.message_id;
            }
          }
        } else {
          const sent = await api.sendMessage(settings.chatId, caption, {
            parse_mode: 'HTML',
            reply_markup: replyMarkup,
            link_preview_options: { is_disabled: true }
          });
          msgId = sent.message_id;
        }
        this.deps.store.transaction(() => {
          this.recordDelivery(entry.album.id, settings.chatId, kind, msgId);
          if (msgId !== undefined) {
            this.recordMessageContext(settings.chatId, msgId, {
              albumId: entry.album.id,
              recommendationSetId: entry.recommendationSetId,
              slotType: entry.slotType
            });
          }
        });
        sentCount++;
      } catch (err) {
        this.lastError = formatTelegramError(err, token, '推送失败');
        console.error(`[telegram] push failed for ${entry.album.id}: ${this.lastError}`);
      }
    }

    return {
      sentCount,
      skippedCount,
      message: sentCount > 0 ? `已推送 ${sentCount} 张推荐专辑到 Telegram` : `推送失败：${this.lastError || '请检查网络与代理设置'}`
    };
  }

  /** Sends at most one question per call, about the latest NetEase play that has no verdict yet. */
  async askAboutPlayedAlbum(now = new Date()): Promise<boolean> {
    const { store } = this.deps;
    const settings = this.getSettings();
    const token = this.getBotToken();
    if (!settings.enabled || !settings.chatId || !token) return false;

    const asked = new Set((store.database
      .prepare("SELECT DISTINCT album_id FROM telegram_deliveries WHERE chat_id = ? AND kind = 'rating_ask'")
      .all(settings.chatId) as { album_id: string }[]).map(({ album_id }) => album_id));
    const played = readNeteaseListenedAlbumIds(store);
    const unrated = new Map(store.albums()
      .filter((album) => !album.excluded && played.has(album.id) && !asked.has(album.id) &&
        ['unheard', 'saved', 'listened'].includes(album.listeningStatus ?? 'unheard'))
      .map((album) => [album.id, album]));
    const latest = getNeteaseSyncStatus(store).attributions
      .filter(({ candidateId }) => candidateId && unrated.has(candidateId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    const album = latest?.candidateId ? unrated.get(latest.candidateId) : undefined;
    if (!album) return false;

    try {
      const api = new Api(token, { apiRoot: settings.apiBaseUrl, fetch: await this.createFetch(settings.proxyUrl) as never });
      const sent = await api.sendMessage(settings.chatId, formatTelegramRatingAsk(album), {
        parse_mode: 'HTML', reply_markup: buildRatingAskKeyboard(album)
      });
      this.recordDelivery(album.id, settings.chatId, 'rating_ask', sent.message_id, now);
      return true;
    } catch (error) {
      this.lastError = formatTelegramError(error, token, '询问发送失败');
      console.error(`[telegram] rating question failed for ${album.id}: ${this.lastError}`);
      return false;
    }
  }

  async notifyAfterCapture(now = new Date()): Promise<void> {
    if (!this.isInstantPushReady()) return;
    const settings = this.getSettings();
    const tz = this.deps.store.settings().schedule.timezone;
    if (isWithinQuietHours(now, settings.instantPush.quietStartHour, settings.instantPush.quietEndHour, tz)) {
      return;
    }
    await this.pushPicks('instant_pick', { maxAlbums: settings.scheduledPush.maxAlbums, now });
  }

  async notifyPatrolHealth(summary: TelegramPatrolHealthSummary, now = new Date()): Promise<boolean> {
    const settings = this.getSettings();
    const token = this.getBotToken();
    if (!settings.enabled || !settings.chatId || !token) return false;

    const lookup = this.deps.store.database.prepare(
      "SELECT 1 FROM telegram_deliveries WHERE chat_id = ? AND kind = 'patrol_health_alert' AND album_id = ? LIMIT 1"
    );
    const pendingKey = (key: string) => `${settings.chatId}:${key}`;
    const isNew = (key: string) => !this.pendingPatrolAlerts.has(pendingKey(key)) && !lookup.get(settings.chatId, key);
    const majorityKey = `patrol:majority:${summary.date}`;
    const includeMajority = summary.majorityFailed && isNew(majorityKey);
    const staleByKey = new Map<string, TelegramPatrolHealthSummary['staleTargets'][number]>();
    for (const target of summary.staleTargets) {
      const key = `patrol:stale:${target.targetId}:${target.lastSuccessAt ?? 'never'}`;
      if (isNew(key)) staleByKey.set(key, target);
    }
    const keys = [...staleByKey.keys()];
    if (includeMajority) keys.push(majorityKey);
    if (!keys.length) return false;

    for (const key of keys) this.pendingPatrolAlerts.add(pendingKey(key));
    try {
      const api = await this.createApi(token, settings.apiBaseUrl, settings.proxyUrl);
      const sent = await api.sendMessage(settings.chatId, formatPatrolHealthAlert(summary, {
        includeMajority,
        staleTargets: [...staleByKey.values()]
      }), {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true }
      });
      this.deps.store.transaction(() => {
        for (const key of keys) this.recordDelivery(key, settings.chatId, 'patrol_health_alert', sent.message_id, now);
      });
      return true;
    } catch (err) {
      this.lastError = formatTelegramError(err, token, '巡检告警推送失败');
      console.error(`[telegram] patrol health alert failed: ${this.lastError}`);
      return false;
    } finally {
      for (const key of keys) this.pendingPatrolAlerts.delete(pendingKey(key));
    }
  }

  async notifyChallenge(report: ExtensionReport, now = new Date()): Promise<boolean> {
    if (report.state !== 'challenge') return false;
    const settings = this.getSettings();
    const token = this.getBotToken();
    if (!settings.enabled || !settings.challengeAlerts || !settings.chatId || !token) return false;

    const since = new Date(now.getTime() - 24 * 3_600_000).toISOString();
    const recent = this.deps.store.database
      .prepare(
        "SELECT 1 FROM telegram_deliveries WHERE chat_id = ? AND kind = 'challenge_alert' AND album_id = ? AND delivered_at >= ? LIMIT 1"
      )
      .get(settings.chatId, report.source, since);
    if (recent) return false;

    try {
      const api = await this.createApi(token, settings.apiBaseUrl, settings.proxyUrl);
      const sent = await api.sendMessage(settings.chatId, formatChallengeAlert(report), {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true }
      });
      this.recordDelivery(report.source, settings.chatId, 'challenge_alert', sent.message_id);
      return true;
    } catch (err) {
      this.lastError = formatTelegramError(err, token, '验证告警推送失败');
      console.error(`[telegram] challenge alert failed: ${this.lastError}`);
      return false;
    }
  }
}

export type { AlbumAiReview };
