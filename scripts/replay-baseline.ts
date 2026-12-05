import { closeSync, copyFileSync, existsSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { decide, defaultSettings, effectiveVotes, todayInTimezone } from '../server/policy.js';
import { getSourceDefinition } from '../server/sources/registry.js';
import { resolveDbPath } from '../server/store.js';
import type { Album, Decision, Settings, SourceName } from '../shared/types.js';

export interface ReplayOptions {
  today?: string;
  windowDays?: number;
  rymMinScore?: number;
  rymMinVotes?: number;
  aotyMinScore?: number;
  aotyMinVotes?: number;
  includeBandcampServer?: boolean;
}

interface ReferenceScore {
  source: 'rym' | 'aoty';
  score: number;
  scale: number;
  normalizedScore: number;
  effectiveVotes: number;
}

interface MissedAlbum extends Pick<Album, 'artist' | 'title' | 'releaseDate' | 'genres'> {
  referenceScores: ReferenceScore[];
  serverSources: SourceName[];
  serverDecision: Decision;
}

export interface ReplayReport {
  today: string;
  windowDays: number;
  totalAlbums: number;
  inWindowAlbums: number;
  labeledCount: number;
  groundTruthCount: number;
  serverSelectedCount: number;
  serverSelectedLabeledCount: number;
  truePositives: number;
  falsePositivesOnLabeled: number;
  falseNegatives: number;
  recall: number | null;
  precisionOnLabeled: number | null;
  precisionOverall: number | null;
  missedByGenre: { genre: string; count: number }[];
  missedTopAlbums: MissedAlbum[];
  duplicateVoteDiagnostics: {
    mcAndPitchforkWithoutCommunity: number;
    radarWithoutQualityScore: number;
    editorialOnlyMultiSource: number;
  };
}

const DAY_MS = 86_400_000;
const COMMUNITY_SOURCES = new Set(['rym', 'aoty', 'douban', 'sputnikmusic']);

function calendarDay(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return '';
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : '';
}

function latestObservationDay(album: Album): string {
  let latest = '';
  for (const { observedAt } of album.sources) {
    if (typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt))) continue;
    const day = calendarDay(observedAt.slice(0, 10));
    if (day > latest) latest = day;
  }
  return latest;
}

function compareReferenceScores(a: ReferenceScore, b: ReferenceScore): number {
  return b.normalizedScore - a.normalizedScore || b.effectiveVotes - a.effectiveVotes;
}

