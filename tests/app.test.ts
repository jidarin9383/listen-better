import {it,expect,vi} from 'vitest';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { NeteaseClient, type CommandRunner } from '../server/netease.js';
import { albumId, decide, defaultSettings } from '../server/policy.js';
import { Store } from '../server/store.js';
import { TelegramService } from '../server/telegram/service.js';
import type { Album, PatrolTarget } from '../shared/types.js';

it.each([true, false])('saves settings and reports the patrol schedule with scheduler=%s', async (scheduler) => {
 const dir = mkdtempSync(join(tmpdir(), 'relay-patrol-schedule-http-'));
 vi.useFakeTimers({ toFake: ['Date'] });
 try {
  vi.setSystemTime(new Date('2026-12-26T23:00:00Z'));
  const app = await createApp({ dataDir: dir, scheduler });
  try {
   const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'patrol-test-password' } });
   expect(setup.statusCode).toBe(200);
   const headers = { cookie: setup.headers['set-cookie'] as string };
   const settings = (await app.inject({ url: '/api/settings', headers })).json();
   settings.schedule.timezone = 'Asia/Taipei';
   settings.requestDelayMs = 9000;

   const legacy = await app.inject({ method: 'PUT', url: '/api/settings', headers, payload: settings });
   expect(legacy.statusCode).toBe(200);
   expect(legacy.json().requestDelayMs).toBe(9000);
   const before = await app.inject({ url: '/api/overview', headers });
   expect(before.statusCode).toBe(200);
   expect(before.json().nextRun).toBe(scheduler ? '2026-12-27T00:15:00.000Z' : null);

   settings.schedule.timezone = 'UTC';
   delete settings.requestDelayMs;
   const updated = await app.inject({ method: 'PUT', url: '/api/settings', headers, payload: settings });
   expect(updated.statusCode).toBe(200);
   expect(updated.json().requestDelayMs).toBe(6000);
   const persisted = await app.inject({ url: '/api/settings', headers });
   expect(persisted.json()).toMatchObject({ requestDelayMs: 6000, schedule: { timezone: 'UTC' } });
   const after = await app.inject({ url: '/api/overview', headers });
   expect(after.statusCode).toBe(200);
   expect(after.json().nextRun).toBe(scheduler ? '2026-12-27T08:15:00.000Z' : null);

   const rejected = await app.inject({
    method: 'PUT', url: '/api/settings', headers,
    payload: { ...settings, schedule: { ...settings.schedule, timezone: 'Asia/Taipei' }, requestDelayMs: 5999 }
   });
   expect(rejected.statusCode).toBe(400);
   const unchanged = await app.inject({ url: '/api/settings', headers });
   expect(unchanged.json()).toMatchObject({ requestDelayMs: 6000, schedule: { timezone: 'UTC' } });
   const unchangedOverview = await app.inject({ url: '/api/overview', headers });
   expect(unchangedOverview.json().nextRun).toBe(after.json().nextRun);
  } finally {
   await app.close();
  }
 } finally {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
 }
});

