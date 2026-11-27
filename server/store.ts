import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Settings, Album, Playlist, Run, SourceStatus, CaptureReceipt } from '../shared/types.js';
import { defaultSettings } from './policy.js';
import { runMigrations } from './db/migrations.js';

export const DB_FILENAME = 'listen-better.sqlite';
export const LEGACY_DB_FILENAME = 'album-relay.sqlite';
export const MAX_STORED_RUNS = 60;
export const MAX_STORED_RUN_PREVIEWS = 2;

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
 constructor(dir:string){mkdirSync(dir,{recursive:true,mode:0o700});this.db=new DatabaseSync(resolveDbPath(dir));this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS job_lock (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL);');runMigrations(this.db,dir,this.albums());const runsLen=(this.db.prepare("SELECT length(value) AS len FROM config WHERE key = 'runs'").get() as {len?:number}|undefined)?.len??0;if(runsLen>200_000){this.setValue('runs',JSON.stringify(compactRuns(this.runs())));this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');}}
 get database():DatabaseSync{return this.db;}
 settings():Settings {const r=this.db.prepare('SELECT value FROM config WHERE key=?').get('settings') as {value:string}|undefined;return r?JSON.parse(r.value) as Settings:structuredClone(defaultSettings)}
 saveSettings(settings:Settings):void{this.db.prepare('INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('settings',JSON.stringify(settings))}
 acquireLock(owner:string):boolean{const r=this.db.prepare('INSERT OR IGNORE INTO job_lock(id,owner) VALUES(1,?)').run(owner);return Number(r.changes)===1}
 releaseLock(owner:string):void{this.db.prepare('DELETE FROM job_lock WHERE id=1 AND owner=?').run(owner)}
 getValue(key:string):string|null{const row=this.db.prepare('SELECT value FROM config WHERE key=?').get(key) as {value:string}|undefined;return row?.value??null}
 setValue(key:string,value:string):void{this.db.prepare('INSERT INTO config(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,value)}
 deleteValue(key:string):void{this.db.prepare('DELETE FROM config WHERE key=?').run(key)}
 private list<T>(key:string):T[]{const value=this.getValue(key);return value?JSON.parse(value) as T[]:[]}
 albums():Album[]{return this.list<Album>('albums')}
 captures():CaptureReceipt[]{this.captureTable();return (this.db.prepare('SELECT payload FROM captures ORDER BY rowid DESC LIMIT 100').all() as {payload:string}[]).map(r=>JSON.parse(r.payload) as CaptureReceipt)}
 covers():Record<string,string>{const raw=this.getValue('covers');if(!raw)return {};try{return JSON.parse(raw) as Record<string,string>;}catch{return {};}}
 saveCover(albumId:string,url:string):void{const all=this.covers();all[albumId]=url;this.setValue('covers',JSON.stringify(all));}
 getCapture(id:string):CaptureReceipt|null{this.captureTable();const row=this.db.prepare('SELECT payload FROM captures WHERE id=?').get(id) as {payload:string}|undefined;return row?JSON.parse(row.payload) as CaptureReceipt:null}
 saveCapture(receipt:CaptureReceipt):void{this.captureTable();this.db.prepare('INSERT INTO captures(id,payload) VALUES(?,?)').run(receipt.id,JSON.stringify(receipt))}
 updateCapture(receipt:CaptureReceipt):void{this.captureTable();this.db.prepare('UPDATE captures SET payload=? WHERE id=?').run(JSON.stringify(receipt),receipt.id)}
 private captureTable():void{this.db.exec('CREATE TABLE IF NOT EXISTS captures (id TEXT PRIMARY KEY, payload TEXT NOT NULL)')}
 saveAlbums(albums:Album[]):void{this.setValue('albums',JSON.stringify(albums))}
 playlists():Playlist[]{return this.list<Playlist>('playlists')}
 savePlaylist(playlist:Playlist):void{const current=this.playlists().filter(p=>p.month!==playlist.month);current.push(playlist);this.setValue('playlists',JSON.stringify(current))}
 runs():Run[]{return this.list<Run>('runs')}
 saveRun(run:Run):void{const current=this.runs().filter(r=>r.id!==run.id);current.unshift(run);this.setValue('runs',JSON.stringify(compactRuns(current)))}
 sourceStatuses():SourceStatus[]{return this.list<SourceStatus>('sources')}
 saveSourceStatuses(statuses:SourceStatus[]):void{this.setValue('sources',JSON.stringify(statuses))}
 transaction<T>(operation:()=>T):T{this.db.exec('BEGIN IMMEDIATE');try{const result=operation();this.db.exec('COMMIT');return result;}catch(e){this.db.exec('ROLLBACK');throw e;}}
 recoverHttpLock():void{this.db.prepare("DELETE FROM job_lock WHERE owner LIKE 'http-action:%'").run()}
 clearLock():void{this.db.exec('DELETE FROM job_lock')}
 close():void{this.db.close()}
}
