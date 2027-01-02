import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Settings, Album, Playlist, Run, SourceStatus, CaptureReceipt } from '../shared/types.js';
import { decide, defaultSettings, todayInTimezone } from './policy.js';
import { runMigrations } from './db/migrations.js';

export const DB_FILENAME = 'listen-better.sqlite';
export const LEGACY_DB_FILENAME = 'album-relay.sqlite';
export const MAX_STORED_RUNS = 60;
export const MAX_STORED_RUN_PREVIEWS = 2;

type UserAlbumState = Partial<Pick<Album, 'listeningStatus' | 'excluded' | 'format'>>;
type UserStateField = keyof UserAlbumState;
type UserStateVersions = { seq: number; fields: Record<string, Partial<Record<UserStateField, number>>> };
type AlbumWriteOptions = {
  mergedInto?: Map<string, string> | Record<string, string>;
  now?: Date;
  startUserStateSeq?: number;
};
const USER_STATE_VERSIONS_KEY = 'album-user-state-versions';
const USER_STATE_FIELDS = ['listeningStatus', 'excluded', 'format'] as const;

export function compactRuns(runs: Run[]): Run[] {
  let previewsKept = 0;
  return runs.slice(0, MAX_STORED_RUNS).map((run) => {
    if (!run.preview) return run;
    if (previewsKept < MAX_STORED_RUN_PREVIEWS) {
      previewsKept++;
      return run;
    }
    const { preview: _preview, ...rest } = run;
    return rest;
  });
}

export function resolveDbPath(dir: string): string {
 const current = join(dir, DB_FILENAME);
 if (existsSync(current)) return current;
 const legacy = join(dir, LEGACY_DB_FILENAME);
 if (existsSync(legacy)) return legacy;
 return current;
}