it('protects settings behind first-run login and persists real changes',async()=>{const dir=mkdtempSync(join(tmpdir(),'album-relay-http-'));const app=await createApp({dataDir:dir,scheduler:false});try{let res=await app.inject({method:'GET',url:'/api/session'});expect(res.json()).toEqual({authenticated:false,setupRequired:true,env:'production'});res=await app.inject({method:'GET',url:'/api/settings'});expect(res.statusCode).toBe(401);res=await app.inject({method:'POST',url:'/api/setup',payload:{password:'sufficiently-long-password'}});expect(res.statusCode).toBe(200);const cookie=res.headers['set-cookie'] as string;expect(cookie).toContain('HttpOnly');res=await app.inject({method:'GET',url:'/api/settings',headers:{cookie}});const settings=res.json();settings.lookbackDays=45;res=await app.inject({method:'PUT',url:'/api/settings',headers:{cookie,origin:'http://evil.example',host:'localhost'},payload:settings});expect(res.statusCode).toBe(403);res=await app.inject({method:'PUT',url:'/api/settings',headers:{cookie},payload:settings});expect(res.statusCode).toBe(200);expect(res.json().lookbackDays).toBe(45);res=await app.inject({method:'GET',url:'/api/settings',headers:{cookie}});expect(res.json().lookbackDays).toBe(45)}finally{await app.close();rmSync(dir,{recursive:true,force:true})}});
it('persists all four album edits while a job holds the lock and writes back its old snapshot', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'relay-lock-http-'));
 const app = await createApp({ dataDir: dir, scheduler: false });
 const runnerStore = new Store(dir);
 try {
  const setup = await app.inject({
   method: 'POST', url: '/api/setup', payload: { password: '{{SECRET_4xe8nra5}}' }
  });
  expect(setup.statusCode).toBe(200);
  const headers = { cookie: setup.headers['set-cookie'] as string };
  const releaseDate = new Date().toISOString().slice(0, 10);
  const albums: Album[] = ['single', 'batch'].map((id) => ({
   id, artist: 'Stars', title: id, releaseDate, format: 'Unknown', genres: [], sources: [],
   excluded: false, listeningStatus: 'unheard'
  }));
  runnerStore.saveAlbums(albums);
  expect(runnerStore.acquireLock('busy-runner')).toBe(true);
  const snapshot = runnerStore.snapshotAlbums();

  const edits = [
   { route: 'status', payload: { listeningStatus: 'liked' }, expected: { listeningStatus: 'liked' } },
   { route: 'exclude', payload: { excluded: true }, expected: { excluded: true } },
   { route: 'format', payload: { format: 'EP' }, expected: { format: 'EP' } }
  ];
  for (const { route, payload, expected } of edits) {
   const result = await app.inject({ method: 'POST', url: `/api/albums/single/${route}`, headers, payload });
   expect(result.statusCode, route).toBe(200);
   expect(result.json()).toMatchObject({ id: 'single', ...expected });
   const missing = await app.inject({ method: 'POST', url: `/api/albums/missing/${route}`, headers, payload });
   expect(missing.statusCode, route).toBe(404);
  }

  const batch = await app.inject({
   method: 'POST', url: '/api/albums/batch-exclude', headers,
   payload: { albumIds: ['batch', 'batch', 'missing'], excluded: true }
  });
  expect(batch.statusCode).toBe(200);
  const expectedAlbums = [
   expect.objectContaining({ id: 'single', listeningStatus: 'liked', excluded: true, format: 'EP' }),
   expect.objectContaining({ id: 'batch', excluded: true })
  ];
  expect(batch.json()).toEqual({ updatedCount: 1, albums: expect.arrayContaining(expectedAlbums) });
  expect(runnerStore.albums()).toEqual(expect.arrayContaining(expectedAlbums));
  expect(runnerStore.database.prepare('SELECT owner FROM job_lock').get()).toEqual({ owner: 'busy-runner' });

  const staleWrite = snapshot.albums.map((album) => ({ ...album, genres: ['Indie Rock'] }));
  runnerStore.saveAlbumsPreservingUserState(staleWrite, snapshot.albums, { startUserStateSeq: snapshot.userStateSeq });
  const library = await app.inject({ url: '/api/albums', headers });
  expect(library.statusCode).toBe(200);
  expect(library.json()).toEqual(expect.arrayContaining(expectedAlbums));
  expect(runnerStore.albums().map(({ genres }) => genres)).toEqual([['Indie Rock'], ['Indie Rock']]);
 } finally {
  runnerStore.releaseLock('busy-runner');
  runnerStore.close();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
 }
});
it('remembers a configured connection without storing or returning credentials',async()=>{const {Store}=await import('../server/store.js');const dir=mkdtempSync(join(tmpdir(),'relay-connection-http-'));const store=new Store(dir);store.setValue('netease-configured','true');store.close();const app=await createApp({dataDir:dir,scheduler:false});try{const res=await app.inject({method:'POST',url:'/api/setup',payload:{password:'{{SECRET_fld3ilpc}}'}});const cookie=res.headers['set-cookie'] as string;expect((await app.inject({url:'/api/connection',headers:{cookie}})).json()).toMatchObject({configured:true,loggedIn:false});}finally{await app.close();rmSync(dir,{recursive:true,force:true});}});
it('limits repeated wrong administrator logins',async()=>{const dir=mkdtempSync(join(tmpdir(),'relay-login-limit-'));const app=await createApp({dataDir:dir,scheduler:false});try{await app.inject({method:'POST',url:'/api/setup',payload:{password:'login-test-correct-passphrase'}});for(let n=0;n<10;n++){const r=await app.inject({method:'POST',url:'/api/login',payload:{password:'login-test-incorrect-passphrase'}});expect(r.statusCode).toBe(401);}const blocked=await app.inject({method:'POST',url:'/api/login',payload:{password:'login-test-correct-passphrase'}});expect(blocked.statusCode).toBe(429);}finally{await app.close();rmSync(dir,{recursive:true,force:true});}});
it('resolves public covers without mutating saved album snapshots and supports manual format updates',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'relay-covers-format-'));
 const releaseDate=new Date(Date.now()-20*86400000).toISOString().slice(0,10);
 const store=new Store(dir);
 store.saveAlbums([{
  id:'alb-1',artist:'Stars',title:'Moon',releaseDate,format:'Unknown',
  coverUrl:'https://cdn2.albumoftheyear.org/375x0/album/blocked.jpg',
  genres:[],excluded:false,
  sources:[{source:'pitchfork',score:8.4,scale:10,votes:null,url:'https://pitchfork.com/reviews/albums/stars-moon/',observedAt:new Date().toISOString(),status:'ok',bestNewMusic:true},{source:'rym',score:3.9,scale:5,votes:6000,votesDisplay:'6k',votesApproximate:true,url:'https://rateyourmusic.com/release/album/stars/moon/',observedAt:new Date().toISOString(),status:'ok'}]
 }]);
 store.setValue('latest-preview','sentinel');
 const originalAlbums=store.albums();
 store.close();
 const fetchMock=vi.fn(async(url:string)=>new Response(JSON.stringify(
  String(url).includes('itunes.apple.com')
   ? {results:[{artistName:'Stars',collectionName:'Moon',artworkUrl100:'https://is1-ssl.mzstatic.com/image/thumb/x/100x100bb.jpg'}]}
   : {data:[]}
 ),{status:200,headers:{'content-type':'application/json'}}));
 vi.stubGlobal('fetch',fetchMock);
 const app=await createApp({dataDir:dir,scheduler:false});
 try{
  const setup=await app.inject({method:'POST',url:'/api/setup',payload:{password:'cover-format-test-password'}});
  const cookie=setup.headers['set-cookie'] as string;
  // Startup migration admits qualified Unknown-format albums directly as selected
  const listedBefore=(await app.inject({url:'/api/albums',headers:{cookie}})).json();
  expect(listedBefore[0].coverUrl).toBeUndefined();
  expect(listedBefore[0].decision.status).toBe('selected');
  // Cover route resolves a public cover and redirects 302 without mutating store.albums()
  const coverRes=await app.inject({url:'/api/albums/alb-1/cover',headers:{cookie}});
  expect(coverRes.statusCode).toBe(302);
  expect(coverRes.headers.location).toBe('https://is1-ssl.mzstatic.com/image/thumb/x/300x300bb.jpg');
  const listedAfter=(await app.inject({url:'/api/albums',headers:{cookie}})).json();
  expect(listedAfter[0].coverUrl).toBe('https://is1-ssl.mzstatic.com/image/thumb/x/300x300bb.jpg');
  const verifyStore=new Store(dir);
  try{
   expect(verifyStore.albums()[0]?.coverUrl).toBe(originalAlbums[0]?.coverUrl);
   expect(verifyStore.covers()['alb-1']).toBe('https://is1-ssl.mzstatic.com/image/thumb/x/300x300bb.jpg');
  }finally{verifyStore.close();}
  // Manual format update rejects Reissue as format_conflict and promotes LP back to selected
  expect((await app.inject({method:'POST',url:'/api/albums/alb-1/format',headers:{cookie},payload:{format:'INVALID'}})).statusCode).toBe(400);
  const reissueRes=await app.inject({method:'POST',url:'/api/albums/alb-1/format',headers:{cookie},payload:{format:'Reissue'}});
  expect(reissueRes.statusCode).toBe(200);
  expect(reissueRes.json()).toMatchObject({format:'Reissue',decision:{status:'format_conflict'}});
  const formatted=await app.inject({method:'POST',url:'/api/albums/alb-1/format',headers:{cookie},payload:{format:'LP'}});
  expect(formatted.statusCode).toBe(200);
  expect(formatted.json()).toMatchObject({format:'LP',coverUrl:'https://is1-ssl.mzstatic.com/image/thumb/x/300x300bb.jpg',decision:{status:'selected'}});
 }finally{
  vi.unstubAllGlobals();
  await app.close();
  rmSync(dir,{recursive:true,force:true});
 }
});

