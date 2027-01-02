import { randomUUID } from 'node:crypto';
import type { Store } from './store.js';
import type { LlmClient } from './ai/client.js';
import { getAiSettings } from './ai/client.js';
import { maintainWeeklyRecommendations } from './ai/curator.js';
import type { ReviewQueue } from './ai/reviews.js';
import { resolveAlbumListenLinks, readListenLinksCacheMap } from './links.js';
import type { NeteaseClient } from './netease.js';
import { autoCorroborateAlbums } from './personal/corroborate.js';
import { enrichArtistGenres } from './personal/enrichment.js';
import { getNeteaseSyncStatus, syncNeteaseTaste } from './personal/netease-sync.js';
import { todayInTimezone } from './policy.js';
import { listRecommendationSets, listUpcomingAlbums } from './recommendations/ranker.js';
import type { Runner } from './runner.js';
import type { TelegramService } from './telegram/service.js';
import type { Album } from '../shared/types.js';

export interface AutomationDeps {
  store: Store;
  aiClient: LlmClient;
  reviewQueue: ReviewQueue;
  runner: Runner;
  netease: NeteaseClient;
  telegram?: TelegramService;
  /** Looks up a small batch of public similar-artist data; omitted where the network is off limits. */
  refreshSimilarArtists?: (isStopped: () => boolean) => Promise<unknown>;
  /** Looks up excerpts of the albums the user sees next. */
  preparePreviews?: (albums: Album[]) => void;
}

/**
 * Coordinates debounced, non-overlapping background automation whenever new pages are captured,
 * personal taste data changes, or rules are updated.
 */
