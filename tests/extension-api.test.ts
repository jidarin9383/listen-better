import { it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { capturableSource, DEFAULT_REFRESH, resolveTarget } from '../server/extension.js';
import { SourceService } from '../server/sources/index.js';
import { Store } from '../server/store.js';
import { aotyChart, rymChart } from './fixtures/charts.js';

async function setup(){
 const dir=mkdtempSync(join(tmpdir(),'relay-extension-'));
 const app=await createApp({dataDir:dir,scheduler:false,sources:new SourceService(dir)});
 const res=await app.inject({method:'POST',url:'/api/setup',payload:{password:'extension-test-password'}});
 const cookie=res.headers['set-cookie'] as string;
 return {dir,app,cookie,async done(){await app.close();rmSync(dir,{recursive:true,force:true});}};
}

it('accepts only supported chart, release and review pages',()=>{
 expect(capturableSource('https://rateyourmusic.com/charts/top/album/2026/1/')).toBe('rym');
 expect(capturableSource('https://rateyourmusic.com/release/album/stars/moon/')).toBe('rym');
 expect(capturableSource('https://www.albumoftheyear.org/ratings/user-highest-rated/lp/2026/?p=2')).toBe('aoty');
 expect(capturableSource('https://www.albumoftheyear.org/album/1-stars-moon.php')).toBe('aoty');
 expect(capturableSource('https://pitchfork.com/reviews/albums/stars-moon/')).toBe('pitchfork');
 expect(capturableSource('https://pitchfork.com/reviews/albums/')).toBe('pitchfork');
 expect(capturableSource('https://pitchfork.com/reviews/best/albums/')).toBe('pitchfork');
 expect(capturableSource('https://pitchfork.com/reviews/tracks/')).toBeNull();
 expect(capturableSource('https://rateyourmusic.com/search?searchterm=x')).toBeNull();
 expect(capturableSource('https://rateyourmusic.com.evil.example/charts/top/album/2026/')).toBeNull();
 expect(capturableSource('http://rateyourmusic.com/charts/top/album/2026/')).toBeNull();
 expect(capturableSource('not a url')).toBeNull();
});

it('pairs the extension with a bearer token that is isolated from session cookies',async()=>{
 const t=await setup();
 try{
  expect((await t.app.inject({url:'/api/extension'})).statusCode).toBe(401);
  expect((await t.app.inject({url:'/api/ext/config'})).statusCode).toBe(401);
  // A logged-in session cookie must not unlock extension endpoints.
  expect((await t.app.inject({url:'/api/ext/config',headers:{cookie:t.cookie}})).statusCode).toBe(401);
  expect((await t.app.inject({url:'/api/extension',headers:{cookie:t.cookie}})).json()).toMatchObject({paired:false});
  const first=(await t.app.inject({method:'POST',url:'/api/extension/token',headers:{cookie:t.cookie}})).json().token as string;
  expect(first).toMatch(/^lb_/);
  const ext={authorization:`Bearer ${first}`,origin:'chrome-extension://abcdefghijklmnop','x-listen-better-extension':'0.3.3'};
  const config=await t.app.inject({url:'/api/ext/config',headers:ext});
  expect(config.statusCode).toBe(200);
  expect(config.json()).toMatchObject({refresh:{enabled:false,hour:10,targets:[]},weeklyCheckup:{isDue:true,maxPages:10,staleDays:7,detailTargets:[]}});
  expect(config.json().weeklyCheckup.chartTargets.map(({source}: {source: string}) => source)).toEqual(['rym','aoty','aoty']);
  // The bearer token does not open administrator endpoints.
  expect((await t.app.inject({url:'/api/extension',headers:{authorization:ext.authorization}})).statusCode).toBe(401);
  const state=(await t.app.inject({url:'/api/extension',headers:{cookie:t.cookie}})).json();
  expect(state).toMatchObject({paired:true,version:'0.3.3'});expect(state.lastSeen).toBeTruthy();
  expect(state.weeklyCheckup).toEqual(config.json().weeklyCheckup);
  // Legacy ar_ tokens and x-album-relay-extension headers remain accepted.
  const store=new Store(t.dir);
  try{
   const legacyToken='ar_legacyTokenValue_0123456789abcdef';
   store.setValue('extension-token',createHash('sha256').update(legacyToken).digest('hex'));
   const legacyRes=await t.app.inject({url:'/api/ext/config',headers:{authorization:`Bearer ${legacyToken}`,'x-album-relay-extension':'0.3.2'}});
   expect(legacyRes.statusCode).toBe(200);
   const legacyState=(await t.app.inject({url:'/api/extension',headers:{cookie:t.cookie}})).json();
   expect(legacyState).toMatchObject({paired:true,version:'0.3.2'});
  }finally{store.close();}
  // Re-issuing revokes the previous token.
  const second=(await t.app.inject({method:'POST',url:'/api/extension/token',headers:{cookie:t.cookie}})).json().token as string;
  expect((await t.app.inject({url:'/api/ext/config',headers:ext})).statusCode).toBe(401);
  expect((await t.app.inject({url:'/api/ext/config',headers:{authorization:`Bearer ${second}`}})).statusCode).toBe(200);
  await t.app.inject({method:'DELETE',url:'/api/extension/token',headers:{cookie:t.cookie}});
  expect((await t.app.inject({url:'/api/ext/config',headers:{authorization:`Bearer ${second}`}})).statusCode).toBe(401);
 }finally{await t.done();}
});

it('imports pages pushed by the extension, deduplicates revisits and records challenges',async()=>{
 const t=await setup();const store=new Store(t.dir);
 try{
  const token=(await t.app.inject({method:'POST',url:'/api/extension/token',headers:{cookie:t.cookie}})).json().token as string;
  const headers={authorization:`Bearer ${token}`,origin:'chrome-extension://abcdefghijklmnop'};
  const url='https://rateyourmusic.com/charts/top/album/2026/1/';
  // Pages larger than the regular 32 KB API limit are accepted.
  const big=rymChart+`<div>${'x'.repeat(200000)}</div>`;
  let res=await t.app.inject({method:'POST',url:'/api/ext/capture',headers,payload:{url,html:big}});
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({status:'captured',receipt:{source:'rym',added:1}});
  res=await t.app.inject({method:'POST',url:'/api/ext/capture',headers,payload:{url,html:rymChart}});
  expect(res.json()).toEqual({status:'skipped',reason:'recent'});
  expect(store.captures()).toHaveLength(1);
  res=await t.app.inject({method:'POST',url:'/api/ext/capture',headers,payload:{url:'https://www.albumoftheyear.org/ratings/user-highest-rated/lp/2026/',html:aotyChart}});
  expect(res.json()).toMatchObject({status:'captured',receipt:{source:'aoty',updated:1}});
  res=await t.app.inject({method:'POST',url:'/api/ext/capture',headers,payload:{url:'https://www.albumoftheyear.org/album/9-other.php',html:'<title>Just a moment...</title><h1>Verify you are human</h1>'}});
  expect(res.statusCode).toBe(422);
  res=await t.app.inject({method:'POST',url:'/api/ext/capture',headers,payload:{url:'https://example.com/charts/top/album/2026/',html:rymChart}});
  expect(res.statusCode).toBe(400);
  res=await t.app.inject({method:'POST',url:'/api/ext/report',headers,payload:{source:'rym',state:'challenge',message:'需要完成验证',url:'https://rateyourmusic.com/charts/top/album/2026/1/'}});
  expect(res.statusCode).toBe(200);
  const state=(await t.app.inject({url:'/api/extension',headers:{cookie:t.cookie}})).json();
  expect(state.reports.map((r:{source:string;state:string})=>`${r.source}:${r.state}`)).toEqual(['rym:challenge','aoty:challenge']);
  // Source cards reflect extension reports for RYM/AOTY instead of server fetches.
  const statuses=(await t.app.inject({url:'/api/sources',headers:{cookie:t.cookie}})).json() as {source:string;status:string}[];
  expect(statuses.find(s=>s.source==='rym')?.status).toBe('blocked');
  expect(statuses.find(s=>s.source==='pitchfork')?.status).toBe('unknown');
  // A running job holds the shared lock; the extension is told to retry.
  store.acquireLock('busy');
  res=await t.app.inject({method:'POST',url:'/api/ext/capture',headers,payload:{url:'https://rateyourmusic.com/release/album/stars/moon/',html:rymChart}});
  expect(res.statusCode).toBe(409);
  store.releaseLock('busy');
  // Regular administrator endpoints keep the small body limit.
  res=await t.app.inject({method:'PUT',url:'/api/extension/refresh',headers:{cookie:t.cookie},payload:{enabled:true,hour:9,targets:['x'.repeat(40000)]}});
  expect(res.statusCode).toBe(413);
 }finally{store.close();await t.done();}
});

it('validates scheduled refresh targets on the server',async()=>{
 const t=await setup();
 try{
  let res=await t.app.inject({method:'PUT',url:'/api/extension/refresh',headers:{cookie:t.cookie},payload:{enabled:true,hour:9,targets:['https://example.com/charts/']}});
  expect(res.statusCode).toBe(400);
  res=await t.app.inject({method:'PUT',url:'/api/extension/refresh',headers:{cookie:t.cookie},payload:{enabled:true,hour:24,targets:[]}});
  expect(res.statusCode).toBe(400);
  res=await t.app.inject({method:'PUT',url:'/api/extension/refresh',headers:{cookie:t.cookie},payload:{enabled:true,hour:9,targets:Array(25).fill('https://rateyourmusic.com/charts/top/album/{year}/1/')}});
  expect(res.statusCode).toBe(400);
  res=await t.app.inject({method:'PUT',url:'/api/extension/refresh',headers:{cookie:t.cookie},payload:{enabled:true,hour:9,targets:['https://rateyourmusic.com/charts/top/album/{year}/2/','https://pitchfork.com/reviews/best/albums/']}});
  expect(res.statusCode).toBe(200);
  const token=(await t.app.inject({method:'POST',url:'/api/extension/token',headers:{cookie:t.cookie}})).json().token as string;
  const config=(await t.app.inject({url:'/api/ext/config',headers:{authorization:`Bearer ${token}`}})).json();
  expect(config).toMatchObject({weeklyCheckup:{maxPages:10},refresh:{enabled:true,hour:9,targets:[resolveTarget('https://rateyourmusic.com/charts/top/album/{year}/2/'),'https://pitchfork.com/reviews/best/albums/']}});
 }finally{await t.done();}
});
it('fills in the RYM and AOTY charts when the daily refresh is enabled without targets',async()=>{
 const t=await setup();
 try{
  const headers={cookie:t.cookie};
  const save=async(payload:object)=>(await t.app.inject({method:'PUT',url:'/api/extension/refresh',headers,payload})).json().refresh;
  expect(await save({enabled:false,hour:10,targets:[]})).toMatchObject({enabled:false,targets:[]});
  const enabled=await save({enabled:true,hour:10,targets:[]});
  expect(enabled.targets).toEqual([
   'https://rateyourmusic.com/charts/top/album/{recent45d}/',
   'https://www.albumoftheyear.org/must-hear/',
   'https://www.albumoftheyear.org/ratings/user-highest-rated/lp/{year}/'
  ]);
  const {targets}=(await t.app.inject({url:'/api/patrol/targets',headers})).json() as {targets:{url:string;transport:string;enabled:boolean}[]};
  expect(targets.filter(x=>x.transport==='extension'&&x.enabled).map(x=>x.url)).toEqual(enabled.targets);
  const token=(await t.app.inject({method:'POST',url:'/api/extension/token',headers})).json().token as string;
  const config=(await t.app.inject({url:'/api/ext/config',headers:{authorization:`Bearer ${token}`}})).json();
  expect(config.refresh).toEqual({enabled:true,hour:10,targets:enabled.targets.map((url:string)=>resolveTarget(url))});
  // Turning it off keeps the chosen pages for the next time.
  expect(await save({...enabled,enabled:false})).toMatchObject({enabled:false,targets:enabled.targets});
  // A page the user removed stays removed.
  expect((await save({enabled:true,hour:10,targets:enabled.targets.slice(1)})).targets).toEqual(enabled.targets.slice(1));
 }finally{await t.done();}
});

it('updates the chart status when the site adds unknown address parameters',async()=>{
 const t=await setup();
 try{
  const headers={cookie:t.cookie};
  await t.app.inject({method:'PUT',url:'/api/extension/refresh',headers,payload:{enabled:true,hour:10,targets:[]}});
  const token=(await t.app.inject({method:'POST',url:'/api/extension/token',headers})).json().token as string;
  const ext={authorization:`Bearer ${token}`};
  const recent='https://rateyourmusic.com/charts/top/album/{recent45d}/';
  const state=async()=>((await t.app.inject({url:'/api/patrol/targets',headers})).json().targets as {url:string;lastState?:string}[])
   .find(target=>target.url===recent)?.lastState;
  await t.app.inject({method:'POST',url:'/api/ext/report',headers:ext,payload:{source:'rym',state:'challenge',message:'verification needed',url:resolveTarget(recent)}});
  expect(await state()).toBe('challenge');
  const res=await t.app.inject({method:'POST',url:'/api/ext/capture',headers:ext,payload:{url:`${resolveTarget(recent)}?session=1`,html:rymChart}});
  expect(res.json()).toMatchObject({status:'captured',receipt:{pageUrl:resolveTarget(recent)}});
  expect(await state()).toBe('ok');
 }finally{await t.done();}
});

it('keeps using the previous year charts until March',()=>{
 const chart='https://www.albumoftheyear.org/ratings/user-highest-rated/lp/{year}/';
 const year=(now:string)=>/\/lp\/(\d+)\//.exec(resolveTarget(chart,new Date(now)))?.[1];
 expect([year('2027-01-02T12:00:00'),year('2027-02-28T12:00:00'),year('2027-03-01T12:00:00'),year('2026-12-31T12:00:00')])
  .toEqual(['2026','2026','2027','2026']);
});

it('captures Pitchfork review index pages through /api/ext/capture and updates source status',async()=>{
 const t=await setup();
 try{
  const token=(await t.app.inject({method:'POST',url:'/api/extension/token',headers:{cookie:t.cookie}})).json().token as string;
  const headers={authorization:`Bearer ${token}`,origin:'chrome-extension://abcdefghijklmnop'};
  const pfState={transformed:{bundle:{containers:[{items:[{contentType:'review',subHed:{name:'Stars'},dangerousHed:'<em>Moon</em>',url:'/reviews/albums/stars-moon/',ratingValue:{score:8.4,isBestNewMusic:true,isBestNewReissue:false},rubric:[{name:'Indie Rock'}],image:{sources:{sm:{url:'https://media.pitchfork.com/photos/moon.jpg'}}}}]}]}}};
  const res=await t.app.inject({method:'POST',url:'/api/ext/capture',headers,payload:{url:'https://pitchfork.com/reviews/albums/',html:`<script>window.__PRELOADED_STATE__=${JSON.stringify(pfState)};</script>`}});
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({status:'captured',receipt:{source:'pitchfork',added:1}});
  const statuses=(await t.app.inject({url:'/api/sources',headers:{cookie:t.cookie}})).json() as {source:string;status:string}[];
  expect(statuses.find(s=>s.source==='pitchfork')?.status).toBe('ok');
  const albums=(await t.app.inject({url:'/api/albums',headers:{cookie:t.cookie}})).json();
  expect(albums[0]).toMatchObject({artist:'Stars',title:'Moon',coverUrl:'https://media.pitchfork.com/photos/moon.jpg'});
 }finally{await t.done();}
});

it('resolves rolling RYM recent date-range placeholders and accepts them as capturable charts',()=>{
 const ref=new Date('2026-11-27T12:00:00Z');
 const resolved45=resolveTarget('https://rateyourmusic.com/charts/top/album/{recent45d}/',ref);
 expect(resolved45).toBe('https://rateyourmusic.com/charts/top/album/2026.10.13-2026.11.27/');
 expect(resolveTarget('https://rateyourmusic.com/charts/top/album/{recent30d}/',ref)).toBe('https://rateyourmusic.com/charts/top/album/2026.10.28-2026.11.27/');
 expect(capturableSource(resolved45)).toBe('rym');
});

it('opens no tabs on a default tick or an alarm left by an old automatic run', async () => {
 expect(DEFAULT_REFRESH).toMatchObject({enabled:false,detailBackfill:false,targets:[]});
 const storage: Record<string, unknown> = {
  server: 'https://relay.example',
  token: 'test-token',
  run: {
   status: 'scheduled', phase: 'charts', manual: false, index: 0,
   queue: ['https://pitchfork.com/reviews/albums/'], results: []
  }
 };
 const createTab = vi.fn();
 let onAlarm: ((alarm: {name: string}) => Promise<void>) | undefined;
 const event = {addListener: vi.fn()};
 const chrome = {
  runtime: {getManifest: () => ({version: 'test'}), onMessage:event, onInstalled:event, onStartup:event},
  action: {onClicked:event},
  storage: {local:{
   get: async (keys: string | string[]) => Object.fromEntries([keys].flat().map(key => [key, storage[key]])),
   set: async (values: object) => Object.assign(storage, values)
  }},
  alarms: {onAlarm:{addListener(listener: typeof onAlarm) {onAlarm = listener;}}},
  tabs: {create:createTab, onRemoved:event, onUpdated:event},
  windows: {onCreated:event, getAll:async () => [{id: 1}]}
 };
 const fetch = vi.fn(async () => Response.json({refresh:{enabled:false,hour:10,targets:[]}}));
 runInNewContext(readFileSync(new URL('../extension/background.js', import.meta.url), 'utf8'), {chrome,fetch});
 await onAlarm!({name:'tick'});
 await onAlarm!({name:'run-step'});
 expect(fetch).toHaveBeenCalledTimes(2);
 expect(createTab).not.toHaveBeenCalled();
 expect(storage.run).toMatchObject({status:'done'});
});

it('builds the same filtered detail queue for the Web panel and paired extension', async () => {
 const t = await setup();
 const store = new Store(t.dir);
 try {
  const headers = { cookie: t.cookie };
  const token = (await t.app.inject({ method: 'POST', url: '/api/extension/token', headers })).json().token;
  const at = new Date().toISOString();
  store.saveAlbums(['direct', 'search-only'].map(id => ({
   id, artist: 'Stars', title: id, releaseDate: at.slice(0, 10), format: 'LP',
   excluded: false, genres: [],
   sources: [{ source: 'listenbrainz', score: null, scale: 0, votes: null, status: 'ok',
    url: 'https://listenbrainz.org/', observedAt: at, collectionMethod: 'server-fetch' }]
  })));
  const cached = store.database.prepare(
   "INSERT INTO catalog_cache(cache_key, status, payload_json, updated_at) VALUES (?, 'ok', ?, ?)"
  );
  const url = 'https://rateyourmusic.com/release/album/stars/direct/';
  cached.run('ext_urls:direct', JSON.stringify({ rymUrl: url }), at);
  cached.run('ext_urls:search-only', JSON.stringify({ aotyUrl: 'https://www.albumoftheyear.org/search/?q=stars' }), at);
  const web = await t.app.inject({ url: '/api/extension', headers });
  const extension = await t.app.inject({ url: '/api/ext/config', headers: { authorization: `Bearer ${token}` } });
  expect(web.statusCode).toBe(200);
  expect(extension.statusCode).toBe(200);
  expect(web.json().weeklyCheckup).toEqual(extension.json().weeklyCheckup);
  expect(extension.json().weeklyCheckup).toMatchObject({
   nearMissCount: 2, detailTargets: [{ source: 'rym', kind: 'detail', albumId: 'direct', url }]
  });
 } finally {
  store.close();
  await t.done();
 }
});

it.each([
 { method: 'PUT', url: '/api/extension/refresh', payload: { enabled: false, hour: 9, targets: [] } },
 { method: 'DELETE', url: '/api/extension/token' }
] as const)('preserves the weekly preview in the response to $method $url', async (request) => {
 const t = await setup();
 try {
  const headers = { cookie: t.cookie };
  const initial = await t.app.inject({ url: '/api/extension', headers });
  expect(initial.statusCode).toBe(200);
  const updated = await t.app.inject({ ...request, headers });
  expect(updated.statusCode).toBe(200);
  // ExtensionPanel replaces its current state with this response.
  expect(updated.json()).toMatchObject({
   weeklyCheckup: expect.objectContaining({ maxPages: 10, targets: expect.any(Array) })
  });
  expect(updated.json().weeklyCheckup).toEqual(initial.json().weeklyCheckup);
  const reloaded = await t.app.inject({ url: '/api/extension', headers });
  expect(reloaded.statusCode).toBe(200);
  expect(updated.json()).toEqual(reloaded.json());
 } finally {
  await t.done();
 }
});