it.each([false, true])('checks origin against the effective host only when proxy headers are trusted (%s)', async (trusted) => {
 const original = process.env.TRUST_PROXY;
 process.env.TRUST_PROXY = String(trusted);
 const dir = mkdtempSync(join(tmpdir(), 'relay-proxy-origin-'));
 const app = await createApp({ dataDir: dir, scheduler: false });
 try {
  const lan = await app.inject({ url: '/api/session', headers: {
   host: '192.0.2.10:3210', origin: 'http://192.0.2.10:3210'
  } });
  expect(lan.statusCode).toBe(200);
  const headers = { host: '127.0.0.1:3210', 'x-forwarded-host': 'relay.example.test', 'x-forwarded-proto': 'https' };
  const forwarded = await app.inject({ url: '/api/session', headers: { ...headers, origin: 'https://relay.example.test' } });
  expect(forwarded.statusCode).toBe(trusted ? 200 : 403);
  const foreign = await app.inject({ url: '/api/session', headers: { ...headers, origin: 'https://other.example.test' } });
  expect(foreign.statusCode).toBe(403);
 } finally {
  if (original === undefined) delete process.env.TRUST_PROXY;
  else process.env.TRUST_PROXY = original;
  await app.close();
  rmSync(dir, { recursive: true, force: true });
 }
});

