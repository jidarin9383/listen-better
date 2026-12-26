import { it,expect,vi } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { Store, DB_FILENAME, LEGACY_DB_FILENAME, MAX_STORED_RUNS, MAX_STORED_RUN_PREVIEWS } from '../server/store.js';
import { defaultSettings } from '../server/policy.js';
import { existsSync,mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Album } from '../shared/types.js';

const album = (id: string, overrides: Partial<Album> = {}): Album => ({
  id, artist: 'Artist', title: id, releaseDate: '2026-12-01',
  format: 'LP', genres: [], sources: [], excluded: false, ...overrides
});

it('pairs album data with the version from the same SQLite read across connections', () => {
  const dir = mkdtempSync(join(tmpdir(), 'listen-better-snapshot-'));
  const reader = new Store(dir);
  const writer = new Store(dir);
  const prepare = reader.database.prepare.bind(reader.database);
  const query = vi.spyOn(reader.database, 'prepare');
  try {
    reader.saveAlbums([album('a', { listeningStatus: 'unheard' })]);
    writer.setUserAlbumState('a', { listeningStatus: 'saved' });
    const before = reader.getUserStateSeq();
    query.mockImplementationOnce((sql) => {
      const statement = prepare(sql);
      return new Proxy(statement, {
        get(target, property, receiver) {
          const method = Reflect.get(target, property, receiver);
          if (property !== 'get' && property !== 'all') return method;
          return (...args: unknown[]) => {
            const rows = Reflect.apply(method, target, args);
            writer.setUserAlbumState('a', { listeningStatus: 'liked' });
            writer.setUserAlbumState('a', { listeningStatus: 'saved' });
            return rows;
          };
        }
      });
    });

    const snapshot = reader.snapshotAlbums();
    expect(snapshot.userStateSeq).toBe(before);
    expect(snapshot.albums[0]?.listeningStatus).toBe('saved');
    expect(writer.getUserStateSeq()).toBe(before + 2);
    const result = reader.saveAlbumsPreservingUserState(
      [album('a', { listeningStatus: 'disliked' })], snapshot.albums
    );
    expect(result[0]?.listeningStatus).toBe('saved');
  } finally {
    query.mockRestore();
    writer.close();
    reader.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('updates only explicit feedback fields and rolls back extra writes together', () => {
  const dir = mkdtempSync(join(tmpdir(), 'listen-better-user-state-'));
  const store = new Store(dir);
  try {
    store.saveAlbums([album('a', { listeningStatus: 'liked', excluded: true })]);
    store.setValue('latest-preview', 'preview');
    expect(store.acquireLock('machine')).toBe(true);
    expect(store.setUserAlbumState('missing', { excluded: false })).toBeNull();
    expect(() => store.setUserAlbumState('a', { format: 'EP' }, () => {
      store.setValue('latest-preview', '');
      throw new Error('feedback write failed');
    })).toThrow('feedback write failed');
    expect(store.getValue('latest-preview')).toBe('preview');
    expect(store.albums()[0]?.format).toBe('LP');
    expect(store.setUserAlbumState('a', { listeningStatus: 'unheard' })).toMatchObject({
      listeningStatus: 'unheard', excluded: true, format: 'LP'
    });
    expect(store.setUserAlbumsExcluded(['missing'], false).updatedCount).toBe(0);
    expect(store.getValue('latest-preview')).toBe('preview');
    const result = store.setUserAlbumsExcluded(['a', 'a', 'missing'], false);
    expect(result.updatedCount).toBe(1);
    expect(result.albums[0]?.excluded).toBe(false);
    expect(result.albums[0]?.decision?.status).not.toBe('excluded');
    expect(store.getValue('latest-preview')).toBe('');
    expect(store.acquireLock('probe')).toBe(false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  [{ excluded: true }, 'excluded'],
  [{ format: 'Reissue' }, 'format_conflict']
] as const)('invalidates the preview on single-album feedback %j', (patch, status) => {
  const dir = mkdtempSync(join(tmpdir(), 'listen-better-feedback-preview-'));
  const store = new Store(dir);
  try {
    store.saveAlbums([album('a')]);
    store.setValue('latest-preview', 'preview');
    expect(store.acquireLock('machine')).toBe(true);
    expect(store.setUserAlbumState('a', patch)?.decision?.status).toBe(status);
    expect(store.albums()[0]?.decision?.status).toBe(status);
    expect(store.getValue('latest-preview')).toBe('');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('protects explicit reversals to the original values from machine writeback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'listen-better-feedback-reversal-'));
  const store = new Store(dir);
  try {
    const original = album('a', { listeningStatus: 'unheard' });
    store.saveAlbums([original]);
    expect(store.acquireLock('machine')).toBe(true);
    store.setUserAlbumState('a', { listeningStatus: 'liked', excluded: true, format: 'Reissue' });
    store.setUserAlbumState('a', { listeningStatus: 'unheard', excluded: false, format: 'LP' });

    store.saveAlbumsPreservingUserState(
      [album('a', { listeningStatus: 'liked', excluded: true, format: 'Reissue' })],
      [original]
    );
    expect(store.albums()[0]).toMatchObject({ listeningStatus: 'unheard', excluded: false, format: 'LP' });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('protects changed fields through chained merges while preserving untouched machine fields', () => {
  const dir = mkdtempSync(join(tmpdir(), 'listen-better-merge-state-'));
  const store = new Store(dir);
  try {
    const snapshot = [
      album('removed', { listeningStatus: 'liked', excluded: true }),
      album('intermediate'), album('kept'), album('untouched')
    ];
    store.saveAlbums(snapshot);
    store.setUserAlbumState('removed', { listeningStatus: 'unheard', excluded: false, format: 'EP' });
    store.setUserAlbumState('kept', { listeningStatus: 'saved' });
    store.saveAlbums([...store.albums(), album('new')]);
    const next = [
      album('kept', { listeningStatus: 'liked', excluded: true }),
      album('untouched', { listeningStatus: 'liked', excluded: true, format: 'Reissue' })
    ];
    const result = store.saveAlbumsPreservingUserState(next, snapshot, {
      mergedInto: { removed: 'intermediate', intermediate: 'kept' },
      now: new Date('2026-12-27T00:00:00Z')
    });
    expect(result.map((item) => item.id)).toEqual(['kept', 'untouched', 'new']);
    expect(result[0]).toMatchObject({ listeningStatus: 'saved', excluded: false, format: 'EP' });
    expect(result[0]?.decision?.status).toBeDefined();
    expect(result[0]?.decision?.status).not.toBe('excluded');
    expect(result[1]).toEqual(next[1]);
    expect(store.albums()).toEqual(result);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
it('persists changed settings after restart and prevents overlapping jobs',()=>{const dir=mkdtempSync(join(tmpdir(),'album-relay-'));try{let db=new Store(dir);db.saveSettings({...defaultSettings,lookbackDays:45});expect(db.acquireLock('one')).toBe(true);expect(db.acquireLock('two')).toBe(false);db.releaseLock('one');db.close();db=new Store(dir);expect(db.settings().lookbackDays).toBe(45);expect(db.acquireLock('two')).toBe(true);db.close()}finally{rmSync(dir,{recursive:true,force:true})}});
it('persists albums, job history, and playlist registry across restart',()=>{const dir=mkdtempSync(join(tmpdir(),'album-relay-'));try{let db=new Store(dir);db.setValue('probe','value');db.saveAlbums([{id:'id1',artist:'Artist',title:'Album',releaseDate:'2026-10-30',format:'LP',genres:[],sources:[],excluded:true}]);db.savePlaylist({month:'2026-11',id:'enc',originalId:123,name:'List',url:'https://example.com',albumIds:['id1'],trackCount:1,updatedAt:'2026-11-16'});db.saveRun({id:'run1',mode:'preview',status:'partial',stage:'match',message:'unavailable',startedAt:'2026-11-16',logs:[]});db.close();db=new Store(dir);expect(db.getValue('probe')).toBe('value');expect(db.albums()[0]?.excluded).toBe(true);expect(db.playlists()[0]?.originalId).toBe(123);expect(db.runs()[0]?.status).toBe('partial');db.close()}finally{rmSync(dir,{recursive:true,force:true})}});
it('rolls back an interrupted registry import transaction',()=>{const dir=mkdtempSync(join(tmpdir(),'relay-transaction-'));const db=new Store(dir);try{expect(()=>db.transaction(()=>{db.setValue('partial','written');throw new Error('simulated interruption');})).toThrow('simulated interruption');expect(db.getValue('partial')).toBeNull();}finally{db.close();rmSync(dir,{recursive:true,force:true});}});
it('uses listen-better.sqlite for fresh installs and keeps reading an existing album-relay.sqlite',()=>{
  const freshDir=mkdtempSync(join(tmpdir(),'listen-better-fresh-'));
  const legacyDir=mkdtempSync(join(tmpdir(),'listen-better-legacy-'));
  try{
    const fresh=new Store(freshDir);
    fresh.close();
    expect(existsSync(join(freshDir,DB_FILENAME))).toBe(true);
    expect(existsSync(join(freshDir,LEGACY_DB_FILENAME))).toBe(false);

    const seed=new DatabaseSync(join(legacyDir,LEGACY_DB_FILENAME));
    seed.exec('CREATE TABLE config (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE job_lock (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL);');
    seed.prepare('INSERT INTO config(key, value) VALUES (?, ?)').run('probe','legacy-ok');
    seed.close();

    const migrated=new Store(legacyDir);
    try{
      expect(migrated.getValue('probe')).toBe('legacy-ok');
      expect(existsSync(join(legacyDir,DB_FILENAME))).toBe(false);
    }finally{migrated.close();}
  }finally{
    rmSync(freshDir,{recursive:true,force:true});
    rmSync(legacyDir,{recursive:true,force:true});
  }
});

it('compacts stored runs to cap count/previews and shrinks oversized legacy runs on startup',()=>{
  const dir=mkdtempSync(join(tmpdir(),'listen-better-runs-compact-'));
  try{
    let db=new Store(dir);
    const bigPreview={month:'2026-11',playlistName:'List',existingPlaylist:null,albums:[],albumCount:0,trackCount:0,warnings:[],description:'x'.repeat(2000)};
    for(let i=0;i<MAX_STORED_RUNS+10;i++){
      db.saveRun({id:`r-${i}`,mode:'auto_sync',status:'succeeded',stage:'complete',message:'ok',startedAt:`2026-11-27T00:00:${String(i%60).padStart(2,'0')}Z`,logs:[],preview:bigPreview});
    }
    const afterSave=db.runs();
    expect(afterSave).toHaveLength(MAX_STORED_RUNS);
    expect(afterSave.filter((r)=>Boolean(r.preview))).toHaveLength(MAX_STORED_RUN_PREVIEWS);
    expect(afterSave[0]?.preview).toBeDefined();
    expect(afterSave[1]?.preview).toBeDefined();
    expect(afterSave[2]?.preview).toBeUndefined();
    db.close();

    // Seed an oversized >200 KB runs payload directly in SQLite and verify Store compacts on open
    const seed=new DatabaseSync(join(dir,DB_FILENAME));
    const bloated=Array.from({length:80},(_,i)=>({
      id:`legacy-${i}`,mode:'auto_sync',status:'succeeded',stage:'complete',message:'ok',startedAt:'2026-11-27T00:00:00Z',logs:[],
      preview:{month:'2026-11',playlistName:'List',existingPlaylist:null,albums:[],albumCount:0,trackCount:0,warnings:[],description:'z'.repeat(4000)}
    }));
    seed.prepare("INSERT INTO config(key,value) VALUES('runs',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(bloated));
    seed.close();

    db=new Store(dir);
    const compacted=db.runs();
    expect(compacted).toHaveLength(MAX_STORED_RUNS);
    expect(compacted.filter((r)=>Boolean(r.preview))).toHaveLength(MAX_STORED_RUN_PREVIEWS);
    expect((db.getValue('runs')??'').length).toBeLessThan(50_000);
    db.close();
  }finally{
    rmSync(dir,{recursive:true,force:true});
  }
});

it('reads legacy playlists and saves out-of-order months newest first', () => {
  const dir = mkdtempSync(join(tmpdir(), 'listen-better-playlist-order-'));
  const store = new Store(dir);
  const fixtures = ['2026-10', '2026-12', '2026-11'].map((month) => ({
    month, id: month, originalId: 1, name: month, url: '', albumIds: [],
    trackCount: 0, updatedAt: '2026-12-31T00:00:00Z'
  }));
  try {
    store.setValue('playlists', JSON.stringify(fixtures));
    const newestFirst = ['2026-12', '2026-11', '2026-10'];
    expect(store.playlists().map(({ month }) => month)).toEqual(newestFirst);

    store.setValue('playlists', '[]');
    for (const playlist of fixtures) store.savePlaylist(playlist);
    store.savePlaylist({ ...fixtures[2]!, name: 'Updated November' });

    expect(store.playlists().map(({ month }) => month)).toEqual(newestFirst);
    expect(store.playlists()[1]?.name).toBe('Updated November');
    expect(JSON.parse(store.getValue('playlists')!).map(({ month }: { month: string }) => month)).toEqual(newestFirst);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
