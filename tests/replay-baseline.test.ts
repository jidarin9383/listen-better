import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluateReplayBaseline } from '../scripts/replay-baseline.js';
import { defaultSettings } from '../server/policy.js';
import type { Album, Observation } from '../shared/types.js';

const today = '2025-04-01';
const cli = fileURLToPath(new URL('../scripts/replay-baseline.ts', import.meta.url));

function observation(source: string, score: number | null, scale: number, fields: Partial<Observation> = {}): Observation {
  return { source, score, scale, votes: null, url: '', observedAt: today + 'T12:00:00Z', status: 'ok', ...fields };
}

const rym = (score = 4, votes: number | null = 100) => observation('rym', score, 5, { votes });
const aoty = (score = 85, votes = 100) => observation('aoty', score, 100, { votes });
const pitchfork = (score = 8.4) => observation('pitchfork', score, 10);
const metacritic = () => observation('metacritic', 82, 100, { votes: 4 });
const editorial = (source: string) => observation(source, null, 100, { editorialPick: true });

function album(title: string, sources = [rym()], fields: Partial<Album> = {}): Album {
  return { id: title, artist: 'Test Artist', title, sources, releaseDate: today, format: 'LP', genres: [], excluded: false, ...fields };
}

describe('evaluateReplayBaseline', () => {
  it('uses inclusive window edges, rejects excluded and reissued albums, and prefers release dates', () => {
    const albums = [
      album('today'),
      album('lower bound', [rym()], { releaseDate: '2025-03-25' }),
      album('excluded', [rym()], { excluded: true }),
      album('reissue', [rym()], { format: 'Reissue' }),
      album('too old despite recent observation', [rym()], { releaseDate: '2025-03-24' }),
      album('future despite recent observation', [rym()], { releaseDate: '2025-04-02' }),
      album('latest observation fallback', [
        { ...rym(), observedAt: '2025-03-24T12:00:00Z' },
        { ...aoty(), observedAt: '2025-03-26T12:00:00Z' }
      ], { releaseDate: '' }),
      album('invalid release falls back', [rym()], { releaseDate: '2025-04-31' }),
      album('invalid dates', [{ ...rym(), observedAt: '2025-02-30T12:00:00Z' }], { releaseDate: 'invalid' }),
      album('future fallback', [{ ...rym(), observedAt: '2025-04-02T12:00:00Z' }], { releaseDate: '' }),
      album('no dates', [], { releaseDate: '' })
    ];
    const report = evaluateReplayBaseline(albums, defaultSettings, { today, windowDays: 7 });
    expect(report).toMatchObject({ totalAlbums: 11, inWindowAlbums: 4, groundTruthCount: 4 });
    expect(report.missedTopAlbums.map(({ title }) => title).sort()).toEqual([
      'invalid release falls back', 'latest observation fallback', 'lower bound', 'today'
    ]);
  });

  it.each(['2025-02-29', '2025-4-1', 'invalid'])('rejects invalid replay date %s', invalid => {
    expect(() => evaluateReplayBaseline([], defaultSettings, { today: invalid })).toThrow(/YYYY-MM-DD/);
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])('rejects invalid window %s', windowDays => {
    expect(() => evaluateReplayBaseline([], defaultSettings, { today, windowDays })).toThrow(/窗口天数/);
  });

  it('labels finite successful RYM and AOTY observations and applies both inclusive thresholds', () => {
    const albums = [
      album('RYM boundary', [rym(3.5)]),
      album('RYM approximate', [{ ...rym(3.5, null), votesDisplay: '1k' }]),
      album('AOTY boundary', [aoty(80)]),
      album('one qualifying reference', [rym(3.49), aoty(80)]),
      album('low RYM score', [rym(3.49)]),
      album('low RYM votes', [rym(4, 99)]),
      album('low AOTY score', [aoty(79)]),
      album('low AOTY votes', [aoty(99, 99)]),
      album('blocked reference', [{ ...rym(), status: 'blocked' }]),
      album('nonfinite reference', [rym(Number.NaN)]),
      album('missing reference score', [observation('aoty', null, 100)]),
      album('server score only', [pitchfork()])
    ];
    const report = evaluateReplayBaseline(albums, defaultSettings, { today });
    expect(report).toMatchObject({ labeledCount: 8, groundTruthCount: 4 });
    expect(report.missedTopAlbums.map(({ title }) => title).sort()).toEqual([
      'AOTY boundary', 'RYM approximate', 'RYM boundary', 'one qualifying reference'
    ]);
    expect(report.missedTopAlbums.find(({ title }) => title === 'RYM approximate')?.referenceScores)
      .toMatchObject([{ effectiveVotes: 1000 }]);
  });

  it('computes recall and both precision metrics from distinct denominators', () => {
    const report = evaluateReplayBaseline([
      album('true positive', [rym(), pitchfork()]),
      album('false negative', [aoty(95)]),
      album('labeled false positive', [aoty(60), pitchfork()]),
      album('unlabeled selection', [pitchfork()]),
      album('unlabeled miss', [])
    ], defaultSettings, { today });
    expect(report).toMatchObject({
      labeledCount: 3, groundTruthCount: 2, serverSelectedCount: 3, serverSelectedLabeledCount: 2,
      truePositives: 1, falsePositivesOnLabeled: 1, falseNegatives: 1,
      recall: 1 / 2, precisionOnLabeled: 1 / 2, precisionOverall: 1 / 3
    });
  });

  it('returns null only for metrics whose denominators are zero', () => {
    expect(evaluateReplayBaseline([], defaultSettings, { today, windowDays: 0 })).toMatchObject({
      totalAlbums: 0, inWindowAlbums: 0, recall: null, precisionOnLabeled: null, precisionOverall: null,
      falsePositivesOnLabeled: 0, falseNegatives: 0, missedByGenre: [], missedTopAlbums: []
    });
    expect(evaluateReplayBaseline([album('miss')], defaultSettings, { today })).toMatchObject({
      recall: 0, precisionOnLabeled: null, precisionOverall: null, falseNegatives: 1
    });
    expect(evaluateReplayBaseline([album('unlabeled selection', [pitchfork()])], defaultSettings, { today })).toMatchObject({
      recall: null, precisionOnLabeled: null, precisionOverall: 0, falsePositivesOnLabeled: 0
    });
  });

  it('counts Bandcamp Daily in server replay by default and respects the source toggle', () => {
    const albums = [album('Bandcamp and Pitchfork', [rym(), editorial('bandcamp_daily'), pitchfork(8)])];
    const disabled = {
      ...defaultSettings,
      extraSources: { ...defaultSettings.extraSources, bandcamp_daily: { enabled: false, countTowardSelection: true } }
    };
    expect(evaluateReplayBaseline(albums, defaultSettings, { today })).toMatchObject({
      serverSelectedCount: 1, truePositives: 1, missedTopAlbums: []
    });
    expect(evaluateReplayBaseline(albums, disabled, { today })).toMatchObject({
      serverSelectedCount: 0,
      missedTopAlbums: [{ serverDecision: { status: 'pending', qualifyingSources: ['pitchfork'] } }]
    });
  });

  it('deduplicates and sorts missed genres and albums without modifying the inputs', () => {
    const albums = [
      album('Zeta', [rym(4, 120), aoty(90, 100)], { genres: [' Rock ', 'Jazz', 'Rock', ''] }),
      album('Beta', [rym(4.5, 200)], { genres: ['Ambient', 'Rock'] }),
      album('Alpha', [aoty(90, 200)], { genres: ['Ambient'] }),
      album('Lower score', [aoty(89, 1000)], { genres: ['Rock'] }),
      album('Selected', [rym(), pitchfork()], { genres: ['Excluded from misses'] })
    ];
    const settings = structuredClone(defaultSettings);
    const original = structuredClone({ albums, settings });
    const report = evaluateReplayBaseline(albums, settings, { today, windowDays: 7 });
    expect(report.missedByGenre).toEqual([
      { genre: 'Rock', count: 3 }, { genre: 'Ambient', count: 2 }, { genre: 'Jazz', count: 1 }
    ]);
    expect(report.missedTopAlbums.map(({ title }) => title)).toEqual(['Alpha', 'Beta', 'Zeta', 'Lower score']);
    expect(report.missedTopAlbums[2]?.referenceScores.map(({ source }) => source)).toEqual(['aoty', 'rym']);
    expect(report.missedTopAlbums[2]?.genres).toEqual(['Rock', 'Jazz']);
    expect({ albums, settings }).toEqual(original);
  });

  it('counts the three duplicate-vote diagnostics only for qualifying selected albums', () => {
    const radar = editorial('listenbrainz');
    const stereogum = editorial('stereogum');
    const quietus = editorial('the_quietus');
    const report = evaluateReplayBaseline([
      album('critic pair', [pitchfork(), metacritic(), { ...aoty(), status: 'blocked' }]),
      album('critic pair with community', [pitchfork(), metacritic(), rym()]),
      album('unselected critic pair', [pitchfork(4), metacritic()]),
      album('radar with nonqualifying score', [radar, pitchfork(7.5), rym()]),
      album('radar with unscored editorial pick', [radar, stereogum]),
      album('radar with quality score', [radar, pitchfork()]),
      album('editorial pair', [stereogum, quietus, rym()]),
      album('duplicate editorial source', [stereogum, stereogum]),
      album('editorial pair with qualifying score', [stereogum, quietus, pitchfork()])
    ], defaultSettings, { today });
    expect(report.serverSelectedCount).toBe(5);
    expect(report.missedTopAlbums.map(({ title }) => title).sort()).toEqual([
      'editorial pair', 'radar with nonqualifying score'
    ]);
    expect(report.duplicateVoteDiagnostics).toEqual({
      mcAndPitchforkWithoutCommunity: 1, radarWithoutQualityScore: 1, editorialOnlyMultiSource: 0
    });
  });
});