export function evaluateReplayBaseline(albums: Album[], settings: Settings, options: ReplayOptions = {}): ReplayReport {
  const {
    windowDays = 90, rymMinScore = 3.5, rymMinVotes = 100, aotyMinScore = 80, aotyMinVotes = 100,
    includeBandcampServer = false
  } = options;
  if (!Number.isSafeInteger(windowDays) || windowDays < 0) {
    throw new Error('窗口天数必须为非负整数');
  }

  const datedAlbums = albums.map(album => ({
    album,
    releaseDay: calendarDay(album.releaseDate),
    observationDay: latestObservationDay(album)
  }));
  let today = options.today;
  if (today === undefined) {
    let latest = '';
    for (const { releaseDay, observationDay } of datedAlbums) {
      if (releaseDay > latest) latest = releaseDay;
      if (observationDay > latest) latest = observationDay;
    }
    today = latest || todayInTimezone(settings.schedule.timezone);
  }
  if (!calendarDay(today)) throw new Error('回放日期必须为有效的 YYYY-MM-DD');

  const replaySettings = { ...settings, lookbackDays: windowDays };
  const todayMs = Date.parse(today);
  const missed: MissedAlbum[] = [];
  const genreCounts = new Map<string, number>();
  let inWindowAlbums = 0;
  let labeledCount = 0;
  let groundTruthCount = 0;
  let serverSelectedCount = 0;
  let serverSelectedLabeledCount = 0;
  let truePositives = 0;
  const duplicateVoteDiagnostics = {
    mcAndPitchforkWithoutCommunity: 0,
    radarWithoutQualityScore: 0,
    editorialOnlyMultiSource: 0
  };

  for (const { album, releaseDay, observationDay } of datedAlbums) {
    if (album.excluded === true || album.format === 'Reissue') continue;
    const age = (todayMs - Date.parse(releaseDay || observationDay)) / DAY_MS;
    if (!(age >= 0 && age <= windowDays)) continue;
    inWindowAlbums++;

    const referenceScores: ReferenceScore[] = [];
    for (const obs of album.sources) {
      if ((obs.source !== 'rym' && obs.source !== 'aoty') || obs.status !== 'ok' ||
          typeof obs.score !== 'number' || !Number.isFinite(obs.score)) continue;
      const scale = Number.isFinite(obs.scale) && obs.scale > 0 ? obs.scale : obs.source === 'rym' ? 5 : 100;
      referenceScores.push({
        source: obs.source,
        score: obs.score,
        scale,
        normalizedScore: obs.score / scale,
        effectiveVotes: effectiveVotes(obs, settings.allowApproximateVotes ?? true)
      });
    }
    const labeled = referenceScores.length > 0;
    const inGroundTruth = referenceScores.some(({ source, score, effectiveVotes: votes }) =>
      source === 'rym' ? score >= rymMinScore && votes >= rymMinVotes : score >= aotyMinScore && votes >= aotyMinVotes);
    if (labeled) labeledCount++;
    if (inGroundTruth) groundTruthCount++;

    const sources = album.sources.filter(({ source }) =>
      getSourceDefinition(source)?.transport === 'server' || (includeBandcampServer && source === 'bandcamp_daily'));
    const serverDecision = decide({ ...album, releaseDate: releaseDay, sources }, replaySettings, today);
    if (serverDecision.status === 'selected') {
      serverSelectedCount++;
      if (labeled) serverSelectedLabeledCount++;
      if (inGroundTruth) truePositives++;

      const qualified = new Set(serverDecision.qualifyingSources);
      if (qualified.has('metacritic') && qualified.has('pitchfork') &&
          !album.sources.some(obs => obs.status === 'ok' && COMMUNITY_SOURCES.has(obs.source))) {
        duplicateVoteDiagnostics.mcAndPitchforkWithoutCommunity++;
      }
      // ListenBrainz is registered as editorial, but the policy admits it as a separate radar path.
      if (qualified.has('listenbrainz') &&
          !sources.some(obs => qualified.has(obs.source) && obs.status === 'ok' && obs.score != null &&
            getSourceDefinition(obs.source)?.role === 'scored')) {
        duplicateVoteDiagnostics.radarWithoutQualityScore++;
      }
      if (qualified.size >= 2 && !qualified.has('listenbrainz') &&
          [...qualified].every(source => getSourceDefinition(source)?.role === 'editorial' &&
            sources.filter(obs => obs.source === source && obs.status === 'ok').every(obs => obs.score === null))) {
        duplicateVoteDiagnostics.editorialOnlyMultiSource++;
      }
    } else if (inGroundTruth) {
      const genres = [...new Set((album.genres ?? []).map(genre => genre.trim()).filter(Boolean))];
      for (const genre of genres) genreCounts.set(genre, (genreCounts.get(genre) ?? 0) + 1);
      missed.push({
        artist: album.artist, title: album.title, releaseDate: album.releaseDate, genres,
        referenceScores: referenceScores.sort(compareReferenceScores),
        serverSources: [...new Set(sources.map(obs => obs.source))],
        serverDecision
      });
    }
  }

  return {
    today, windowDays, totalAlbums: albums.length, inWindowAlbums, labeledCount, groundTruthCount,
    serverSelectedCount, serverSelectedLabeledCount, truePositives,
    falsePositivesOnLabeled: serverSelectedLabeledCount - truePositives,
    falseNegatives: missed.length,
    recall: groundTruthCount ? truePositives / groundTruthCount : null,
    precisionOnLabeled: serverSelectedLabeledCount ? truePositives / serverSelectedLabeledCount : null,
    precisionOverall: serverSelectedCount ? truePositives / serverSelectedCount : null,
    missedByGenre: [...genreCounts].map(([genre, count]) => ({ genre, count }))
      .sort((a, b) => b.count - a.count || a.genre.localeCompare(b.genre, 'en')).slice(0, 15),
    missedTopAlbums: missed.sort((a, b) => compareReferenceScores(a.referenceScores[0]!, b.referenceScores[0]!) ||
      a.artist.localeCompare(b.artist, 'en') || a.title.localeCompare(b.title, 'en')).slice(0, 20),
    duplicateVoteDiagnostics
  };
}

function readConfig(path: string): { albums: Album[]; settings: Settings } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("SELECT key, value FROM config WHERE key IN ('albums', 'settings')").all();
    const config = new Map(rows.map(row => [row.key, String(row.value)]));
    const albums = config.get('albums');
    const settings = config.get('settings');
    return {
      albums: albums === undefined ? [] : JSON.parse(albums) as Album[],
      settings: settings === undefined ? structuredClone(defaultSettings) : JSON.parse(settings) as Settings
    };
  } finally {
    db.close();
  }
}

function usesWal(path: string): boolean {
  // SQLite header bytes 18 and 19 contain the write/read file format versions.
  const fd = openSync(path, 'r');
  try {
    const versions = Buffer.alloc(2);
    return readSync(fd, versions, 0, versions.length, 18) === versions.length &&
      (versions[0] === 2 || versions[1] === 2);
  } finally {
    closeSync(fd);
  }
}

