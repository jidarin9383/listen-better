import { describe,it,expect,vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner, type RunnerStore } from '../server/runner.js';
import { defaultSettings } from '../server/policy.js';
import { Store } from '../server/store.js';
import type { Album,Playlist,Run,SourceStatus,Settings,SyncPreview } from '../shared/types.js';
function setup(settings = defaultSettings){let albums:Album[]=[],playlists:Playlist[]=[],runs:Run[]=[],lock='';const values=new Map<string,string>();const store:RunnerStore={settings:()=>structuredClone(settings),albums:()=>structuredClone(albums),saveAlbums:a=>{albums=structuredClone(a);},playlists:()=>structuredClone(playlists),savePlaylist:p=>{playlists=playlists.filter(x=>x.id!==p.id).concat(structuredClone(p));},runs:()=>structuredClone(runs),saveRun:r=>{runs=runs.filter(x=>x.id!==r.id).concat(structuredClone(r));},acquireLock:o=>{if(lock)return false;lock=o;return true;},releaseLock:o=>{if(lock===o)lock='';},sourceStatuses:()=>[],saveSourceStatuses:(_s:SourceStatus[])=>{},getValue:k=>values.get(k),setValue:(k,v)=>{values.set(k,v);}};const sources={refresh:vi.fn(async(_s:Settings,_a:Album[],_p:(s:string)=>void):Promise<{albums:Album[];statuses:SourceStatus[]}>=>({albums:store.albums(),statuses:[]}))};const netease={match:vi.fn(async(a:Album)=>a.match??null),sync:vi.fn(async(_preview:SyncPreview,_checkpoint:(p:Playlist)=>void|Promise<void>,_progress:(s:string)=>void):Promise<Playlist|null>=>null)};return {store,sources,netease,runner:new Runner(store,sources,netease)};}
describe('Runner lifecycle',()=>{
 it('returns immediately, prevents concurrent jobs and releases the lock',async()=>{const x=setup();let finish!:()=>void;x.sources.refresh.mockImplementationOnce(async()=>{await new Promise<void>(r=>{finish=r;});return {albums:[],statuses:[]};});const run=x.runner.start('refresh');expect(run.status).toBe('queued');expect(()=>x.runner.start('preview')).toThrow(/运行/);await Promise.resolve();finish();await x.runner.wait();expect(x.store.runs()[0]?.status).toBe('succeeded');x.runner.start('refresh');await x.runner.wait();});
 it('records failure and permits a later run',async()=>{const x=setup();x.sources.refresh.mockRejectedValueOnce(new Error('offline'));x.runner.start('refresh');await x.runner.wait();expect(x.store.runs()[0]?.status).toBe('failed');x.runner.start('preview');await x.runner.wait();expect(x.store.runs().at(-1)?.status).toBe('succeeded');expect(x.netease.sync).not.toHaveBeenCalled();});
 it('requires a real current preview before writing',async()=>{const x=setup();x.runner.start('sync');await x.runner.wait();expect(x.store.runs()[0]?.status).toBe('failed');expect(x.netease.sync).not.toHaveBeenCalled();});
 it('holds blocked refresh for verification and does not claim success',async()=>{const x=setup();x.sources.refresh.mockResolvedValueOnce({albums:[],statuses:[{source:'rym',status:'blocked',message:'CAPTCHA'}]});x.runner.start('preview');await x.runner.wait();expect(x.store.runs()[0]?.status).toBe('waiting_verification');});
 it('recovers interrupted jobs without replaying writes',()=>{const x=setup();x.store.saveRun({id:'old',mode:'sync',status:'running',stage:'write',message:'',startedAt:'2026-01-01T00:00:00Z',logs:[]});x.store.acquireLock('old');x.runner.recoverInterrupted();expect(x.store.runs()[0]?.status).toBe('failed');expect(x.store.acquireLock('new')).toBe(true);expect(x.netease.sync).not.toHaveBeenCalled();});
});