function hashes(directory: string) {
  return Object.fromEntries(readdirSync(directory).map(name => [
    name, createHash('sha256').update(readFileSync(join(directory, name))).digest('hex')
  ]));
}

function runCli(path: string, scratch: string, imports: string[] = []) {
  const result = spawnSync(process.execPath, [...imports, '--import', 'tsx', cli, '--db', path, '--today', today, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: scratch, TSX_DISABLE_CACHE: '1' },
    timeout: 10_000
  });
  if (result.error) throw result.error;
  return result;
}

describe('replay CLI SQLite history', () => {
  it.each([
    { checkpoints: 1, expectedCopies: 2, expectedStatus: 0 },
    { checkpoints: 3, expectedCopies: 3, expectedStatus: 1 }
  ])('handles $checkpoints interleaved WAL checkpoints with exit code $expectedStatus', ({
    checkpoints, expectedCopies, expectedStatus
  }) => {
    const directory = mkdtempSync(join(tmpdir(), 'replay-checkpoint-test-'));
    let db: DatabaseSync | undefined;
    try {
      const path = join(directory, 'history.sqlite');
      const scratch = mkdtempSync(join(directory, 'scratch-'));
      const copyLog = join(directory, 'copies.log');
      db = new DatabaseSync(path);
      db.exec(`
        CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
      `);
      db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('albums', JSON.stringify([album('Committed record')]));

      // Schedule a real SQLite checkpoint between the main-file copy and the sidecar copies.
      const checkpointAfterCopy = `
        import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        import { DatabaseSync } from 'node:sqlite';
        const original = fs.copyFileSync;
        let copies = 0;
        fs.copyFileSync = function (source, ...args) {
          original(source, ...args);
          if (source !== ${JSON.stringify(realpathSync(path))}) return;
          fs.appendFileSync(${JSON.stringify(copyLog)}, 'x');
          if (++copies > ${checkpoints}) return;
          const writer = new DatabaseSync(source);
          try {
            writer.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run('checkpoint-' + copies, 'x');
            const { busy } = writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
            if (busy) throw new Error('Test checkpoint did not complete');
          } finally {
            writer.close();
          }
        };
        syncBuiltinESMExports();
      `;
      const preload = 'data:text/javascript,' + encodeURIComponent(checkpointAfterCopy);
      const result = runCli(path, scratch, ['--import', preload]);
      expect(readFileSync(copyLog, 'utf8')).toBe('x'.repeat(expectedCopies));
      expect(readdirSync(scratch)).toEqual([]);
      expect(result.status, result.stderr).toBe(expectedStatus);
      if (expectedStatus === 0) {
        expect(JSON.parse(result.stdout)).toMatchObject({ totalAlbums: 1, groundTruthCount: 1 });
      } else {
        expect(result.stdout).toBe('');
        expect(result.stderr).toMatch(/回放失败.*3 次.*WAL 快照一致/);
      }
    } finally {
      db?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['rollback', 'wal', 'wal without sidecars', 'wal with invalid JSON'] as const)(
    'preserves original files and cleans up scratch space in %s mode',
    mode => {
      const root = mkdtempSync(join(tmpdir(), 'replay-cli-test-'));
      let db: DatabaseSync | undefined;
      try {
        const scratch = mkdtempSync(join(root, 'scratch-'));
        const history = mkdtempSync(join(root, 'history-'));
        const path = join(history, 'history #1.sqlite');
        db = new DatabaseSync(path);
        db.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        if (mode !== 'rollback') db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
        db.prepare('INSERT INTO config (key, value) VALUES (?, ?)').run(
          'albums', mode === 'wal with invalid JSON' ? '[' : JSON.stringify([album('SQLite record', [rym(), pitchfork()])])
        );
        if (mode === 'wal without sidecars') {
          db.close();
          db = undefined;
          expect(readFileSync(path).subarray(18, 20)).toEqual(Buffer.from([2, 2]));
        }

        const before = hashes(history);
        const expectedFiles = mode === 'rollback' || mode === 'wal without sidecars'
          ? ['history #1.sqlite']
          : ['history #1.sqlite', 'history #1.sqlite-shm', 'history #1.sqlite-wal'];
        expect(Object.keys(before)).toEqual(expectedFiles);
        const result = runCli(path, scratch);
        expect(hashes(history)).toEqual(before);
        expect(readdirSync(scratch)).toEqual([]);
        if (mode === 'wal with invalid JSON') {
          expect(result.status, result.stderr).toBe(1);
          expect(result.stderr).toContain('回放失败');
        } else {
          expect(result.status, result.stderr).toBe(0);
          expect(JSON.parse(result.stdout)).toMatchObject({
            totalAlbums: 1, groundTruthCount: 1, truePositives: 1
          });
        }
      } finally {
        db?.close();
        rmSync(root, { recursive: true, force: true });
      }
    }
  );
});
