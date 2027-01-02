import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Cron } from 'croner';
import type {
  Album,
  ChartCapture,
  CoreSourceName,
  PatrolHealthSummary,
  PatrolSelectorConfig,
  PatrolTarget,
  ReviewSnippet,
  Settings
} from '../shared/types.js';
import type { LlmClient } from './ai/client.js';
import type { AutomationCoordinator } from './automation.js';
import { saveCapture } from './capture.js';
import { ExtensionService, MAX_REFRESH_TARGETS, resolveTarget } from './extension.js';
import { isCanonicalSourceDetailUrl } from './links.js';
import { todayInTimezone } from './policy.js';
import { parseCapturedPage } from './sources/charts.js';
import { parseCustomCapturedPage } from './sources/custom-parser.js';
import { CaptureError } from './sources/parsers.js';
import {
  BUILTIN_PATROL_PRESETS,
  CORE_SOURCE_IDS,
  DEFAULT_SERVER_PATROL_TARGETS,
  customSourceIdForUrl,
  getSourceDefinition,
  getSourceLabel,
  matchBuiltInSourceByUrl,
  type PatrolPreset
} from './sources/registry.js';
import { assertSafePublicUrl, fetchAndParseRssFeed } from './sources/rss.js';
import { fetchAndParseServerPage, fetchServerAlbumDetail, publicProxyOptions } from './sources/server-fetch.js';
import type { Store } from './store.js';

const PATROL_TARGETS_KEY = 'patrol-targets';
const SPECIALIST_SERVER_SOURCES = new Set(['angry_metal_guy', 'rapreviews', 'post_trash']);
const NEW_SERVER_SOURCES = new Set(['metacritic', 'fantano', 'listenbrainz', 'bandcamp_daily', ...SPECIALIST_SERVER_SOURCES]);
const DETAIL_BACKFILL_ORDER = ['pitchfork', 'douban', 'the_quietus', 'stereogum', 'bandcamp_daily'];
const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

function effectiveLastSuccessAt(target: PatrolTarget): string | undefined {
  return target.lastSuccessAt ?? (target.lastState === 'ok' ? target.lastCapturedAt : undefined);
}

function isOnDate(timestamp: string | undefined, date: string, timezone: string): boolean {
  const time = timestamp ? Date.parse(timestamp) : NaN;
  return Number.isFinite(time) && todayInTimezone(timezone, new Date(time)) === date;
}

function captureStatus(target: PatrolTarget, state: NonNullable<PatrolTarget['lastState']>, message: string, nowIso: string): PatrolTarget {
  const incomingTime = Date.parse(nowIso);
  const previousSuccess = effectiveLastSuccessAt(target);
  const previousSuccessTime = Date.parse(previousSuccess ?? '');
  const lastSuccessAt = state === 'ok' && (!Number.isFinite(previousSuccessTime) || incomingTime > previousSuccessTime)
    ? nowIso : previousSuccess;
  if (Date.parse(target.lastCapturedAt ?? '') > incomingTime) return { ...target, lastSuccessAt };
  return {
    ...target,
    lastCapturedAt: nowIso,
    lastSuccessAt,
    lastState: state,
    lastMessage: message
  };
}

const LEGACY_RSS_REPLACEMENTS: Record<string, { url: string; sourceId: string; label: string }> = {
  'https://daily.bandcamp.com/feed': {
    url: 'https://daily.bandcamp.com/album-of-the-day',
    sourceId: 'bandcamp_daily',
    label: 'Bandcamp Daily 每日专辑'
  },
  'https://stereogum.com/category/reviews/album-of-the-week/feed': {
    url: 'https://stereogum.com/category/reviews/album-of-the-week/',
    sourceId: 'stereogum',
    label: 'Stereogum 本周专辑'
  },
  'https://thequietus.com/feed': {
    url: 'https://thequietus.com/columns/quietus-reviews/album-of-the-week/',
    sourceId: 'the_quietus',
    label: 'The Quietus 本周推荐'
  }
};

function mergeReviewSnippets(
  primary?: ReviewSnippet[],
  secondary?: ReviewSnippet[]
): ReviewSnippet[] | undefined {
  const unique = new Map<string, ReviewSnippet>();
  for (const snippet of [...(primary ?? []), ...(secondary ?? [])]) {
    const key = snippet.text.trim().toLowerCase();
    if (key && !unique.has(key)) unique.set(key, snippet);
    if (unique.size === 6) break;
  }
  return unique.size ? [...unique.values()] : undefined;
}