function selected():Album {const date=new Date(Date.now()-20*86400000).toISOString().slice(0,10);return {id:'a',artist:'Artist',title:'Album',releaseDate:date,format:'LP',genres:[],excluded:false,sources:[{source:'aoty',score:85,scale:100,votes:1000,url:'https://www.albumoftheyear.org/album/1.php',observedAt:new Date().toISOString(),status:'ok'},{source:'rym',score:3.8,scale:5,votes:1000,url:'https://rateyourmusic.com/release/album/a/b/',observedAt:new Date().toISOString(),status:'ok'}],match:{id:'album',originalId:1,name:'Album',artist:'Artist',releaseDate:date,tracks:[{id:'track',originalId:2,name:'Song'}]}};}
it('generates a genuine preview then rechecks matching before sync and marks admissions',async()=>{const x=setup();x.store.saveAlbums([selected()]);x.runner.start('preview');await x.runner.wait();expect(x.store.runs().at(-1)?.preview?.trackCount).toBe(1);x.netease.sync.mockImplementationOnce(async(p,checkpoint)=>{const playlist:Playlist={month:p.month,id:'playlist',originalId:3,name:p.playlistName,url:'https://music.163.com/#/playlist?id=3',albumIds:['a'],trackCount:1,updatedAt:new Date().toISOString()};await checkpoint(playlist);return playlist;});x.runner.start('sync');await x.runner.wait();expect(x.netease.match).toHaveBeenCalledTimes(2);expect(x.netease.sync).toHaveBeenCalledTimes(1);expect(x.store.runs().at(-1)?.status).toBe('succeeded');expect(x.store.albums()[0]?.admittedMonth).toMatch(/^\d{4}-\d{2}$/);});
it('refuses changed exclusions after preview and makes no writes',async()=>{const x=setup();x.store.saveAlbums([selected()]);x.runner.start('preview');await x.runner.wait();const albums=x.store.albums();albums[0]!.excluded=true;x.store.saveAlbums(albums);x.runner.start('sync');await x.runner.wait();expect(x.store.runs().at(-1)?.status).toBe('failed');expect(x.netease.sync).not.toHaveBeenCalled();});
it('persists a checkpoint and marks a subsequent write failure partial',async()=>{const x=setup();x.store.saveAlbums([selected()]);x.runner.start('preview');await x.runner.wait();x.netease.sync.mockImplementationOnce(async(p,checkpoint)=>{await checkpoint({month:p.month,id:'playlist',originalId:3,name:p.playlistName,url:'',albumIds:[],trackCount:0,updatedAt:new Date().toISOString()});throw new Error('readback failed');});x.runner.start('sync');await x.runner.wait();expect(x.store.runs().at(-1)?.status).toBe('partial');expect(x.store.playlists()[0]?.id).toBe('playlist');expect(x.store.albums()[0]?.admittedMonth).toBeUndefined();});
it('marks uncertain remote writes partial even when no new checkpoint was returned',async()=>{const x=setup();x.store.saveAlbums([selected()]);x.runner.start('preview');await x.runner.wait();x.netease.sync.mockRejectedValueOnce(new Error('response lost after write'));x.runner.start('sync');await x.runner.wait();expect(x.store.runs().at(-1)?.status).toBe('partial');});
it('rejects a preview when its qualifying source observations have aged out', async () => {
 vi.useFakeTimers({ toFake: ['Date'] });
 vi.setSystemTime(new Date('2026-12-15T23:50:00Z'));
 try {
  const x = setup({ ...defaultSettings, lookbackDays: 30, schedule: { ...defaultSettings.schedule, timezone: 'UTC' } });
  const a = selected();
  a.sources.forEach(s => s.observedAt = '2026-11-16T00:05:00Z');
  x.store.saveAlbums([a]);
  x.runner.start('preview');
  await x.runner.wait();
  expect(x.store.runs().at(-1)?.preview?.trackCount).toBe(1);
  vi.setSystemTime(new Date('2026-12-16T00:10:00Z'));
  x.runner.start('sync');
  await x.runner.wait();
  expect(x.store.runs().at(-1)?.status).toBe('failed');
  expect(x.netease.sync).not.toHaveBeenCalled();
 } finally {
  vi.useRealTimers();
 }
});
it('previews and syncs saved browser-capture albums without refreshing sources and skips unmatched catalog misses',async()=>{
 const x=setup();
 const date=new Date(Date.now()-20*86400000).toISOString().slice(0,10);
 const capturedAt=new Date(Date.now()-2*86400000).toISOString();
 const a1:Album={...selected(),id:'a1',artist:'Artist 1',title:'Album 1',releaseDate:date,match:undefined};
 a1.sources.forEach(s=>{s.observedAt=capturedAt;s.collectionMethod='browser-capture';});
 const a2:Album={...selected(),id:'a2',artist:'Artist 2',title:'Album 2',releaseDate:date,match:undefined};
 a2.sources.forEach(s=>{s.observedAt=capturedAt;s.collectionMethod='browser-capture';});
 x.store.saveAlbums([a1,a2]);
 x.netease.match.mockImplementation(async(a)=>a.id==='a1'?{id:'m1',originalId:11,name:a.title,artist:a.artist,releaseDate:date,tracks:[{id:'t1',originalId:21,name:'Song 1'}]}:null);
 const previewRun=x.runner.start('library_preview');
 await x.runner.wait();
 expect(x.sources.refresh).not.toHaveBeenCalled();
 const completedPreview=x.store.runs().find(r=>r.id===previewRun.id);
 expect(completedPreview?.status).toBe('succeeded');
 expect(completedPreview?.preview?.albums.map(a=>a.id)).toEqual(['a1']);
 expect(completedPreview?.preview?.warnings).toContain('Artist 2 — Album 2：没有唯一完整匹配，暂不写入');
 x.netease.sync.mockImplementationOnce(async(p,checkpoint)=>{
  const playlist:Playlist={month:p.month,id:'pl-1',originalId:33,name:p.playlistName,url:'https://music.163.com/#/playlist?id=33',albumIds:p.albums.map(a=>a.id),trackCount:p.trackCount,updatedAt:new Date().toISOString()};
  await checkpoint(playlist);
  return playlist;
 });
 const syncRun=x.runner.start('sync');
 await x.runner.wait();
 expect(x.store.runs().find(r=>r.id===syncRun.id)?.status).toBe('succeeded');
 expect(x.netease.sync).toHaveBeenCalledTimes(1);
 expect(x.store.albums().find(a=>a.id==='a1')?.admittedMonth).toMatch(/^\d{4}-\d{2}$/);
 expect(x.store.albums().find(a=>a.id==='a2')?.admittedMonth).toBeUndefined();
});
it('ignores browser-capture evidence older than 90 days and marks transport match failures partial',async()=>{
 const x=setup();
 const date=new Date(Date.now()-20*86400000).toISOString().slice(0,10);
 const stale=selected();stale.id='stale';stale.releaseDate=date;stale.match=undefined;
 stale.sources.forEach(s=>{s.observedAt=new Date(Date.now()-91*86400000).toISOString();s.collectionMethod='browser-capture';});
 const fresh=selected();fresh.id='fresh';fresh.releaseDate=date;fresh.match=undefined;
 fresh.sources.forEach(s=>{s.observedAt=new Date(Date.now()-60*86400000).toISOString();s.collectionMethod='browser-capture';});
 x.store.saveAlbums([stale,fresh]);
 x.netease.match.mockRejectedValueOnce(new Error('CLI network error'));
 const run=x.runner.start('library_preview');
 await x.runner.wait();
 expect(x.sources.refresh).not.toHaveBeenCalled();
 const savedStale=x.store.albums().find(a=>a.id==='stale');
 expect(savedStale?.decision?.status).toBe('pending');
 expect(savedStale?.sources).toEqual(stale.sources);
 expect(x.store.albums().find(a=>a.id==='fresh')?.decision?.status).toBe('selected');
 expect(x.store.runs().find(r=>r.id===run.id)?.status).toBe('partial');
 const syncRun=x.runner.start('sync');
 await x.runner.wait();
 expect(x.store.runs().find(r=>r.id===syncRun.id)?.status).toBe('failed');
 expect(x.netease.sync).not.toHaveBeenCalled();
});
it('auto_sync evaluates, matches and writes the playlist in one run without prior preview',async()=>{
 const x=setup();
 const a=selected();a.match=undefined;
 const dismissed={...selected(),id:'d',artist:'Dismissed',title:'Skipped LP',listeningStatus:'skipped' as const};
 x.store.saveAlbums([a,dismissed]);
 x.netease.match.mockImplementation(async(alb)=>({id:`m-${alb.id}`,originalId:99,name:alb.title,artist:alb.artist,releaseDate:alb.releaseDate,tracks:[{id:'t1',originalId:201,name:'Song'}]}));
 x.netease.sync.mockImplementationOnce(async(p,checkpoint)=>{
  const playlist:Playlist={month:p.month,id:'pl-auto',originalId:888,name:p.playlistName,url:'https://music.163.com/#/playlist?id=888',albumIds:p.albums.map(al=>al.id),trackCount:p.trackCount,updatedAt:new Date().toISOString()};
  await checkpoint(playlist);
  return playlist;
 });
 const run=x.runner.start('auto_sync');
 await x.runner.wait();
 expect(x.netease.match).toHaveBeenCalledTimes(1);
 expect(x.netease.sync).toHaveBeenCalledTimes(1);
 expect(x.store.runs().find(r=>r.id===run.id)?.status).toBe('succeeded');
 expect(x.store.albums().find(al=>al.id==='a')?.admittedMonth).toMatch(/^\d{4}-\d{2}$/);
 expect(x.store.playlists()[0]?.albumIds).toEqual(['a']);
});

