import { createHash, randomUUID } from 'node:crypto';
import { Cron } from 'croner';
import type {
  Album,
  CoreSourceName,
  PatrolSelectorConfig,
  PatrolTarget,
  Settings
} from '../shared/types.js';
import type { LlmClient } from './ai/client.js';
import type { AutomationCoordinator } from './automation.js';
import { saveCapture } from './capture.js';
import { ExtensionService, MAX_REFRESH_TARGETS, resolveTarget } from './extension.js';
import { parseCustomCapturedPage } from './sources/custom-parser.js';
import { CaptureError } from './sources/parsers.js';
import {
  BUILTIN_PATROL_PRESETS,
  CORE_SOURCE_IDS,
  customSourceIdForUrl,
  getSourceDefinition,
  getSourceLabel,
  matchBuiltInSourceByUrl,
  type PatrolPreset
} from './sources/registry.js';
import { assertSafePublicUrl, fetchAndParseRssFeed } from './sources/rss.js';
import type { Store } from './store.js';

const PATROL_TARGETS_KEY = 'patrol-targets';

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
  transport: 'extension' | 'rss';
  enabled?: boolean;
  cadence?: 'daily' | 'weekly';
  parserMode?: PatrolTarget['parserMode'];
  selectorConfig?: PatrolSelectorConfig;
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
}

export class PatrolService {
  private cron?: Cron;
  private readonly fetchImpl?: typeof fetch;
  private readonly skipDns: boolean;
  private readonly llm?: LlmClient;
  private readonly automation?: AutomationCoordinator;

  constructor(
    private readonly store: Store,
    private readonly extension: ExtensionService,
    options?: PatrolServiceOptions
  ) {
    this.fetchImpl = options?.fetchImpl;
    this.skipDns = Boolean(options?.skipDns);
    this.llm = options?.llm;
    this.automation = options?.automation;
  }