function fileVersion(path: string): string | undefined {
  const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stats) return undefined;
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(':');
}

function readHistory(inputPath: string): ReturnType<typeof readConfig> {
  const path = realpathSync(inputPath);
  const suffixes = ['-wal', '-shm'];
  const hasSidecars = () => suffixes.some(suffix => existsSync(path + suffix));
  if (!hasSidecars() && !usesWal(path)) {
    const uri = pathToFileURL(path);
    uri.searchParams.set('immutable', '1');
    try {
      const config = readConfig(uri.href);
      if (!hasSidecars() && !usesWal(path)) return config;
    } catch (error) {
      if (!hasSidecars() && !usesWal(path)) throw error;
    }
  }

  const walPath = path + '-wal';
  const shmPath = path + '-shm';
  for (let attempt = 0; attempt < 3; attempt++) {
    // Opening a WAL database read-only can still create or update its shared-memory file.
    const directory = mkdtempSync(join(tmpdir(), 'replay-baseline-'));
    try {
      const mainBefore = fileVersion(path);
      const walBefore = fileVersion(walPath);
      if (mainBefore === undefined) continue;

      const copy = join(directory, basename(path));
      try {
        copyFileSync(path, copy);
        if (walBefore !== undefined) copyFileSync(walPath, copy + '-wal');
        if (existsSync(shmPath)) copyFileSync(shmPath, copy + '-shm');
      } catch (error) {
        // A writer can remove or replace sidecars while closing or checkpointing.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      // A checkpoint can move committed pages into the main file and truncate the WAL
      // between copies. Both source versions must span the entire copy operation.
      if (fileVersion(walPath) !== walBefore || fileVersion(path) !== mainBefore) continue;
      return readConfig(copy);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  throw new Error('重试 3 次后仍无法确认 SQLite WAL 快照一致，历史库在复制期间发生变化');
}

function formatSummary(report: ReplayReport): string {
  const percent = (value: number | null) => value === null ? '无可计算样本' : (value * 100).toFixed(1) + '%';
  const diagnostics = report.duplicateVoteDiagnostics;
  return [
    `离线回放基线｜${report.today}｜过去 ${report.windowDays} 天`,
    `专辑总数 ${report.totalAlbums}，窗口内 ${report.inWindowAlbums}，已标注 ${report.labeledCount}，参照高分 ${report.groundTruthCount}`,
    `服务端入选 ${report.serverSelectedCount}，其中已标注 ${report.serverSelectedLabeledCount}`,
    `命中 ${report.truePositives}，已标注误选 ${report.falsePositivesOnLabeled}，漏网 ${report.falseNegatives}`,
    `召回率 ${percent(report.recall)}，已标注准确率 ${percent(report.precisionOnLabeled)}，整体准确率 ${percent(report.precisionOverall)}`,
    `重复计票诊断｜Metacritic 与 Pitchfork 同时达标且无社区记录 ${diagnostics.mcAndPitchforkWithoutCommunity}，雷达入选且无达标评分 ${diagnostics.radarWithoutQualityScore}，仅无分编辑源组合入选 ${diagnostics.editorialOnlyMultiSource}`,
    `漏网流派｜${report.missedByGenre.map(({ genre, count }) => `${genre}（${count}）`).join('、') || '无统计'}`,
    '漏网专辑（最多 20 张）',
    ...(report.missedTopAlbums.length ? report.missedTopAlbums.map(album =>
      `  ${album.artist} — ${album.title}｜${album.referenceScores.map(s => `${s.source.toUpperCase()} ${s.score}/${s.scale}（${s.effectiveVotes} 票）`).join('、')}｜${album.serverDecision.reasons.join('、')}`) : ['  无'])
  ].join('\n');
}

function main(): void {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      'data-dir': { type: 'string' },
      'window-days': { type: 'string' },
      today: { type: 'string' },
      'include-bandcamp': { type: 'boolean' },
      json: { type: 'boolean' }
    }
  });
  const rawWindow = values['window-days'];
  if (rawWindow !== undefined && !/^\d+$/.test(rawWindow)) throw new Error('--window-days 必须为非负整数');
  const path = values.db ?? resolveDbPath(values['data-dir'] ??
    process.env.LISTEN_BETTER_DATA_DIR ?? process.env.ALBUM_RELAY_DATA_DIR ?? './data');
  const { albums, settings } = readHistory(path);
  const report = evaluateReplayBaseline(albums, settings, {
    today: values.today,
    windowDays: rawWindow === undefined ? undefined : Number(rawWindow),
    includeBandcampServer: values['include-bandcamp']
  });
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
  });
  console.log(values.json ? JSON.stringify(report, null, 2) : formatSummary(report));
}

if (import.meta.main ?? (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`回放失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
