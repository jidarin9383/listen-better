import { copyFileSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { RecommendationItem, RecommendationSet } from '../shared/personal.js';
import type { Album } from '../shared/types.js';
import { computeTasteData, readTasteCalibration, splitArtistNorms, TASTE_CALIBRATION_KEY } from '../server/personal/profile.js';
import { LEARNING_RESET_KEY } from '../server/personal/learning.js';
import { rankRecommendations } from '../server/recommendations/ranker.js';
import { normalizeIdentity } from '../server/sources/parsers.js';
import { DB_FILENAME, resolveDbPath, Store } from '../server/store.js';

const explicitSources = "source IN ('in-app', 'legacy-migration')";
const snapshots = {
  preference_signals: `CASE WHEN ${explicitSources} THEN julianday(action_at)
    ELSE max(julianday(observed_at), julianday(coalesce(action_at, observed_at))) END`,
  listening_events: 'max(julianday(played_at), julianday(created_at))',
  import_batches: 'julianday(created_at)',
  artist_metadata: 'julianday(updated_at)',
  album_reviews_ai: 'julianday(generated_at)',
  taste_avoidance_overrides: 'julianday(created_at)',
  recommendation_sets: 'julianday(created_at)',
  recommendation_impressions: 'julianday(shown_at)',
  artist_similarity: 'julianday(fetched_at)',
  taste_predictions: 'julianday(predicted_at)'
};

function copyReplayTables(source: DatabaseSync, target: DatabaseSync): void {
  for (const table of [...Object.keys(snapshots), 'taste_model_state']) {
    const schema = source.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = ?")
      .get(table) as { sql: string };
    target.exec(schema.sql);
    if (table === 'taste_model_state') continue;
    const rows = source.prepare(`SELECT * FROM ${table} ORDER BY rowid`).iterate() as Iterable<Record<string, SQLOutputValue>>;
    let insert;
    for (const row of rows) {
      const values = Object.values(row);
      insert ??= target.prepare(`INSERT INTO ${table} VALUES (${values.map(() => '?').join(', ')})`);
      insert.run(...values);
    }
  }
}

interface Signal {
  candidate_id: string | null;
  artist_norm: string;
  title_norm: string;
  recommendation_set_id: string | null;
  action_at: string;
  reaction: 'liked' | 'disliked' | null;
}

interface Exposure {
  set: RecommendationSet;
  cutoff: number;
  slots: Map<string, RecommendationItem['slotType']>;
}

const metrics = () => ({
  coreCount: 0, explicitFeedback: 0, liked: 0, disliked: 0, unknown: 0,
  exploreCount: 0, newArtistHits: 0
});

function albumIdentity(album: Album): string {
  return `${normalizeIdentity(album.artist)}:${normalizeIdentity(album.title)}`;
}

export function runPersonalFeedbackReplay(store: Store, options: { now?: Date } = {}) {
  const now = options.now ?? new Date();
  const asOf = now.toISOString();
  const db = new DatabaseSync(':memory:');
  try {
    copyReplayTables(store.database, db);
    const settings = store.settings();
    const calibration = readTasteCalibration(store);
    const resetAt = store.getValue(LEARNING_RESET_KEY);
    const signals = db.prepare(`
      SELECT candidate_id, artist_norm, title_norm, recommendation_set_id, action_at, reaction
      FROM preference_signals
      WHERE ${explicitSources} AND julianday(action_at) <= julianday(?)
      ORDER BY julianday(action_at), rowid
    `).all(asOf) as unknown as Signal[];
    const timedSignals = signals.map((signal) => ({ signal, at: Date.parse(signal.action_at) }));
    const exposureRows = db.prepare(`
      SELECT s.id, s.payload_json, i.album_id, i.slot_type, i.shown_at
      FROM recommendation_sets s JOIN recommendation_impressions i ON i.recommendation_set_id = s.id
      WHERE julianday(s.created_at) <= julianday(?) AND julianday(i.shown_at) <= julianday(?)
      ORDER BY julianday(s.created_at), julianday(i.shown_at), s.rowid, i.rank, i.rowid
    `).all(asOf, asOf) as {
      id: string; payload_json: string; album_id: string; slot_type: RecommendationItem['slotType']; shown_at: string;
    }[];
    const exposures = new Map<string, Exposure>();
    const setIdentities = new Map<string, Map<string, string>>();
    const orderedImpressions: { setId: string; albumId: string; identity?: string; shownMs: number; order: number }[] = [];
    for (const [order, row] of exposureRows.entries()) {
      const shownMs = Date.parse(row.shown_at);
      let exposure = exposures.get(row.id);
      if (!exposure) {
        const set = JSON.parse(row.payload_json) as RecommendationSet;
        exposure = { set, cutoff: shownMs, slots: new Map() };
        exposures.set(row.id, exposure);
        setIdentities.set(row.id, new Map(set.items.map(({ album }) => [album.id, albumIdentity(album)])));
      } else if (shownMs < exposure.cutoff) {
        exposure.cutoff = shownMs;
      }
      exposure.slots.set(row.album_id, row.slot_type);
      orderedImpressions.push({
        setId: row.id,
        albumId: row.album_id,
        identity: setIdentities.get(row.id)?.get(row.album_id),
        shownMs,
        order
      });
    }
    orderedImpressions.sort((a, b) => a.shownMs - b.shownMs || a.order - b.order);
    const attributedReaction = new Map<string, Signal['reaction']>();
    for (const { signal, at } of timedSignals) {
      const sigIdentity = `${signal.artist_norm}:${signal.title_norm}`;
      const matched = orderedImpressions.findLast((imp) =>
        imp.shownMs <= at &&
        (!signal.recommendation_set_id || imp.setId === signal.recommendation_set_id) &&
        (signal.candidate_id ? imp.albumId === signal.candidate_id : imp.identity === sigIdentity)
      );
      if (matched) attributedReaction.set(`${matched.setId}:${matched.albumId}`, signal.reaction);
    }
    const latestRow = db.prepare(`
      SELECT id FROM recommendation_sets WHERE julianday(created_at) <= julianday(?)
      ORDER BY julianday(created_at) DESC, rowid DESC LIMIT 1
    `).get(asOf) as { id: string } | undefined;

    let cutoffIso = asOf;
    let albums: Album[] = [];
    db.function('replay_cutoff', () => cutoffIso);
    for (const [table, time] of Object.entries(snapshots)) {
      db.exec(`CREATE TEMP VIEW ${table} AS
        SELECT rowid, * FROM main.${table} WHERE ${time} < julianday(replay_cutoff())`);
    }
    // Store consumers share the scratch database. Learning writes only its derived state here.
    const replayStore: Store = Object.create(Store.prototype, {
      database: { value: db },
      settings: { value: () => settings },
      albums: { value: () => albums },
      getValue: { value: (key: string) => {
        if (key === LEARNING_RESET_KEY) return resetAt && Date.parse(resetAt) < Date.parse(cutoffIso) ? resetAt : null;
        if (key !== TASTE_CALIBRATION_KEY || !calibration || !(Date.parse(calibration.updatedAt) < Date.parse(cutoffIso))) return null;
        return JSON.stringify({
          ...calibration,
          albumVotes: Object.fromEntries(Object.entries(calibration.albumVotes)
            .filter(([, vote]) => Date.parse(vote.votedAt) < Date.parse(cutoffIso)))
        });
      } }
    });

    function measure(set: RecommendationSet, knownArtists: Set<string>) {
      const result = metrics();
      const seen = new Set<string>();
      for (const { album, slotType } of set.items) {
        if (seen.has(album.id)) continue;
        seen.add(album.id);
        if (slotType === 'preference') {
          result.coreCount++;
          const label = attributedReaction.get(`${set.id}:${album.id}`);
          if (label === 'liked' || label === 'disliked') {
            result.explicitFeedback++;
            result[label]++;
          } else {
            result.unknown++;
          }
        } else if (slotType === 'exploration') {
          result.exploreCount++;
          const artistIds = splitArtistNorms(album.artist);
          if (artistIds.length && artistIds.every((id) => !knownArtists.has(id))) result.newArtistHits++;
        }
      }
      return result;
    }

    function knownArtistsAt(cutoff: number): Set<string> {
      const rows = db.prepare(`
        SELECT artist FROM main.listening_events
          WHERE max(julianday(played_at), julianday(created_at)) < julianday(?)
        UNION
        SELECT artist FROM main.preference_signals
          WHERE (CASE WHEN ${explicitSources} THEN julianday(action_at)
                 ELSE max(julianday(observed_at), julianday(coalesce(action_at, observed_at))) END) < julianday(?)
      `).all(new Date(cutoff).toISOString(), new Date(cutoff).toISOString()) as { artist: string }[];
      return new Set(rows.flatMap(({ artist }) => splitArtistNorms(artist)));
    }

    const historicalTotals = metrics();
    const latestTotals = metrics();
    let latestCutoff: string | null = null;
    const cuts = [];
    for (const exposure of [...exposures.values()].sort((a, b) => a.cutoff - b.cutoff)) {
      const at = new Date(exposure.cutoff);
      cutoffIso = at.toISOString();
      const seenObserved = new Set<string>();
      const observedItems = exposure.set.items.flatMap((item) => {
        const slotType = exposure.slots.get(item.album.id);
        if (slotType === undefined || seenObserved.has(item.album.id)) return [];
        seenObserved.add(item.album.id);
        return [{ ...item, slotType }];
      });
      const knownArtists = knownArtistsAt(exposure.cutoff);
      if (exposure.set.id === latestRow?.id) {
        latestCutoff ??= cutoffIso;
        const counts = measure({ ...exposure.set, items: observedItems }, knownArtists);
        for (const key of Object.keys(counts) as (keyof typeof counts)[]) latestTotals[key] += counts[key];
      }
      // The stored slate is the recoverable historical catalog. Current album state can contain later feedback.
      albums = observedItems.map(({ album }) => ({
        ...album,
        listeningStatus: undefined,
        sources: album.sources.filter(({ observedAt }) => Date.parse(observedAt) <= exposure.cutoff),
        enrichmentTags: album.enrichmentTags?.filter(({ observedAt }) => Date.parse(observedAt) <= exposure.cutoff)
      }));
      const ranked = rankRecommendations(replayStore, computeTasteData(replayStore, at), at);
      const counts = measure({ ...ranked, id: exposure.set.id }, knownArtists);
      for (const key of Object.keys(counts) as (keyof typeof counts)[]) historicalTotals[key] += counts[key];
      cuts.push({ setId: exposure.set.id, cutoff: cutoffIso, candidateCount: albums.length, ...counts });
    }

    const explicitSampleCount = signals.filter(({ reaction }) => reaction === 'liked' || reaction === 'disliked').length;
    return {
      asOf,
      explicitSampleCount,
      sampleInsufficient: explicitSampleCount === 0 || historicalTotals.explicitFeedback === 0,
      latest: {
        setId: latestRow?.id ?? null,
        cutoff: latestCutoff,
        ...latestTotals
      },
      historical: { candidateScope: 'recorded-impressions', settingsScope: 'current', cutoffCount: cuts.length, ...historicalTotals, cuts }
    };
  } finally {
    db.close();
  }
}

function fileVersion(path: string): string | undefined {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function replaySnapshot(inputPath: string) {
  const path = realpathSync(inputPath);
  for (let attempt = 0; attempt < 3; attempt++) {
    const directory = mkdtempSync(join(tmpdir(), 'replay-personal-feedback-'));
    const copy = join(directory, DB_FILENAME);
    try {
      const main = fileVersion(path);
      const wal = fileVersion(path + '-wal');
      if (!main) continue;
      try {
        copyFileSync(path, copy);
        if (wal) copyFileSync(path + '-wal', copy + '-wal');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (fileVersion(path) !== main || fileVersion(path + '-wal') !== wal) continue;
      const store = new Store(directory);
      try {
        return runPersonalFeedbackReplay(store);
      } finally {
        store.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  throw new Error('重试 3 次后仍无法确认 SQLite 快照一致');
}

function main(): void {
  const { values } = parseArgs({ options: { db: { type: 'string' }, json: { type: 'boolean' } } });
  const path = values.db ?? resolveDbPath(
    process.env.LISTEN_BETTER_DATA_DIR ?? process.env.ALBUM_RELAY_DATA_DIR ?? './data'
  );
  const report = replaySnapshot(path);
  if (values.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`显式喜欢或不喜欢样本 ${report.explicitSampleCount} 条，历史切分 ${report.historical.cutoffCount} 个`);
  for (const [label, row] of [['最新推荐', report.latest], ['历史回放', report.historical]] as const) {
    console.log(`${label}｜核心反馈 ${row.explicitFeedback}/${row.coreCount}，喜欢 ${row.liked}/${row.coreCount}，不喜欢 ${row.disliked}/${row.coreCount}，未知 ${row.unknown}/${row.coreCount}，探索新艺人 ${row.newArtistHits}/${row.exploreCount}`);
  }
  if (report.sampleInsufficient) console.log('样本不足，无法判断历史核心位的反馈表现。');
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`回放失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