it('recovers expired browser-capture evidence on startup without rewriting it on the next restart', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'relay-startup-recovery-'));
 try {
  // Complete the one-time migrations before adding the evidence that needs recovery.
  await (await createApp({ dataDir: dir, scheduler: false })).close();
  const store = new Store(dir);
  try {
   const observedAt = new Date(Date.now() - 30 * 86400000).toISOString();
   store.saveAlbums([{
    id: 'recovery-album', artist: 'Stars', title: 'Moon', releaseDate: observedAt.slice(0, 10),
    format: 'LP', genres: [], excluded: false,
    sources: [{
     source: 'rym', collectionMethod: 'browser-capture', score: 3.9, scale: 5, votes: 6000,
     url: 'https://rateyourmusic.com/release/album/stars/moon/', observedAt, status: 'error',
     notes: '原始备注。 浏览器收录记录已超过 7 天有效期，需重新核验。'
    }]
   }]);
   await (await createApp({ dataDir: dir, scheduler: false })).close();
   const recovered = store.albums();
   expect(recovered[0]?.sources[0]).toMatchObject({
    collectionMethod: 'browser-capture', status: 'ok', observedAt, notes: '原始备注。'
   });

   const saveAlbums = vi.spyOn(Store.prototype, 'saveAlbums');
   try {
    await (await createApp({ dataDir: dir, scheduler: false })).close();
    expect(saveAlbums).not.toHaveBeenCalled();
    expect(store.albums()).toEqual(recovered);
   } finally {
    saveAlbums.mockRestore();
   }
  } finally {
   store.close();
  }
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});

function seedFailedServerPatrol(dir: string) {
 const store = new Store(dir);
 const target: PatrolTarget = {
  id: 'failed-chart', sourceId: 'aoty', label: 'AOTY test chart',
  url: 'https://www.albumoftheyear.org/ratings/6-highest-rated/2026/1',
  enabled: true, transport: 'server', cadence: 'daily', parserMode: 'builtin',
  lastCapturedAt: new Date().toISOString(), lastState: 'error', lastMessage: 'HTTP 503'
 };
 try {
  store.setValue('patrol-server-first-v4', 'true');
  store.setValue('patrol-targets', JSON.stringify([target]));
 } finally {
  store.close();
 }
 return target;
}