  private seedFromExtension(): PatrolTarget[] {
    const refresh = this.extension.refresh();
    return refresh.targets.map((url) => {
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
    const rssReplacements: Record<string, { url: string; sourceId: string; label: string }> = {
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

    let changed = 0;
    const existingUrls = new Set(targets.map((t) => t.url));
    const next: PatrolTarget[] = [];

    for (const t of targets) {
      const normalizedUrl = t.url.trim().replace(/\/+$/, '');
      const repl = rssReplacements[normalizedUrl];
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
              countTowardSelection: false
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
    const rssTargets = current.filter((t) => t.transport === 'rss');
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
    const merged = [...nextExt, ...disabledOldExt, ...rssTargets];
    this.store.setValue(PATROL_TARGETS_KEY, JSON.stringify(merged));
    return merged;
  }

  async upsertTarget(input: UpsertPatrolTargetInput): Promise<PatrolTarget> {
    const trimmedUrl = input.url.trim();
    const resolved = resolveTarget(trimmedUrl);
    if (input.transport === 'rss') {
      await assertSafePublicUrl(resolved, { skipDns: this.skipDns });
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
    const enabled = input.enabled ?? true;
    const candidateCount =
      targets.filter((t, i) => i !== existingIdx && t.enabled).length + (enabled ? 1 : 0);
    if (candidateCount > MAX_REFRESH_TARGETS) {
      throw new CaptureError(`启用中的巡检页面数量不能超过 ${MAX_REFRESH_TARGETS} 个`);
    }

    const base: PatrolTarget = {
      id: existingIdx >= 0 ? targets[existingIdx]!.id : input.id?.trim() || `pt_${randomUUID().slice(0, 8)}`,
      label: input.label.trim() || defaultLabelForUrl(trimmedUrl),
      url: trimmedUrl,
      sourceId,
      transport: input.transport,
      enabled,
      cadence: input.cadence ?? 'daily',
      parserMode,
      ...(input.selectorConfig?.itemSelector ? { selectorConfig: input.selectorConfig } : {}),
      ...(existingIdx >= 0
        ? {
            lastCapturedAt: targets[existingIdx]!.lastCapturedAt,
            lastState: targets[existingIdx]!.lastState,
            lastMessage: targets[existingIdx]!.lastMessage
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

  recordCaptureResult(pageUrl: string, state: 'ok' | 'challenge' | 'error', message: string): void {
    const targets = this.listTargets();
    let incoming: URL;
    try {
      incoming = new URL(pageUrl);
    } catch {
      return;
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
    if (idx < 0) return;
    targets[idx] = {
      ...targets[idx]!,
      lastCapturedAt: new Date().toISOString(),
      lastState: state,
      lastMessage: message.slice(0, 180)
    };
    this.store.setValue(PATROL_TARGETS_KEY, JSON.stringify(targets));
  }

  async runRssPatrol(options?: { targetId?: string; cadence?: 'daily' | 'weekly'; skipDns?: boolean }): Promise<RssPatrolRunResult> {
    const targets = this.listTargets();
    const selected = targets.filter((t) => {
      if (t.transport !== 'rss') return false;
      if (options?.targetId) return t.id === options.targetId;
      if (!t.enabled) return false;
      if (options?.cadence && t.cadence !== options.cadence) return false;
      return true;
    });

    const summary: RssPatrolRunResult = {
      targetsChecked: selected.length,
      targetsSucceeded: 0,
      albumsParsed: 0,
      added: 0,
      updated: 0,
      results: []
    };

    const nowIso = new Date().toISOString();
    let mutatedTargets = false;

    for (const target of selected) {
      const resolvedUrl = resolveTarget(target.url);
      const idx = targets.findIndex((t) => t.id === target.id);
      try {
        const capture = await fetchAndParseRssFeed(
          { sourceId: target.sourceId, url: resolvedUrl },
          { fetchImpl: this.fetchImpl, skipDns: options?.skipDns ?? this.skipDns }
        );
        const receipt = saveCapture(this.store, capture);
        const msg = `RSS 解析 ${capture.albums.length} 张专辑（新增 ${receipt.added}，更新 ${receipt.updated}）`;
        this.extension.report({
          source: target.sourceId,
          state: 'ok',
          message: msg,
          url: resolvedUrl,
          at: nowIso
        });
        if (idx >= 0) {
          targets[idx] = { ...targets[idx]!, lastCapturedAt: nowIso, lastState: 'ok', lastMessage: msg };
          mutatedTargets = true;
        }
        summary.targetsSucceeded += 1;
        summary.albumsParsed += capture.albums.length;
        summary.added += receipt.added;
        summary.updated += receipt.updated;
        summary.results.push({
          targetId: target.id,
          sourceId: target.sourceId,
          label: target.label,
          state: 'ok',
          albums: capture.albums.length,
          added: receipt.added,
          updated: receipt.updated,
          message: msg
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'RSS 抓取失败';
        const state: 'challenge' | 'error' = /验证|限流|403|429/.test(msg) ? 'challenge' : 'error';
        this.extension.report({
          source: target.sourceId,
          state,
          message: msg,
          url: resolvedUrl,
          at: nowIso
        });
        if (idx >= 0) {
          targets[idx] = { ...targets[idx]!, lastCapturedAt: nowIso, lastState: state, lastMessage: msg.slice(0, 180) };
          mutatedTargets = true;
        }
        summary.results.push({
          targetId: target.id,
          sourceId: target.sourceId,
          label: target.label,
          state,
          albums: 0,
          added: 0,
          updated: 0,
          message: msg
        });
      }
    }

    if (mutatedTargets) {
      this.store.setValue(PATROL_TARGETS_KEY, JSON.stringify(targets));
    }
    if (summary.added > 0 || summary.updated > 0) {
      this.automation?.scheduleAfterCapture();
    }
    return summary;
  }

  async testParseTarget(input: {
    url: string;
    transport: 'rss' | 'extension';
    sourceId?: string;
    parserMode?: PatrolTarget['parserMode'];
    selectorConfig?: PatrolSelectorConfig;
    html?: string;
    skipDns?: boolean;
  }): Promise<PatrolTestPreview> {
    const resolvedUrl = resolveTarget(input.url.trim());
    const matched = matchBuiltInSourceByUrl(resolvedUrl);
    const sourceId = input.sourceId?.trim() || matched?.sourceId || customSourceIdForUrl(resolvedUrl);

    if (input.html && input.html.trim()) {
      const capture = await parseCustomCapturedPage(input.html, resolvedUrl, {
        sourceId,
        parserMode: input.parserMode,
        selectorConfig: input.selectorConfig,
        store: this.store,
        llm: this.llm
      });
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

    if (input.transport !== 'rss') {
      throw new CaptureError('浏览器扩展抓取页面请先在「测试 HTML」粘贴目标页源码后再试抓预览');
    }

    const capture = await fetchAndParseRssFeed(
      { sourceId, url: resolvedUrl },
      { fetchImpl: this.fetchImpl, skipDns: input.skipDns ?? this.skipDns }
    );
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
    this.cron = new Cron('15 8 * * *', { timezone, protect: true }, async () => {
      const targets = this.listTargets().filter((t) => t.enabled && t.transport === 'rss');
      if (!targets.length) return;
      const isMonday = new Date().getDay() === 1;
      for (const t of targets) {
        if (t.cadence === 'weekly' && !isMonday) continue;
        await this.runRssPatrol({ targetId: t.id });
      }
    });
  }

  stop(): void {
    this.cron?.stop();
    this.cron = undefined;
  }
}