it.each([
  ['unheard', 'liked'],
  ['liked', 'unheard']
] as const)('preserves %s → %s while auto_sync holds the job lock', async (initial, updated) => {
  const dir = mkdtempSync(join(tmpdir(), 'listen-better-runner-feedback-'));
  const store = new Store(dir);
  const { sources, netease } = setup();
  const runner = new Runner(store, sources, netease);
  let markSyncStarted!: () => void;
  let resumeSync!: () => void;
  const syncStarted = new Promise<void>((resolve) => { markSyncStarted = resolve; });
  const syncPaused = new Promise<void>((resolve) => { resumeSync = resolve; });
  try {
    const album = { ...selected(), listeningStatus: initial };
    const hidden = { ...selected(), id: 'hidden', excluded: true };
    store.saveAlbums([album, hidden]);
    netease.sync.mockImplementationOnce(async (preview, checkpoint) => {
      markSyncStarted();
      await syncPaused;
      const playlist: Playlist = {
        month: preview.month, id: 'pl', originalId: 888, name: preview.playlistName,
        url: '', albumIds: preview.albums.map((item) => item.id),
        trackCount: preview.trackCount, updatedAt: new Date().toISOString()
      };
      await checkpoint(playlist);
      return playlist;
    });

    const run = runner.start('auto_sync');
    await Promise.race([syncStarted, runner.wait()]);
    expect(netease.sync).toHaveBeenCalledOnce();
    expect(store.acquireLock('probe')).toBe(false);
    expect(store.setUserAlbumState(album.id, { listeningStatus: updated })?.listeningStatus).toBe(updated);
    expect(store.setUserAlbumState(hidden.id, { excluded: false })?.excluded).toBe(false);
    expect(store.albums().find((item) => item.id === album.id)?.listeningStatus).toBe(updated);
    const newAlbum = { ...selected(), id: 'added-while-syncing', format: 'EP' as const };
    store.saveAlbums([...store.albums(), newAlbum]);
    resumeSync();
    await runner.wait();

    expect(store.albums().find((item) => item.id === newAlbum.id)).toEqual(newAlbum);
    expect(store.runs().find((item) => item.id === run.id)?.status).toBe('succeeded');
    expect(store.albums().find((item) => item.id === album.id)).toMatchObject({
      listeningStatus: updated, admittedMonth: expect.stringMatching(/^\d{4}-\d{2}$/)
    });
    expect(store.albums().find((item) => item.id === hidden.id)?.excluded).toBe(false);
  } finally {
    resumeSync();
    await runner.wait();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('revalidates manual sync when feedback changes eligibility during the final match', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'listen-better-sync-match-'));
  const store = new Store(dir);
  const { sources, netease } = setup();
  const runner = new Runner(store, sources, netease);
  let resumeMatch!: () => void;
  let markMatchStarted!: () => void;
  const matchStarted = new Promise<void>((resolve) => { markMatchStarted = resolve; });
  const matchPaused = new Promise<void>((resolve) => { resumeMatch = resolve; });
  try {
    const candidate = selected();
    store.saveAlbums([candidate]);
    const preview = runner.start('library_preview');
    await runner.wait();
    expect(store.runs().find((item) => item.id === preview.id)?.preview?.albums.map((item) => item.id))
      .toEqual([candidate.id]);

    netease.match.mockImplementationOnce(async (item) => {
      markMatchStarted();
      await matchPaused;
      return item.match ?? null;
    });
    runner.start('sync');
    await Promise.race([matchStarted, runner.wait()]);
    expect(store.acquireLock('probe')).toBe(false);
    expect(store.setUserAlbumsExcluded([candidate.id], true).updatedCount).toBe(1);
    expect(store.getValue('latest-preview')).toBe('');
    resumeMatch();
    await runner.wait();

    expect(netease.sync.mock.calls.map(([preview]) => preview.albums.map((item) => item.id))).toEqual([]);
    expect(store.getValue('latest-preview')).toBe('');
  } finally {
    resumeMatch();
    await runner.wait();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('omits run.preview on no-op auto_sync runs when there are no fresh albums to add',async()=>{
 const x=setup();
 const admitted={...selected(),id:'admitted-1',admittedMonth:'2026-11'};
 x.store.saveAlbums([admitted]);
 const run=x.runner.start('auto_sync');
 await x.runner.wait();
 const saved=x.store.runs().find((r)=>r.id===run.id);
 expect(saved?.status).toBe('succeeded');
 expect(saved?.message).toBe('暂无新增待同步专辑');
 expect(saved?.preview).toBeUndefined();
 expect(x.netease.sync).not.toHaveBeenCalled();
});

it('syncs a valid preview when only non-qualifying evidence is expired', async () => {
 vi.useFakeTimers({ toFake: ['Date'] });
 vi.setSystemTime(new Date('2026-12-31T04:00:00Z'));
 try {
  const x = setup();
  const candidate = selected();
  candidate.sources[0]!.observedAt = '2026-09-01T00:00:00Z';
  x.store.saveAlbums([candidate]);
  x.runner.start('library_preview');
  await x.runner.wait();
  expect(x.store.runs().at(-1)?.preview?.trackCount).toBe(1);
  expect(x.store.albums()[0]?.decision?.qualifyingSources).toEqual(['rym']);

  x.runner.start('sync');
  await x.runner.wait();
  expect(x.netease.sync).toHaveBeenCalledTimes(1);
  expect(x.store.albums()[0]?.sources).toEqual(candidate.sources);
 } finally {
  vi.useRealTimers();
 }
});

it.each(['2026-11-30T00:00:00Z', '2026-10-02T08:00:00Z'])(
 'uses fresh browser captures from %s during December 31 auto_sync without rewriting evidence',
 async (observedAt) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-31T04:00:00Z'));
  try {
   const x = setup();
   const candidate = selected();
   candidate.sources = candidate.sources.map((source) => ({ ...source, observedAt, collectionMethod: 'browser-capture' }));
   x.store.saveAlbums([candidate]);
   x.netease.sync.mockImplementationOnce(async (preview) => ({
    month: preview.month, id: 'december', originalId: 3, name: preview.playlistName, url: '',
    albumIds: preview.albums.map((a) => a.id), trackCount: preview.trackCount, updatedAt: new Date().toISOString()
   }));

   x.runner.start('auto_sync');
   await x.runner.wait();
   expect(x.store.albums()[0]?.sources).toEqual(candidate.sources);
   expect(x.store.albums()[0]?.decision?.status).toBe('selected');
   expect(x.store.playlists()[0]?.albumIds).toEqual([candidate.id]);
  } finally {
   vi.useRealTimers();
  }
 }
);

it('picks only three albums in the first week of January and keeps stale source evidence', async () => {
 vi.useFakeTimers({ toFake: ['Date'] });
 vi.setSystemTime(new Date('2027-01-01T04:00:00Z'));
 try {
  const x = setup();
  const candidates = Array.from({ length: 12 }, (_, i) => {
   const a = selected();
   return {
    ...a, id: `candidate-${i}`, title: `Candidate ${i}`,
    match: { ...a.match!, tracks: [{ id: `track-${i}`, originalId: i + 1, name: 'Song' }] }
   };
  });
  const stale = { ...selected(), id: 'stale' };
  stale.sources.forEach((o) => { o.observedAt = '2026-10-01T00:00:00Z'; });
  candidates[0]!.sources[0] = {
   ...candidates[0]!.sources[0]!, status: 'error', observedAt: '2026-11-30T00:00:00Z',
   notes: '评分记录已超过有效期，需重新采集。'
  };
  x.store.saveAlbums([...candidates, stale]);
  x.netease.sync.mockImplementationOnce(async (p, checkpoint) => {
   const playlist: Playlist = {
    month: p.month, id: 'january', originalId: 3, name: p.playlistName, url: '',
    albumIds: p.albums.map((a) => a.id), trackCount: p.trackCount, updatedAt: new Date().toISOString()
   };
   await checkpoint(playlist);
   return playlist;
  });

  x.runner.start('auto_sync');
  await x.runner.wait();
  expect(x.store.runs().at(-1)?.status).toBe('succeeded');
  expect(x.store.playlists()[0]?.albumIds).toHaveLength(3);
  expect(x.netease.match).toHaveBeenCalledTimes(3);
  expect(x.store.albums().find((a) => a.id === stale.id)).toMatchObject({
   decision: { status: 'pending' }, sources: stale.sources
  });
  expect(x.store.albums().find((a) => a.id === candidates[0]!.id)?.sources[0]?.status).toBe('ok');

  x.runner.start('auto_sync');
  await x.runner.wait();
  expect(x.netease.sync).toHaveBeenCalledTimes(1);
  expect(x.store.runs().at(-1)?.logs.map((log) => log.message)).toContain(
   '本周入单名额已满（已收 3/本周上限 3，本月上限 12），跳过自动新增'
  );

  x.store.savePlaylist({ ...x.store.playlists()[0]!, albumIds: candidates.map((album) => album.id) });
  x.runner.start('auto_sync');
  await x.runner.wait();
  const messages = x.store.runs().at(-1)?.logs.map((log) => log.message);
  expect(messages).toContain('本月歌单已达或超出上限（12/12），跳过自动新增');
  expect(messages?.some((message) => message.includes('本周入单名额已满'))).toBe(false);
  expect(x.netease.sync).toHaveBeenCalledTimes(1);
 } finally {
  vi.useRealTimers();
 }
});