it('keeps the HTTP health check successful when a server patrol target fails', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'relay-patrol-health-'));
 try {
  const target = seedFailedServerPatrol(dir);
  const app = await createApp({ dataDir: dir, scheduler: false });
  try {
   const response = await app.inject({ url: '/api/health' });
   expect(response.statusCode).toBe(200);
   expect(response.json()).toMatchObject({
    status: 'ok', db: true, env: expect.any(String), uptimeSec: expect.any(Number), version: '0.1.0',
    patrol: {
     dueServerTotal: 1, succeededToday: 0, majorityFailed: true,
     failedToday: [{ targetId: target.id, state: 'error', message: target.lastMessage }],
     staleTargets: [{ targetId: target.id, daysSinceSuccess: null }]
    }
   });
  } finally {
   await app.close();
  }
 } finally {
  rmSync(dir, { recursive: true, force: true });
 }
});

it('reports the app’s patrol failures in Telegram /status', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'relay-telegram-patrol-'));
 const saveSettings = vi.spyOn(TelegramService.prototype, 'saveSettings');
 const replies: string[] = [];
 const telegramFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  expect(url).toMatch(/\/sendMessage$/);
  replies.push(JSON.parse(String(init?.body)).text);
  return Response.json({ ok: true, result: { message_id: 1 } });
 };
 try {
  const target = seedFailedServerPatrol(dir);
  const app = await createApp({ dataDir: dir, scheduler: false, telegramFetch });
  try {
   const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'test-admin-password' } });
   const headers = { cookie: setup.headers['set-cookie'] as string };
   const current = await app.inject({ url: '/api/telegram', headers });
   expect(current.statusCode).toBe(200);
   const configured = await app.inject({
    method: 'PUT', url: '/api/telegram', headers,
    payload: { ...current.json().settings, enabled: true, botToken: '123456:fixture-token', chatId: '4242' }
   });
   expect(configured.statusCode).toBe(200);

   const telegram = saveSettings.mock.contexts[0];
   if (!(telegram instanceof TelegramService)) throw new Error('Expected the Telegram service configured by createApp');
   await telegram.handleUpdate({
    update_id: 1,
    message: {
     message_id: 1, date: 1,
     chat: { id: 4242, type: 'private', first_name: 'Owner' },
     from: { id: 4242, is_bot: false, first_name: 'Owner' },
     text: '/status', entities: [{ type: 'bot_command', offset: 0, length: 7 }]
    }
   });
   expect(replies).toHaveLength(1);
   expect(replies[0]).toContain('今日巡检：成功 0 / 到期 1，失败 1');
   expect(replies[0]).toContain(target.label);
   expect(replies[0]).toContain(target.lastMessage);
   expect(replies[0]).not.toContain('暂无服务端数据');
   expect(replies[0]).not.toContain('状态正常');
  } finally {
   await app.close();
  }
 } finally {
  saveSettings.mockRestore();
  rmSync(dir, { recursive: true, force: true });
 }
});