export class Store {
 private db:DatabaseSync;
 private readonly albumSnapshotSeqs = new WeakMap<Album[], number>();
 private jobLockStart?: { owner: string; userStateSeq: number };
 constructor(dir:string){mkdirSync(dir,{recursive:true,mode:0o700});this.db=new DatabaseSync(resolveDbPath(dir));this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS job_lock (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL);');runMigrations(this.db,dir,this.albums());const runsLen=(this.db.prepare("SELECT length(value) AS len FROM config WHERE key = 'runs'").get() as {len?:number}|undefined)?.len??0;if(runsLen>200_000){this.setValue('runs',JSON.stringify(compactRuns(this.runs())));this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');}}
 get database():DatabaseSync{return this.db;}
 settings():Settings {const r=this.db.prepare('SELECT value FROM config WHERE key=?').get('settings') as {value:string}|undefined;return r?JSON.parse(r.value) as Settings:structuredClone(defaultSettings)}
 saveSettings(settings:Settings):void{this.db.prepare('INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('settings',JSON.stringify(settings))}
 acquireLock(owner: string): boolean {
   const userStateSeq = this.getUserStateSeq();
   const result = this.db.prepare('INSERT OR IGNORE INTO job_lock(id,owner) VALUES(1,?)').run(owner);
   if (Number(result.changes) !== 1) return false;
   this.jobLockStart = { owner, userStateSeq };
   return true;
 }
 releaseLock(owner: string): void {
   this.db.prepare('DELETE FROM job_lock WHERE id=1 AND owner=?').run(owner);
   if (this.jobLockStart?.owner === owner) this.jobLockStart = undefined;
 }
 getValue(key:string):string|null{const row=this.db.prepare('SELECT value FROM config WHERE key=?').get(key) as {value:string}|undefined;return row?.value??null}
 setValue(key:string,value:string):void{this.db.prepare('INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value)}
 deleteValue(key:string):void{this.db.prepare('DELETE FROM config WHERE key=?').run(key)}
 private list<T>(key:string):T[]{const value=this.getValue(key);return value?JSON.parse(value) as T[]:[]}
 private userStateVersions(): UserStateVersions {
   const raw = this.getValue(USER_STATE_VERSIONS_KEY);
   return raw ? JSON.parse(raw) as UserStateVersions : { seq: 0, fields: {} };
 }
 getUserStateSeq(): number { return this.userStateVersions().seq; }
 snapshotAlbums(): { albums: Album[]; userStateSeq: number } {
   const rows = this.db.prepare(
     "SELECT key, value FROM config WHERE key IN ('albums', ?)"
   ).all(USER_STATE_VERSIONS_KEY) as { key: string; value: string }[];
   const albumValue = rows.find(({ key }) => key === 'albums')?.value;
   const versionValue = rows.find(({ key }) => key === USER_STATE_VERSIONS_KEY)?.value;
   const albums = albumValue ? JSON.parse(albumValue) as Album[] : [];
   const userStateSeq = versionValue ? (JSON.parse(versionValue) as UserStateVersions).seq : 0;
   this.albumSnapshotSeqs.set(albums, userStateSeq);
   return { albums, userStateSeq };
 }
 albums(): Album[] { return this.snapshotAlbums().albums; }
 private markUserStateWrite(versions: UserStateVersions, albumId: string, fields: UserStateField[]): void {
   const fieldVersions = Object.hasOwn(versions.fields, albumId) ? versions.fields[albumId] : undefined;
   const updated = { ...fieldVersions };
   for (const field of fields) updated[field] = ++versions.seq;
   Object.defineProperty(versions.fields, albumId, {
     value: updated, enumerable: true, writable: true, configurable: true
   });
 }
 captures():CaptureReceipt[]{this.captureTable();return (this.db.prepare('SELECT payload FROM captures ORDER BY rowid DESC LIMIT 100').all() as {payload:string}[]).map(r=>JSON.parse(r.payload) as CaptureReceipt)}
 covers():Record<string,string>{const raw=this.getValue('covers');if(!raw)return {};try{return JSON.parse(raw) as Record<string,string>;}catch{return {};}}
 saveCover(albumId:string,url:string):void{const all=this.covers();all[albumId]=url;this.setValue('covers',JSON.stringify(all));}
 getCapture(id:string):CaptureReceipt|null{this.captureTable();const row=this.db.prepare('SELECT payload FROM captures WHERE id=?').get(id) as {payload:string}|undefined;return row?JSON.parse(row.payload) as CaptureReceipt:null}
 saveCapture(receipt:CaptureReceipt):void{this.captureTable();this.db.prepare('INSERT INTO captures(id,payload) VALUES(?,?)').run(receipt.id,JSON.stringify(receipt))}
 updateCapture(receipt:CaptureReceipt):void{this.captureTable();this.db.prepare('UPDATE captures SET payload=? WHERE id=?').run(JSON.stringify(receipt),receipt.id)}
 private captureTable():void{this.db.exec('CREATE TABLE IF NOT EXISTS captures (id TEXT PRIMARY KEY, payload TEXT NOT NULL)')}
 saveAlbums(albums:Album[]):void{this.setValue('albums',JSON.stringify(albums))}

 setUserAlbumState(albumId: string, patch: UserAlbumState, mutateExtra?: (album: Album) => void): Album | null {
   return this.transaction(() => {
     const albums = this.albums();
     const album = albums.find((item) => item.id === albumId);
     if (!album) return null;
     const { excluded, format } = album;
     if (patch.listeningStatus !== undefined) album.listeningStatus = patch.listeningStatus;
     if (patch.excluded !== undefined) album.excluded = patch.excluded;
     if (patch.format !== undefined) album.format = patch.format;
     if (Boolean(excluded) !== Boolean(album.excluded) || format !== album.format) {
       const settings = this.settings();
       album.decision = decide(album, settings, todayInTimezone(settings.schedule.timezone));
     }
     this.saveAlbums(albums);
     const fields = USER_STATE_FIELDS.filter((field) => patch[field] !== undefined);
     if (fields.length) {
       const versions = this.userStateVersions();
       this.markUserStateWrite(versions, album.id, fields);
       this.setValue(USER_STATE_VERSIONS_KEY, JSON.stringify(versions));
     }
     if (patch.excluded !== undefined || patch.format !== undefined ||
       patch.listeningStatus === 'disliked' || patch.listeningStatus === 'skipped') {
       this.setValue('latest-preview', '');
     }
     mutateExtra?.(album);
     return album;
   });
 }

 /** Sets one listening status on several albums at once; returns the albums that changed. */
 setUserAlbumsStatus(
   statuses: ReadonlyMap<string, NonNullable<Album['listeningStatus']>>,
   canChange: (album: Album) => boolean,
   mutateExtra?: (album: Album) => void
 ): { album: Album; previous: NonNullable<Album['listeningStatus']> }[] {
   return this.transaction(() => {
     const albums = this.albums();
     const versions = this.userStateVersions();
     const changed: { album: Album; previous: NonNullable<Album['listeningStatus']> }[] = [];
     for (const album of albums) {
       const next = statuses.get(album.id);
       const previous = album.listeningStatus ?? 'unheard';
       if (next === undefined || next === previous || !canChange(album)) continue;
       album.listeningStatus = next;
       this.markUserStateWrite(versions, album.id, ['listeningStatus']);
       changed.push({ album, previous });
     }
     if (changed.length) {
       this.saveAlbums(albums);
       this.setValue(USER_STATE_VERSIONS_KEY, JSON.stringify(versions));
       this.setValue('latest-preview', '');
     }
     for (const { album } of changed) mutateExtra?.(album);
     return changed;
   });
 }

 setUserAlbumsExcluded(albumIds: string[], excluded: boolean): { updatedCount: number; albums: Album[] } {
   return this.transaction(() => {
     const albums = this.albums();
     const ids = new Set(albumIds);
     const settings = this.settings();
     const today = todayInTimezone(settings.schedule.timezone);
     const versions = this.userStateVersions();
     let updatedCount = 0;
     for (const album of albums) {
       if (!ids.has(album.id)) continue;
       album.excluded = excluded;
       album.decision = decide(album, settings, today);
       this.markUserStateWrite(versions, album.id, ['excluded']);
       updatedCount++;
     }
     if (updatedCount > 0) {
       this.saveAlbums(albums);
       this.setValue(USER_STATE_VERSIONS_KEY, JSON.stringify(versions));
       this.setValue('latest-preview', '');
     }
     return { updatedCount, albums };
   });
 }

 saveAlbumsPreservingUserState(nextAlbums: Album[], startSnapshot: Album[], options?: AlbumWriteOptions): Album[] {
   const save = () => {
     // Legacy callers may pass a detached array while holding the job lock.
     const startSeq = options?.startUserStateSeq ?? this.albumSnapshotSeqs.get(startSnapshot) ??
       this.jobLockStart?.userStateSeq ?? Infinity;
     const versions = this.userStateVersions();
     const latestAlbums = this.albums();
     const startMap = new Map(startSnapshot.map((album) => [album.id, album]));
     const nextIds = new Set(nextAlbums.map((album) => album.id));
     const mergedInto = options?.mergedInto instanceof Map
       ? options.mergedInto
       : new Map(Object.entries(options?.mergedInto ?? {}));
     const changes = new Map<string, UserAlbumState>();
     for (const album of latestAlbums) {
       const start = startMap.get(album.id);
       const fields = Object.hasOwn(versions.fields, album.id) ? versions.fields[album.id] : undefined;
       const patch: UserAlbumState = {};
       const listeningStatus = album.listeningStatus ?? 'unheard';
       if ((fields?.listeningStatus ?? 0) > startSeq || listeningStatus !== (start?.listeningStatus ?? 'unheard')) {
         patch.listeningStatus = listeningStatus;
       }
       if ((fields?.excluded ?? 0) > startSeq || Boolean(album.excluded) !== Boolean(start?.excluded)) {
         patch.excluded = Boolean(album.excluded);
       }
       if ((fields?.format ?? 0) > startSeq || (start && album.format !== start.format)) patch.format = album.format;
       if (Object.keys(patch).length) changes.set(album.id, patch);
     }

     const migrated = new Map<string, UserAlbumState>();
     for (const [removedId, keptId] of mergedInto) {
       const patch = changes.get(removedId);
       if (!patch || nextIds.has(removedId)) continue;
       const visited = new Set([removedId]);
       let targetId: string | undefined = keptId;
       while (targetId !== undefined && !nextIds.has(targetId) && !visited.has(targetId)) {
         visited.add(targetId);
         targetId = mergedInto.get(targetId);
       }
       if (targetId !== undefined && nextIds.has(targetId)) {
         migrated.set(targetId, { ...patch, ...migrated.get(targetId) });
       }
     }

     const settings = this.settings();
     const now = options?.now ?? new Date();
     const today = todayInTimezone(settings.schedule.timezone, now);
     const protectedAlbums = nextAlbums.map((album) => {
       const patch = { ...migrated.get(album.id), ...changes.get(album.id) };
       const updated = { ...album, ...patch };
       if (Boolean(updated.excluded) !== Boolean(album.excluded) || updated.format !== album.format) {
         updated.decision = decide(updated, settings, today, now.getTime());
       }
       return updated;
     });
     protectedAlbums.push(...latestAlbums.filter((album) =>
       !startMap.has(album.id) && !nextIds.has(album.id) && !mergedInto.has(album.id)
     ));
     this.saveAlbums(protectedAlbums);
     this.albumSnapshotSeqs.set(protectedAlbums, versions.seq);
     return protectedAlbums;
   };
   // Capture and corroboration already wrap the album and related writes in one transaction.
   return this.db.isTransaction ? save() : this.transaction(save);
 }

 playlists():Playlist[]{return this.list<Playlist>('playlists').sort((a,b)=>b.month.localeCompare(a.month))}
 savePlaylist(playlist:Playlist):void{const current=this.playlists().filter(p=>p.month!==playlist.month);current.push(playlist);current.sort((a,b)=>b.month.localeCompare(a.month));this.setValue('playlists',JSON.stringify(current))}
 runs():Run[]{return this.list<Run>('runs')}
 saveRun(run:Run):void{const current=this.runs().filter(r=>r.id!==run.id);current.unshift(run);this.setValue('runs',JSON.stringify(compactRuns(current)))}
 sourceStatuses():SourceStatus[]{return this.list<SourceStatus>('sources')}
 saveSourceStatuses(statuses:SourceStatus[]):void{this.setValue('sources',JSON.stringify(statuses))}
 transaction<T>(operation:()=>T):T{this.db.exec('BEGIN IMMEDIATE');try{const result=operation();this.db.exec('COMMIT');return result;}catch(e){this.db.exec('ROLLBACK');throw e;}}
 recoverHttpLock(): void {
   // Both HTTP actions and scheduled patrols can be interrupted without a Run record.
   this.db.prepare("DELETE FROM job_lock WHERE owner LIKE 'http-action:%' OR owner LIKE 'patrol:scheduled:%'").run();
   if (this.jobLockStart && /^(http-action:|patrol:scheduled:)/.test(this.jobLockStart.owner)) this.jobLockStart = undefined;
 }
 clearLock():void{this.db.exec('DELETE FROM job_lock');this.jobLockStart=undefined}
 close():void{this.db.close()}
}