function targetUrlKey(url: string): string {
  return url.trim().replace(/#.*$/, '').replace(/\/+(?=\?|$)/, '');
}

function legacyRssReplacement(target: PatrolTarget): { url: string; sourceId: string; label: string } | undefined {
  const key = targetUrlKey(target.url);
  const replacement = Object.hasOwn(LEGACY_RSS_REPLACEMENTS, key) ? LEGACY_RSS_REPLACEMENTS[key] : undefined;
  if (replacement) return replacement;
  if (target.sourceId === 'pitchfork' && /^https:\/\/pitchfork\.com\/feed\/(?:feed-album-reviews|albums|reviews)\/rss(?:\.xml)?$/i.test(key)) {
    return DEFAULT_SERVER_PATROL_TARGETS.find((preset) => preset.id === 'preset-pitchfork-albums');
  }
  return undefined;
}

function hashTargetId(url: string): string {
  return `pt_${createHash('sha256').update(url).digest('hex').slice(0, 12)}`;
}

function defaultLabelForUrl(rawUrl: string): string {
  const resolved = resolveTarget(rawUrl);
  const matched = matchBuiltInSourceByUrl(resolved);
  if (matched) {
    const label = getSourceLabel(matched.sourceId);
    try {
      const path = new URL(resolved).pathname;
      if (matched.sourceId === 'aoty' && path.includes('6-highest-rated')) return 'AOTY 媒体高分榜';
      if (matched.sourceId === 'aoty' && path.includes('must-hear')) return 'AOTY Must Hear';
      if (matched.sourceId === 'aoty' && path.includes('user-highest-rated')) {
        const p = new URL(resolved).searchParams.get('p');
        return p ? `AOTY 用户榜 第 ${p} 页` : 'AOTY 用户高分榜';
      }
      if (matched.sourceId === 'rym') {
        if (rawUrl.includes('{recent') || /\/\d{4}\.\d{2}\.\d{2}-\d{4}\.\d{2}\.\d{2}\//.test(path)) {
          return 'RYM 近期新专高分榜';
        }
        const seg = path.includes('/popular/') ? '流行榜' : path.includes('/esoteric/') ? '小众榜' : 'Top 榜';
        const pageMatch = /\/(\d+)\/?$/.exec(path);
        return `RYM ${seg}${pageMatch ? ` 第 ${pageMatch[1]} 页` : ''}`;
      }
      if (matched.sourceId === 'pitchfork') {
        return path.includes('/best/') ? 'Pitchfork Best New Albums' : 'Pitchfork 最新乐评';
      }
      return label;
    } catch {
      return label;
    }
  }
  try {
    return new URL(resolved).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl.slice(0, 40);
  }
}

export interface UpsertPatrolTargetInput {
  id?: string;
  label: string;
  url: string;
  sourceId?: string;
  transport: PatrolTarget['transport'];
  enabled?: boolean;
  cadence?: 'daily' | 'weekly';
  parserMode?: PatrolTarget['parserMode'];
  selectorConfig?: PatrolSelectorConfig;
}

interface PatrolRunOptions {
  targetId?: string;
  cadence?: PatrolTarget['cadence'];
  skipDns?: boolean;
  onlyDue?: boolean;
  now?: Date;
}

interface ServerPatrolRunOptions extends PatrolRunOptions {
  includeRss?: boolean;
  detailBackfillLimit?: number;
}

export interface RssPatrolRunResult {
  targetsChecked: number;
  targetsSucceeded: number;
  albumsParsed: number;
  added: number;
  updated: number;
  results: {
    targetId: string;
    sourceId: string;
    label: string;
    state: 'ok' | 'challenge' | 'error';
    albums: number;
    added: number;
    updated: number;
    message: string;
  }[];
}

export interface PatrolTestPreview {
  sourceId: string;
  total: number;
  albums: Pick<Album, 'id' | 'artist' | 'title' | 'releaseDate' | 'genres' | 'coverUrl' | 'sources'>[];
  warnings: string[];
}

export interface PatrolServiceOptions {
  fetchImpl?: typeof fetch;
  skipDns?: boolean;
  llm?: LlmClient;
  automation?: AutomationCoordinator;
  onDailyHealthSummary?: (summary: PatrolHealthSummary) => Promise<void> | void;
}

export class PatrolService {
  private cron?: Cron;
  private failedDetailDay?: { date: string; urls: Set<string> };
  private readonly fetchImpl?: typeof fetch;
  private readonly skipDns: boolean;
  private readonly llm?: LlmClient;
  private readonly automation?: AutomationCoordinator;
  private readonly onDailyHealthSummary?: PatrolServiceOptions['onDailyHealthSummary'];

  constructor(
    private readonly store: Store,
    private readonly extension: ExtensionService,
    options?: PatrolServiceOptions
  ) {
    this.fetchImpl = options?.fetchImpl;
    this.skipDns = Boolean(options?.skipDns);
    this.llm = options?.llm;
    this.automation = options?.automation;
    this.onDailyHealthSummary = options?.onDailyHealthSummary;
  }

  private seedFromExtension(): PatrolTarget[] {
    const refresh = this.extension.refresh();
    const serverUrls = new Set(DEFAULT_SERVER_PATROL_TARGETS.map((target) => targetUrlKey(target.url)));
    const legacy = refresh.targets.filter((url) => !serverUrls.has(targetUrlKey(url))).map((url): PatrolTarget => {
      const resolved = resolveTarget(url);
      const matched = matchBuiltInSourceByUrl(resolved);
      const sourceId = matched?.sourceId ?? customSourceIdForUrl(resolved);
      return {
        id: hashTargetId(url),
        label: defaultLabelForUrl(url),
        url,
        sourceId,
        transport: 'extension',
        enabled: true,
        cadence: 'daily',
        parserMode: 'builtin'
      };
    });
    return [...DEFAULT_SERVER_PATROL_TARGETS.map((target) => ({ ...target })), ...legacy];
  }

  listTargets(): PatrolTarget[] {
    const raw = this.store.getValue(PATROL_TARGETS_KEY);
    if (!raw) return this.seedFromExtension();
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? (parsed as PatrolTarget[]) : this.seedFromExtension();
    } catch {
      return this.seedFromExtension();
    }
  }

  migrateLegacyBuiltInRssTargets(): number {
    const raw = this.store.getValue(PATROL_TARGETS_KEY);
    if (!raw) return 0;
    const targets = this.listTargets();

    let changed = 0;
    const existingUrls = new Set(targets.map((t) => t.url));
    const next: PatrolTarget[] = [];

    for (const t of targets) {
      const normalizedUrl = t.url.trim().replace(/\/+$/, '');
      const repl = Object.hasOwn(LEGACY_RSS_REPLACEMENTS, normalizedUrl) ? LEGACY_RSS_REPLACEMENTS[normalizedUrl] : undefined;
      if (repl) {
        changed++;
        if (existingUrls.has(repl.url)) {
          continue; // Drop duplicate legacy RSS entry when HTML target already exists
        }
        existingUrls.add(repl.url);
        next.push({
          ...t,
          url: repl.url,
          sourceId: repl.sourceId,
          label: repl.label,
          transport: 'extension',
          parserMode: 'builtin',
          lastState: undefined,
          lastMessage: undefined
        });
        continue;
      }
      if (t.sourceId === 'anydecentmusic' && t.enabled) {
        changed++;
        next.push({
          ...t,
          enabled: false,
          lastState: 'error',
          lastMessage: 'AnyDecentMusic 站点 TLS 证书已过期，已自动停用'
        });
        continue;
      }
      next.push(t);
    }

    if (changed > 0) {
      this.saveTargets(next);
    }
    return changed;
  }

  migrateToServerFirstTargets(incremental = false, specialistsOnly = false): void {
    const current = this.listTargets();
    const existingPageUrls = new Set(current
      .filter((target) => target.transport !== 'rss' && target.parserMode !== 'rss' && !legacyRssReplacement(target))
      .map((target) => targetUrlKey(target.url)));
    const next: PatrolTarget[] = [];
    let upgradedBandcamp = false;

    for (const target of current) {
      if (!specialistsOnly && target.sourceId === 'bandcamp_daily' && target.transport === 'extension') {
        next.push({ ...target, transport: 'server', parserMode: 'builtin', enabled: true });
        upgradedBandcamp = true;
        continue;
      }
      if (incremental) {
        next.push(target);
        continue;
      }
      const replacement = legacyRssReplacement(target);
      let migrated = target;
      if (replacement) {
        const key = targetUrlKey(replacement.url);
        if (existingPageUrls.has(key)) continue;
        existingPageUrls.add(key);
        migrated = {
          ...target,
          ...replacement,
          transport: 'extension',
          parserMode: 'builtin',
          lastState: undefined,
          lastMessage: undefined
        };
      }

      const definition = getSourceDefinition(migrated.sourceId);
      if (definition?.transport === 'server' && migrated.transport !== 'rss' && migrated.parserMode !== 'rss') {
        migrated = { ...migrated, transport: 'server', parserMode: 'builtin' };
      } else if (migrated.sourceId === 'anydecentmusic' && migrated.enabled) {
        migrated = {
          ...migrated,
          enabled: false,
          lastState: 'error',
          lastMessage: 'AnyDecentMusic 站点 TLS 证书已过期，已自动停用'
        };
      } else if (migrated.transport === 'extension' && migrated.enabled) {
        migrated = { ...migrated, enabled: false };
      }
      next.push(migrated);
    }

    const serverUrls = new Set(next.filter((target) => target.transport === 'server').map((target) => targetUrlKey(target.url)));
    for (const target of DEFAULT_SERVER_PATROL_TARGETS) {
      const isNewSource = NEW_SERVER_SOURCES.has(target.sourceId);
      if (incremental && !isNewSource) continue;
      if (specialistsOnly && !SPECIALIST_SERVER_SOURCES.has(target.sourceId)) continue;
      const key = targetUrlKey(target.url);
      const hasSpecialistTarget = SPECIALIST_SERVER_SOURCES.has(target.sourceId) && next.some((existing) =>
        existing.sourceId === target.sourceId &&
        targetUrlKey(existing.url).replace(/^https:\/\/www\./, 'https://') === key.replace(/^https:\/\/www\./, 'https://')
      );
      if (!hasSpecialistTarget && !serverUrls.has(key) && !next.some((existing) => existing.id === target.id)) {
        next.push({ ...target });
      }
      if (isNewSource) this.maybeInitExtraSourceSettings(target.sourceId);
    }
    if (!incremental || upgradedBandcamp || next.length !== current.length) this.saveTargets(next);
    if (!incremental) {
      const refresh = this.extension.refresh();
      this.extension.saveRefresh({ ...refresh, enabled: false, detailBackfill: false });
    }
  }

  getPresets(): PatrolPreset[] {
    return BUILTIN_PATROL_PRESETS;
  }

  private saveTargets(targets: PatrolTarget[]): void {
    this.store.setValue(PATROL_TARGETS_KEY, JSON.stringify(targets));
    const currentRefresh = this.extension.refresh();
    const extUrls = targets
      .filter((t) => t.enabled && t.transport === 'extension')
      .map((t) => t.url)
      .slice(0, MAX_REFRESH_TARGETS);
    this.extension.saveRefresh({ ...currentRefresh, targets: extUrls });
  }

  private maybeInitExtraSourceSettings(sourceId: string): void {
    if (CORE_SOURCE_IDS.includes(sourceId as CoreSourceName)) return;
    const settings = this.store.settings();
    if (settings.extraSources?.[sourceId]) return;
    const def = getSourceDefinition(sourceId);
    const nextExtra: NonNullable<Settings['extraSources']> = {
      ...(settings.extraSources ?? {}),
      [sourceId]:
        def?.role === 'scored'
          ? {
              enabled: true,
              scoreThreshold: def.defaultThreshold?.score ?? 8,
              negativeThreshold: def.defaultThreshold?.negative ?? 0
            }
          : {
              enabled: true,
              countTowardSelection: sourceId === 'listenbrainz' || sourceId === 'bandcamp_daily' || sourceId === 'post_trash'
            }
    };
    this.store.saveSettings({ ...settings, extraSources: nextExtra });
  }

  getCustomExtensionOrigins(): Set<string> {
    const out = new Set<string>();
    for (const target of this.listTargets()) {
      if (!target.enabled || target.transport !== 'extension') continue;
      const resolved = resolveTarget(target.url);
      if (matchBuiltInSourceByUrl(resolved)) continue;
      try {
        out.add(new URL(resolved).origin);
      } catch {
        // Ignore malformed
      }
    }
    return out;
  }

  /** Review pages whose latest server attempt failed; the browser's daily run opens them instead. */
  getBrowserRelayUrls(now = new Date()): string[] {
    const timezone = this.store.settings().schedule.timezone;
    const today = todayInTimezone(timezone, now);
    const failedUrls = new Set(this.extension.state().reports
      .filter(({ channel, state }) => channel === 'server' && state !== 'ok')
      .map(({ url }) => url));
    return this.listTargets()
      .filter((target) => target.enabled && target.transport === 'server' &&
        DETAIL_BACKFILL_ORDER.includes(target.sourceId) &&
        !isOnDate(effectiveLastSuccessAt(target), today, timezone))
      .map(({ url }) => resolveTarget(url, now))
      .filter((url) => failedUrls.has(url));
  }

  findTargetForUrl(rawUrl: string): PatrolTarget | undefined {
    let incoming: URL;
    try {
      incoming = new URL(rawUrl);
    } catch {
      return undefined;
    }
    const cleanIncoming = `${incoming.origin}${incoming.pathname}${incoming.search}`;
    const targets = this.listTargets();

    const exact = targets.find((t) => {
      try {
        const u = new URL(resolveTarget(t.url));
        return `${u.origin}${u.pathname}${u.search}` === cleanIncoming;
      } catch {
        return false;
      }
    });
    if (exact) return exact;

    const customOrigins = this.getCustomExtensionOrigins();
    if (!customOrigins.has(incoming.origin)) return undefined;
    return targets.find((t) => {
      try {
        return new URL(resolveTarget(t.url)).origin === incoming.origin && t.transport === 'extension';
      } catch {
        return false;
      }
    });
  }

  syncFromExtensionTargets(extUrls: string[]): PatrolTarget[] {
    const current = this.listTargets();
    const serverSideTargets = current.filter((t) => t.transport !== 'extension');
    const existingByUrl = new Map(current.filter((t) => t.transport === 'extension').map((t) => [t.url, t]));

    const nextExt: PatrolTarget[] = extUrls.slice(0, MAX_REFRESH_TARGETS).map((url) => {
      const existing = existingByUrl.get(url);
      if (existing) return { ...existing, enabled: true };
      const resolved = resolveTarget(url);
      const matched = matchBuiltInSourceByUrl(resolved);
      const sourceId = matched?.sourceId ?? customSourceIdForUrl(resolved);
      return {
        id: hashTargetId(url),
        label: defaultLabelForUrl(url),
        url,
        sourceId,
        transport: 'extension',
        enabled: true,
        cadence: 'daily',
        parserMode: matched && matched.kind !== 'rss' ? 'builtin' : 'selector'
      };
    });

    const disabledOldExt = current.filter((t) => t.transport === 'extension' && !extUrls.includes(t.url) && !t.enabled);
    const merged = [...nextExt, ...disabledOldExt, ...serverSideTargets];
    this.store.setValue(PATROL_TARGETS_KEY, JSON.stringify(merged));
    return merged;
  }

  async upsertTarget(input: UpsertPatrolTargetInput): Promise<PatrolTarget> {
    const trimmedUrl = input.url.trim();
    const resolved = resolveTarget(trimmedUrl);
    if (input.transport !== 'extension') {
      const url = URL.parse(resolved);
      await assertSafePublicUrl(resolved, { skipDns: this.skipDns || Boolean(url && publicProxyOptions(url)) });
    } else {
      let parsed: URL;
      try {
        parsed = new URL(resolved);
      } catch {
        throw new CaptureError('无效的目标网页 URL');
      }
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        throw new CaptureError('目标网址仅支持无凭据 HTTP/HTTPS');
      }
    }

    const targets = this.listTargets();
    const matched = matchBuiltInSourceByUrl(resolved);
    const sourceId = input.sourceId?.trim() || matched?.sourceId || customSourceIdForUrl(resolved);
    const parserMode =
      input.parserMode ??
      (input.transport === 'rss'
        ? 'rss'
        : matched && matched.kind !== 'rss'
          ? 'builtin'
          : input.selectorConfig?.itemSelector
            ? 'selector'
            : 'ai_extract');

    const existingIdx = input.id ? targets.findIndex((t) => t.id === input.id) : -1;
    const existing = targets[existingIdx];
    const enabled = input.enabled ?? true;
    const candidateCount =
      targets.filter((t, i) => i !== existingIdx && t.enabled).length + (enabled ? 1 : 0);
    if (candidateCount > MAX_REFRESH_TARGETS) {
      throw new CaptureError(`启用中的巡检页面数量不能超过 ${MAX_REFRESH_TARGETS} 个`);
    }

    const base: PatrolTarget = {
      id: existing?.id ?? (input.id?.trim() || `pt_${randomUUID().slice(0, 8)}`),
      label: input.label.trim() || defaultLabelForUrl(trimmedUrl),
      url: trimmedUrl,
      sourceId,
      transport: input.transport,
      enabled,
      cadence: input.cadence ?? 'daily',
      parserMode,
      ...(input.selectorConfig?.itemSelector ? { selectorConfig: input.selectorConfig } : {}),
      ...(existing && existing.url === trimmedUrl && existing.transport === input.transport
        ? {
            lastCapturedAt: existing.lastCapturedAt,
            lastSuccessAt: existing.lastSuccessAt,
            lastState: existing.lastState,
            lastMessage: existing.lastMessage
          }
        : {})
    };

    if (existingIdx >= 0) {
      targets[existingIdx] = base;
    } else {
      targets.push(base);
    }

    this.saveTargets(targets);
    this.maybeInitExtraSourceSettings(base.sourceId);
    return base;
  }

  deleteTarget(id: string): PatrolTarget[] {
    const next = this.listTargets().filter((t) => t.id !== id);
    this.saveTargets(next);
    return next;
  }

  /** Returns whether the page belongs to a patrol target. */
  recordCaptureResult(pageUrl: string, state: 'ok' | 'challenge' | 'error', message: string): boolean {
    const targets = this.listTargets();
    let incoming: URL;
    try {
      incoming = new URL(pageUrl);
    } catch {
      return false;
    }
    // Cloudflare appends its own parameters after the user passes a check.
    for (const key of [...incoming.searchParams.keys()]) {
      if (key.startsWith('__cf_')) incoming.searchParams.delete(key);
    }
    const cleanIncoming = `${incoming.origin}${incoming.pathname}${incoming.search}`;
    const idx = targets.findIndex((t) => {
      try {
        const u = new URL(resolveTarget(t.url));
        return `${u.origin}${u.pathname}${u.search}` === cleanIncoming;
      } catch {
        return false;
      }
    });
    if (idx < 0) return false;
    targets[idx] = captureStatus(targets[idx]!, state, message.slice(0, 180), new Date().toISOString());
    this.store.setValue(PATROL_TARGETS_KEY, JSON.stringify(targets));
    return true;
  }

  runRssPatrol(options?: PatrolRunOptions): Promise<RssPatrolRunResult> {
    return this.runPatrolTargets(options, false, true, 0);
  }

  runServerPatrol(options?: ServerPatrolRunOptions): Promise<RssPatrolRunResult> {
    const includeRss = Boolean(options?.targetId) || options?.includeRss !== false;
    return this.runPatrolTargets(options, true, includeRss, options?.detailBackfillLimit ?? 4);
  }

  getHealthSummary(now = new Date()): PatrolHealthSummary {
    const timezone = this.store.settings().schedule.timezone;
    const date = todayInTimezone(timezone, now);
    const summary: PatrolHealthSummary = {
      checkedAt: now.toISOString(), date, dueServerTotal: 0, succeededToday: 0,
      failedToday: [], staleTargets: [], majorityFailed: false
    };
    for (const target of this.listTargets()) {
      if (!target.enabled || (target.transport !== 'server' && target.transport !== 'rss')) continue;
      const lastSuccessAt = effectiveLastSuccessAt(target);
      const age = now.getTime() - Date.parse(lastSuccessAt ?? '');
      const stale = Number.isFinite(age) ? age >= WEEK_MS : Boolean(target.lastCapturedAt || target.lastState);
      const succeededToday = isOnDate(lastSuccessAt, date, timezone);
      const due = target.cadence === 'daily' || !Number.isFinite(age) || stale || succeededToday;
      const identity = { targetId: target.id, sourceId: target.sourceId, label: target.label };
      if (due) summary.dueServerTotal++;
      if (succeededToday) summary.succeededToday++;
      if (due && !succeededToday && (target.lastState === 'error' || target.lastState === 'challenge') &&
          isOnDate(target.lastCapturedAt, date, timezone)) {
        summary.failedToday.push({ ...identity, state: target.lastState, message: target.lastMessage ?? '' });
      }
      if (stale) {
        summary.staleTargets.push({
          ...identity, lastSuccessAt, daysSinceSuccess: Number.isFinite(age) ? Math.floor(age / DAY_MS) : null,
          lastMessage: target.lastMessage
        });
      }
    }
    summary.majorityFailed = summary.dueServerTotal > 0 && summary.failedToday.length * 2 >= summary.dueServerTotal;
    return summary;
  }

  private async runPatrolTargets(
    options: PatrolRunOptions | undefined,
    includeServer: boolean,
    includeRss: boolean,
    detailBackfillLimit: number
  ): Promise<RssPatrolRunResult> {
    const now = options?.now ?? new Date();
    const nowIso = now.toISOString();
    const timezone = this.store.settings().schedule.timezone;
    const today = todayInTimezone(timezone, now);
    const selected = this.listTargets().filter((target) => {
      if (!((includeRss && target.transport === 'rss') || (includeServer && target.transport === 'server'))) return false;
      if (options?.targetId) return target.id === options.targetId;
      if (!target.enabled || (options?.cadence && target.cadence !== options.cadence)) return false;
      if (!options?.onlyDue) return true;
      if (target.lastState === 'challenge' && isOnDate(target.lastCapturedAt, today, timezone)) return false;
      const lastSuccessAt = effectiveLastSuccessAt(target);
      return target.cadence === 'daily'
        ? !isOnDate(lastSuccessAt, today, timezone)
        : !(now.getTime() - Date.parse(lastSuccessAt ?? '') < WEEK_MS);
    });
    const summary: RssPatrolRunResult = {
      targetsChecked: selected.length,
      targetsSucceeded: 0,
      albumsParsed: 0,
      added: 0,
      updated: 0,
      results: []
    };
    const fetchOptions = { fetchImpl: this.fetchImpl, skipDns: options?.skipDns ?? this.skipDns, store: this.store, llm: this.llm };

    for (const target of selected) {
      const url = resolveTarget(target.url);
      const isRss = target.transport === 'rss';
      let state: RssPatrolRunResult['results'][number]['state'] = 'ok';
      let message: string;
      let albums = 0;
      let added = 0;
      let updated = 0;
      try {
        const capture = isRss
          ? await fetchAndParseRssFeed({ sourceId: target.sourceId, url }, fetchOptions)
          : await fetchAndParseServerPage({ ...target, url: target.sourceId === 'metacritic' ? target.url : url }, fetchOptions);
        if (!isRss) this.preserveServerEvidence(capture);
        const receipt = saveCapture(this.store, capture);
        albums = capture.albums.length;
        ({ added, updated } = receipt);
        message = `${isRss ? 'RSS' : '服务端'} 解析 ${albums} 张专辑（新增 ${added}，更新 ${updated}）`;
        if (!albums && NEW_SERVER_SOURCES.has(target.sourceId) && capture.warnings.length) message = capture.warnings.join('；');
        summary.targetsSucceeded++;
      } catch (error) {
        message = error instanceof Error ? error.message : isRss ? 'RSS 抓取失败' : '服务端抓取失败';
        state = /验证|限流|403|429|\bchallenge\b/i.test(message) ? 'challenge' : 'error';
      }
      this.extension.report({ source: target.sourceId, channel: 'server', state, message, url, at: nowIso });
      const current = this.listTargets();
      const idx = current.findIndex((item) => item.id === target.id && item.url === target.url && item.transport === target.transport);
      if (idx >= 0) {
        current[idx] = captureStatus(current[idx]!, state, state === 'ok' ? message : message.slice(0, 180), nowIso);
        this.store.setValue(PATROL_TARGETS_KEY, JSON.stringify(current));
      }
      summary.albumsParsed += albums;
      summary.added += added;
      summary.updated += updated;
      summary.results.push({ targetId: target.id, sourceId: target.sourceId, label: target.label, state, albums, added, updated, message });
    }

    if (detailBackfillLimit > 0 && (selected.length || (options?.onlyDue && !options.targetId))) {
      await this.backfillServerDetails(detailBackfillLimit, fetchOptions, summary, today);
    }
    if (summary.added > 0 || summary.updated > 0) this.automation?.scheduleAfterCapture();
    return summary;
  }

  private async backfillServerDetails(
    limit: number,
    fetchOptions: { fetchImpl?: typeof fetch; skipDns: boolean },
    summary: RssPatrolRunResult,
    today: string
  ): Promise<void> {
    if (this.failedDetailDay?.date !== today) this.failedDetailDay = { date: today, urls: new Set() };
    const failedUrls = this.failedDetailDay.urls;
    const albums = this.store.albums().filter((album) => !album.excluded);
    const candidates = new Map<string, { sourceId: string; url: string; priority: number }>();
    for (const sourceId of DETAIL_BACKFILL_ORDER) {
      for (const album of albums) {
        for (const obs of album.sources) {
          if (obs.source === sourceId && !obs.detailCaptured && !failedUrls.has(obs.url) &&
              isCanonicalSourceDetailUrl(sourceId, obs.url)) {
            const priority = album.decision?.status === 'selected' ? 1 : 0;
            if (!candidates.has(obs.url) || priority) candidates.set(obs.url, { sourceId, url: obs.url, priority });
          }
        }
      }
    }

    const selected = [...candidates.values()].sort((a, b) => b.priority - a.priority).slice(0, limit);
    for (const [index, target] of selected.entries()) {
      if (index > 0) await delay(250);
      try {
        const capture = await fetchServerAlbumDetail(target.sourceId, target.url, fetchOptions);
        this.preserveServerEvidence(capture);
        const receipt = saveCapture(this.store, capture);
        summary.added += receipt.added;
        summary.updated += receipt.updated;
      } catch {
        failedUrls.add(target.url);
      }
    }
  }

  private preserveServerEvidence(capture: ChartCapture): void {
    if (!DETAIL_BACKFILL_ORDER.includes(capture.source)) return;
    const stored = new Map(this.store.albums().flatMap((album) =>
      album.sources.filter((obs) => obs.source === capture.source).map((obs) => [obs.url, obs] as const)
    ));
    for (const album of capture.albums) {
      album.sources = album.sources.map((obs) => {
        const previous = stored.get(obs.url);
        if (!previous || obs.source !== capture.source) return obs;
        return {
          ...obs,
          editorialSummary: obs.editorialSummary || previous.editorialSummary,
          score: obs.score ?? previous.score,
          votes: obs.votes ?? previous.votes,
          votesDisplay: obs.votesDisplay || previous.votesDisplay,
          criticScore: obs.criticScore ?? previous.criticScore,
          criticVotes: obs.criticVotes ?? previous.criticVotes,
          reviewSnippets: !obs.detailCaptured && previous.detailCaptured && previous.reviewSnippets?.length
            ? mergeReviewSnippets(previous.reviewSnippets, obs.reviewSnippets)
            : mergeReviewSnippets(obs.reviewSnippets, previous.reviewSnippets),
          detailCaptured: obs.detailCaptured || previous.detailCaptured,
          bestNewMusic: album.format === 'Reissue' ? obs.bestNewMusic : obs.bestNewMusic || previous.bestNewMusic
        };
      });
    }
  }

  async testParseTarget(input: {
    url: string;
    transport: PatrolTarget['transport'];
    sourceId?: string;
    parserMode?: PatrolTarget['parserMode'];
    selectorConfig?: PatrolSelectorConfig;
    html?: string;
    skipDns?: boolean;
  }): Promise<PatrolTestPreview> {
    const resolvedUrl = resolveTarget(input.url.trim());
    const matched = matchBuiltInSourceByUrl(resolvedUrl);
    const sourceId = input.sourceId?.trim() || matched?.sourceId || customSourceIdForUrl(resolvedUrl);

    const parserOptions = { sourceId, parserMode: input.parserMode, selectorConfig: input.selectorConfig, store: this.store, llm: this.llm };
    const fetchOptions = { ...parserOptions, fetchImpl: this.fetchImpl, skipDns: input.skipDns ?? this.skipDns };
    const matchedServerSource = matched && matched.kind !== 'rss' &&
      getSourceDefinition(matched.sourceId)?.transport === 'server' ? matched.sourceId : undefined;
    const builtInSourceId = input.transport === 'server' && input.parserMode === 'builtin'
      ? sourceId
      : !input.parserMode || input.parserMode === 'builtin' ? matchedServerSource : undefined;
    const html = input.html?.trim();

    if (!html && input.transport === 'extension') {
      throw new CaptureError('浏览器扩展巡检页面需要粘贴目标页源码后再试抓预览');
    }
    const capture = html
      ? builtInSourceId
        ? parseCapturedPage(builtInSourceId, html, resolvedUrl)
        : await parseCustomCapturedPage(html, resolvedUrl, parserOptions)
      : input.transport === 'server'
        ? await fetchAndParseServerPage({ ...parserOptions, url: sourceId === 'metacritic' ? input.url.trim() : resolvedUrl }, fetchOptions)
        : await fetchAndParseRssFeed({ sourceId, url: resolvedUrl }, fetchOptions);
    return {
      sourceId: capture.source,
      total: capture.albums.length,
      albums: capture.albums.slice(0, 15).map((a) => ({
        id: a.id,
        artist: a.artist,
        title: a.title,
        releaseDate: a.releaseDate,
        genres: a.genres,
        coverUrl: a.coverUrl,
        sources: a.sources
      })),
      warnings: capture.warnings
    };
  }

  start(): void {
    this.stop();
    const timezone = this.store.settings().schedule.timezone;
    const localHour = new Intl.DateTimeFormat('en', { timeZone: timezone, hour: 'numeric', hourCycle: 'h23' });
    this.cron = new Cron('15 8,10,13,17 * * *', { timezone, protect: true }, async () => {
      try {
        const hour = localHour.format(new Date());
        const lockOwner = `patrol:scheduled:${randomUUID()}`;
        if (!this.store.acquireLock(lockOwner)) return;
        try {
          await this.runServerPatrol({ onlyDue: true, detailBackfillLimit: 2 });
          if (hour === '17') await this.onDailyHealthSummary?.(this.getHealthSummary());
        } finally {
          this.store.releaseLock(lockOwner);
        }
      } catch (err) {
        console.error('[patrol] scheduled run failed:', err);
      }
    });
  }

  nextRun(): string | null {
    return this.cron?.nextRun()?.toISOString() ?? null;
  }

  reconfigureSchedule(): void {
    if (this.cron) this.start();
  }

  stop(): void {
    this.cron?.stop();
    this.cron = undefined;
  }
}