it('preserves concurrent like status when POST /api/playlists/:month/prune awaits NetEase matching', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'relay-prune-concurrent-like-'));
 const month = '2026-12';
 const releaseDate = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
 const makePlAlbum = (artist: string, title: string): Album => {
  const alb: Album = {
   id: albumId(artist, title),
   artist,
   title,
   releaseDate,
   format: 'LP',
   genres: ['Indie Rock'],
   excluded: false,
   admittedMonth: month,
   listeningStatus: 'unheard',
   sources: [
    { source: 'rym', score: 3.9, scale: 5, votes: 500, url: `https://rateyourmusic.com/${artist}`, observedAt: new Date().toISOString(), status: 'ok' },
    { source: 'aoty', score: 85, scale: 100, votes: 500, url: `https://www.albumoftheyear.org/${artist}`, observedAt: new Date().toISOString(), status: 'ok' }
   ]
  };
  alb.decision = decide(alb, defaultSettings, new Date().toISOString().slice(0, 10));
  return alb;
 };
 const kept = makePlAlbum('Kept Band', 'Kept Record');
 const dropped = makePlAlbum('Dropped Band', 'Dropped Record');

 let matchStarted!: () => void;
 const matchStartedPromise = new Promise<void>((resolve) => { matchStarted = resolve; });
 let releaseMatch!: () => void;
 const matchGate = new Promise<void>((resolve) => { releaseMatch = resolve; });
 const tracksMap = new Map<string, { id: string; originalId: number; name: string }[]>();
 let desc = '';

 const cmd: CommandRunner = async (args) => {
  if (args[0] === 'search' && args[1] === 'album') {
   matchStarted();
   await matchGate;
   return {
    code: 200,
    data: {
     records: [{
      id: 'ncm-kept',
      originalId: 101,
      name: kept.title,
      artists: [{ name: kept.artist }],
      publishTime: Date.parse(`${kept.releaseDate}T00:00:00+08:00`)
     }]
    }
   };
  }
  if (args[0] === 'album' && args[1] === 'tracks') return { code: 200, data: [{ id: 'tr-1', originalId: 1, name: 'Track 1' }] };
  if (args[0] === 'playlist' && args[1] === 'create') {
   tracksMap.set('pl-2', []);
   return { code: 200, data: { id: 'pl-2', originalId: 2 } };
  }
  if (args[0] === 'playlist' && args[1] === 'tracks') {
   return { code: 200, data: tracksMap.get(args[args.indexOf('--playlistId') + 1]!) ?? [] };
  }
  if (args[0] === 'playlist' && args[1] === 'add') {
   const pid = args[args.indexOf('--playlistId') + 1]!;
   const ids = JSON.parse(args[args.indexOf('--songIdList') + 1]!) as string[];
   tracksMap.set(pid, ids.map((id, i) => ({ id, originalId: i + 1, name: id })));
   return { code: 200, data: {} };
  }
  if (args[0] === 'playlist' && args[1] === 'reorder') {
   const pid = args[args.indexOf('--playlistId') + 1]!;
   const ids = JSON.parse(args[args.indexOf('--trackIds') + 1]!) as string[];
   const cur = tracksMap.get(pid) ?? [];
   tracksMap.set(pid, ids.map((id) => cur.find((t) => t.id === id)!));
   return { code: 200, data: {} };
  }
  if (args[0] === 'playlist' && args[1] === 'updateDesc') {
   desc = args[args.indexOf('--desc') + 1] ?? '';
   return { code: 200, data: {} };
  }
  if (args[0] === 'playlist' && args[1] === 'get') {
   return { code: 200, data: { name: 'P', describe: desc, trackCount: (tracksMap.get('pl-2') ?? []).length } };
  }
  return { code: 200, data: {} };
 };

 const seed = new Store(dir);
 seed.saveSettings({ ...defaultSettings, playlist: { ...defaultSettings.playlist, aiDescription: false } });
 seed.saveAlbums([kept, dropped]);
 seed.savePlaylist({
  month,
  id: 'pl-1',
  originalId: 1,
  name: `高分新专辑｜${month}`,
  url: 'https://music.163.com/#/playlist?id=1',
  albumIds: [kept.id, dropped.id],
  trackCount: 2,
  updatedAt: new Date().toISOString()
 });
 seed.close();

 const netease = new NeteaseClient(dir, { command: cmd });
 const app = await createApp({ dataDir: dir, scheduler: false, netease });
 try {
  const setup = await app.inject({ method: 'POST', url: '/api/setup', payload: { password: 'prune-race-password' } });
  const headers = { cookie: setup.headers['set-cookie'] as string };

  const prunePromise = app.inject({
   method: 'POST',
   url: `/api/playlists/${month}/prune`,
   headers,
   payload: { keepAlbumIds: [kept.id], syncMode: 'recreate_netease' }
  });
  await matchStartedPromise;

  const likeRes = await app.inject({
   method: 'POST',
   url: `/api/albums/${kept.id}/status`,
   headers,
   payload: { listeningStatus: 'liked' }
  });
  expect(likeRes.statusCode).toBe(200);
  expect(likeRes.json().listeningStatus).toBe('liked');

  releaseMatch();
  const pruneRes = await prunePromise;
  expect(pruneRes.statusCode).toBe(200);
  expect(pruneRes.json().playlist.albumIds).toEqual([kept.id]);

  const albumsRes = await app.inject({ url: '/api/albums', headers });
  expect(albumsRes.statusCode).toBe(200);
  const keptAfter = albumsRes.json().find((a: Album) => a.id === kept.id);
  expect(keptAfter.listeningStatus).toBe('liked');
 } finally {
  releaseMatch();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
 }
});