export class AutomationCoordinator {
  private captureTimer: ReturnType<typeof setTimeout> | null = null;
  private tasteTimer: ReturnType<typeof setTimeout> | null = null;
  private bootstrapTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingEnrich = false;
  private stopped = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: AutomationDeps) {}

  private async withLock<T>(prefix: string, fn: () => Promise<T> | T): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const owner = `auto:${prefix}:${randomUUID()}`;
    if (!this.deps.store.acquireLock(owner)) return { acquired: false };
    try {
      const value = await fn();
      return { acquired: true, value };
    } finally {
      this.deps.store.releaseLock(owner);
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    if (this.stopped) return this.queue;
    this.queue = this.queue
      .then(async () => {
        if (!this.stopped) await task();
      })
      .catch(() => {
        // Keep the background coordinator resilient; failures never crash the server.
      });
    return this.queue;
  }

  scheduleAfterCapture(delayMs = 8000): void {
    if (this.stopped) return;
    if (this.captureTimer) clearTimeout(this.captureTimer);
    this.captureTimer = setTimeout(() => {
      this.captureTimer = null;
      this.enqueue(() => this.runCapturePipeline());
    }, delayMs);
    this.captureTimer.unref?.();
  }

  scheduleAfterTasteChange(enrichArtists: boolean, delayMs = 1500): void {
    if (this.stopped) return;
    if (enrichArtists) this.pendingEnrich = true;
    if (this.tasteTimer) clearTimeout(this.tasteTimer);
    this.tasteTimer = setTimeout(() => {
      this.tasteTimer = null;
      const shouldEnrich = this.pendingEnrich;
      this.pendingEnrich = false;
      this.enqueue(() => this.runTastePipeline(shouldEnrich));
    }, delayMs);
    this.tasteTimer.unref?.();
  }

  bootstrapIfNeeded(): void {
    if (this.stopped || this.bootstrapTimer) return;
    this.bootstrapTimer = setTimeout(() => {
      this.bootstrapTimer = null;
      this.enqueue(async () => {
        const { store, aiClient } = this.deps;
        const hasSelected = store.albums().some((a) => !a.excluded && a.decision?.status === 'selected');
        if (hasSelected && listRecommendationSets(store, 1).length === 0) {
          await maintainWeeklyRecommendations(store, {}, aiClient);
        }
      });
    }, 500);
    this.bootstrapTimer.unref?.();
  }

  triggerNow(): Promise<void> {
    if (this.captureTimer) {
      clearTimeout(this.captureTimer);
      this.captureTimer = null;
    }
    return this.enqueue(() => this.runCapturePipeline());
  }

  private async runCapturePipeline(): Promise<void> {
    if (this.stopped) return;
    const { store, aiClient, reviewQueue, runner, netease } = this.deps;

    const corr = await this.withLock('corroborate', () => autoCorroborateAlbums(store));
    if (!corr.acquired) {
      if (!this.stopped) this.scheduleAfterCapture(5000);
      return;
    }

    if (this.stopped) return;
    try {
      if (store.getValue('netease-configured') === 'true') {
        const timezone = store.settings().schedule.timezone;
        const { lastSyncAt } = getNeteaseSyncStatus(store);
        const lastSync = lastSyncAt ? new Date(lastSyncAt) : null;
        const syncedToday = lastSync && Number.isFinite(lastSync.getTime()) &&
          todayInTimezone(timezone, lastSync) === todayInTimezone(timezone);
        if (!syncedToday && (await netease.status()).loggedIn && !this.stopped) {
          await syncNeteaseTaste(store, netease);
        }
      }
    } catch (error) {
      console.warn('Automatic NetEase listening sync failed:', error instanceof Error ? error.name : 'unknown error');
    }

    if (this.stopped) return;
    const cacheMap = readListenLinksCacheMap(store);
    const linkTargets = store
      .albums()
      .filter((a) => !a.excluded && a.decision?.status === 'selected')
      .filter((a) => {
        const c = cacheMap.get(a.id);
        return !(c?.spotify_url || a.capturedLinks?.spotify) || !(c?.youtube_music_url || a.capturedLinks?.youtubeMusic);
      })
      .slice(0, 6);

    for (const album of linkTargets) {
      if (this.stopped) return;
      try {
        await resolveAlbumListenLinks(store, album);
      } catch {
        // Ignore transient third-party lookup failures.
      }
    }

    if (this.stopped) return;
    try {
      await maintainWeeklyRecommendations(store, {}, aiClient);
    } catch {
      // Recommendation failures do not block reviews or delivery.
    }

    if (this.stopped) return;
    const aiCfg = getAiSettings(store);
    if (aiCfg.enabled && aiCfg.autoReviewSelected) {
      reviewQueue.enqueueSelected(store, aiClient);
    }
    this.prepareUpcoming();

    if (this.stopped) return;
    const appEnv = (process.env.LISTEN_BETTER_ENV ?? '').trim().toLowerCase();
    const isStagingBlocked =
      (appEnv === 'staging' || appEnv === 'test') &&
      process.env.LISTEN_BETTER_STAGING_ALLOW_EXTERNAL_WRITES !== 'true';
    if (isStagingBlocked) return;

    const settings = store.settings();
    if (settings.autoSyncPlaylist !== false && store.getValue('netease-configured') === 'true') {
      try {
        const status = await netease.status();
        if (status.loggedIn && !this.stopped) {
          runner.start('auto_sync');
          await runner.wait();
        }
      } catch {
        // Skip auto sync if NetEase CLI check fails or runner lock is busy.
      }
    }

    if (!this.stopped && this.deps.telegram) {
      try {
        await this.deps.telegram.notifyAfterCapture();
      } catch {
        // Non-fatal
      }
    }
    await this.refreshArtists();
  }

  /** Has the short note and the excerpt of each album ready before the user gets to it. */
  private prepareUpcoming(): void {
    const { store, aiClient, reviewQueue, preparePreviews } = this.deps;
    const upcoming = listUpcomingAlbums(store);
    preparePreviews?.(upcoming);
    const aiCfg = getAiSettings(store);
    if (aiCfg.enabled && aiCfg.autoReviewSelected) reviewQueue.enqueueUpcoming(store, aiClient, upcoming);
  }

  private async refreshArtists(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.deps.refreshSimilarArtists?.(() => this.stopped);
    } catch (error) {
      console.warn('Similar-artist refresh failed:', error instanceof Error ? error.message : 'unknown error');
    }
  }

  private async runTastePipeline(shouldEnrich: boolean): Promise<void> {
    if (this.stopped) return;
    const { store, aiClient } = this.deps;
    if (shouldEnrich) {
      for (let round = 0; round < 2; round++) {
        if (this.stopped) return;
        const step = await this.withLock('enrich', () => enrichArtistGenres(store));
        if (!step.acquired) {
          this.scheduleAfterTasteChange(true, 5000);
          return;
        }
        if (step.value.remainingPendingCount === 0 || step.value.scannedArtists === 0) break;
      }
    }
    if (this.stopped) return;
    try {
      await maintainWeeklyRecommendations(store, {}, aiClient);
    } catch {
      // Non-fatal
    }
    if (this.stopped) return;
    // A dismissal moves the page on, so the albums after it are due.
    this.prepareUpcoming();
    await this.refreshArtists();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.captureTimer) {
      clearTimeout(this.captureTimer);
      this.captureTimer = null;
    }
    if (this.tasteTimer) {
      clearTimeout(this.tasteTimer);
      this.tasteTimer = null;
    }
    if (this.bootstrapTimer) {
      clearTimeout(this.bootstrapTimer);
      this.bootstrapTimer = null;
    }
    await this.queue;
  }
}
