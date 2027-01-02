import Fastify, { type FastifyReply } from 'fastify';
import cookie from '@fastify/cookie';
import staticFiles from '@fastify/static';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Album, AlbumAiReview, ConnectionStatus, CoreSourceName, ExtensionCaptureResult, Overview, RunMode, Settings, SourceName, SourceStatus } from '../shared/types.js';
import type { CorroborationRunResult, DismissResult, PersonalOverview, RecommendationItem, RecommendationSet, TasteCalibrationResponse } from '../shared/personal.js';
import { AuthService, AUTH_COOKIE_NAME, AUTH_COOKIE_OPTIONS } from './auth.js';
import { AutomationCoordinator } from './automation.js';
import { Store } from './store.js';
import { SourceService } from './sources/index.js';
import { NeteaseClient } from './netease.js';
import { getNeteaseSyncStatus, NeteaseSyncError, syncNeteaseTaste } from './personal/netease-sync.js';
import { Runner } from './runner.js';
import { decide, recoverExpiredObservations, todayInTimezone } from './policy.js';
import { saveCapture, mergeCaptureConflict, dedupeCollaborativeAlbums } from './capture.js';
import { CaptureError, parseCapturedPage } from './sources/charts.js';
import { cleanAlbumTitle, cleanArtistName, cleanEditorialSummary, isLikelyNonAlbumArticle, normalizeGenres } from './sources/normalize.js';
import { parseCustomCapturedPage } from './sources/custom-parser.js';
import { getSourceDefinition } from './sources/registry.js';
import { PatrolService } from './patrol.js';
import { SERVER_FETCH_SOURCES, EXTENSION_ONLY_MESSAGE } from './sources/index.js';
import { browserChartTargets, ExtensionService, EXTENSION_PREFIX, MAX_REFRESH_TARGETS, buildWeeklyCheckup, capturableSource, resolveTarget } from './extension.js';
import { isDirectlyLoadableCover, resolvePublicCover } from './covers.js';
import { buildListenLinks, readListenLinksCacheMap, resolveAlbumListenLinks } from './links.js';
import { DefaultLlmClient, getAiApiKey, getAiSettings, saveAiSettings, type LlmClient } from './ai/client.js';
import { isSameAiEndpoint, normalizeAiBaseUrl } from '../shared/ai-endpoint.js';
import {
  buildMonthlyAiDraft,
  generateAiPlaylistDescription,
  pruneMonthlyPlaylistLocal,
  rankAlbumsForMonthlyCap,
  readLatestMonthlyDraft,
  saveLatestMonthlyDraft
} from './ai/playlist.js';
import { executePlan } from './planner.js';
import { generateAlbumAiReview, purgeSpeculativeAiReviews, readAiReviewsMap, ReviewQueue, sanitizeStoredReviewsAndSnippets } from './ai/reviews.js';
import { maintainWeeklyRecommendations, readLatestPersona } from './ai/curator.js';
import { importPersonalData, listImportBatches } from './personal/imports.js';
import { addManualFavorite, recordAlbumFeedback } from './personal/feedback.js';
import { refreshSimilarArtists } from './personal/similar-artists.js';
import { addAvoidanceOverride, resetTasteLearning } from './personal/learning.js';
import { buildCorroborationQueue, buildTasteProfile, computeAllAlbumFitScores, computeTasteData, readCorroborationDirectUrls, readTasteCalibration } from './personal/profile.js';
import { buildCalibrationAnchors, defaultTasteCalibration, resetTasteCalibration, saveTasteCalibration } from './personal/calibration.js';
import { enrichArtistGenres, listArtistMetadataSummary, saveManualArtistGenres } from './personal/enrichment.js';
import { autoCorroborateAlbums } from './personal/corroborate.js';
import { dismissAlbums, undoDismissal, type Dismissal } from './recommendations/dismiss.js';
import { listRecommendationSets, listUpNext, replaceSeenPicks } from './recommendations/ranker.js';
import { markAlbumsSeen, readSeenBeforeToday } from './recommendations/seen.js';
import { PreviewFinder } from './previews.js';
import { TelegramService } from './telegram/service.js';

const EXTENSION_BODY_LIMIT=8*1024*1024;
const IMPORT_BODY_LIMIT=50*1024*1024;

export function resolveAppEnv():'production'|'staging'{
 const raw=(process.env.LISTEN_BETTER_ENV??'').trim().toLowerCase();
 return raw==='staging'||raw==='test'?'staging':'production';
}

const names:CoreSourceName[]=['aoty','rym','pitchfork'];
const number=(min:number,max:number)=>z.number().finite().min(min).max(max);
const integer=(min:number,max:number)=>number(min,max).int();
const extraSourceSchema=z.object({
 enabled:z.boolean(),
 countTowardSelection:z.boolean().optional(),
 scoreThreshold:number(0,100).optional(),
 negativeThreshold:number(0,100).optional()
});
const settingsSchema=z.object({allowApproximateVotes:z.boolean().optional().default(true),allowSingleSourceAcclaim:z.boolean().optional().default(true),autoSyncPlaylist:z.boolean().optional().default(true),lookbackDays:integer(1,365),minimumAgeDays:integer(0,365),minSources:integer(1,3),thresholds:z.object({aoty:z.object({score:number(0,100),votes:integer(0,100000000),negative:number(0,100)}),rym:z.object({score:number(0,5),votes:integer(0,100000000),negative:number(0,5)}),pitchfork:z.object({score:number(0,10),negative:number(0,10),allowBnm:z.boolean()})}),sources:z.object({aoty:z.boolean(),rym:z.boolean(),pitchfork:z.boolean()}),extraSources:z.record(z.string().min(1).max(80),extraSourceSchema).optional(),schedule:z.object({enabled:z.boolean(),weekday:integer(0,6),hour:integer(0,23),minute:integer(0,59),timezone:z.string().min(1).max(100).refine(v=>{try{new Intl.DateTimeFormat('en',{timeZone:v});return true}catch{return false}})}),playlist:z.object({namePattern:z.string().min(1).max(100).refine(v=>v.includes('YYYY-MM')),descriptionMaxChars:integer(1,1000),aiCurated:z.boolean().optional().default(true),aiDescription:z.boolean().optional().default(true),maxAlbumsPerMonth:integer(1,50).optional().default(12)}),requestDelayMs:integer(6000,3600000).optional().default(6000)});
const source=(value:string):SourceName|null=>names.includes(value as CoreSourceName)||Boolean(getSourceDefinition(value))||/^custom:[a-z0-9.-]+$/i.test(value)?value:null;
export async function createApp(options:{dataDir:string;scheduler?:boolean;sources?:SourceService;netease?:NeteaseClient;ai?:LlmClient;telegramFetch?:typeof fetch;patrolFetch?:typeof fetch;skipPatrolDns?:boolean}) {
 const app=Fastify({logger:false,bodyLimit:32768,trustProxy:process.env.TRUST_PROXY==='true'});
 await app.register(cookie);
 const store=new Store(options.dataDir),auth=new AuthService(store),extension=new ExtensionService(store),sources=options.sources??new SourceService(options.dataDir);
 const aiClient=options.ai??new DefaultLlmClient();
 const reviewQueue=new ReviewQueue();
 const previews=new PreviewFinder(store);
 const cli=resolve('node_modules/.bin/ncm-cli');
 const netease=options.netease??new NeteaseClient(options.dataDir,existsSync(cli)?{executable:cli}:{});
 const runner=new Runner(store,sources,netease,aiClient);
 runner.recoverInterrupted();
 store.recoverHttpLock();
 if(store.getValue('policy-migrated-v2')!=='true'){
  const settings=store.settings();
  const today=todayInTimezone(settings.schedule.timezone);
  const current=store.albums();
  let changed=false;
  const updated=current.map(a=>{
   const next=structuredClone(a);
   if(next.format==='Unknown'&&/\bEP$/i.test(next.title))next.format='EP';
   next.decision=decide(next,settings,today);
   if(next.format!==a.format||JSON.stringify(next.decision)!==JSON.stringify(a.decision))changed=true;
   return next;
  });
  store.transaction(()=>{
   if(changed){store.saveAlbums(updated);store.setValue('latest-preview','');}
   store.setValue('policy-migrated-v2','true');
  });
 }
 if(store.getValue('policy-migrated-v3')!=='true'){
  const migratedSettings:Settings={
   ...store.settings(),
   allowApproximateVotes:true,
   allowSingleSourceAcclaim:true,
   autoSyncPlaylist:true,
   minimumAgeDays:0
  };
  const today=todayInTimezone(migratedSettings.schedule.timezone);
  const updated=store.albums().map(a=>({...structuredClone(a),decision:decide(a,migratedSettings,today)}));
  store.transaction(()=>{
   store.saveSettings(migratedSettings);
   store.saveAlbums(updated);
   store.setValue('latest-preview','');
   store.setValue('policy-migrated-v3','true');
  });
 }
 if(store.getValue('policy-migrated-v4')!=='true'){
  const curSettings=store.settings();
  const migratedSettings:Settings={
   ...curSettings,
   playlist:{
    ...curSettings.playlist,
    aiCurated:curSettings.playlist.aiCurated??true,
    aiDescription:curSettings.playlist.aiDescription??true,
    maxAlbumsPerMonth:curSettings.playlist.maxAlbumsPerMonth??12
   }
  };
  const today=todayInTimezone(migratedSettings.schedule.timezone);
  const updated=store.albums().map(a=>({...structuredClone(a),decision:decide(a,migratedSettings,today)}));
  store.transaction(()=>{
   store.saveSettings(migratedSettings);
   store.saveAlbums(updated);
   store.setValue('latest-preview','');
   store.setValue('policy-migrated-v4','true');
  });
 }
 if(store.getValue('reviews-strict-evidence-v1')!=='true'){
  store.transaction(()=>{
   purgeSpeculativeAiReviews(store);
   store.setValue('reviews-strict-evidence-v1','true');
  });
 }
 if(store.getValue('reviews-format-and-snippets-v1')!=='true'){
  store.transaction(()=>{
   sanitizeStoredReviewsAndSnippets(store);
   store.setValue('reviews-format-and-snippets-v1','true');
  });
 }
 const telegram:TelegramService=new TelegramService({
  store,runner,getExtensionState:()=>extension.state(store.albums()),
  getPatrolHealth:()=>patrol.getHealthSummary(),
  fetchImpl:options.telegramFetch,enablePolling:options.scheduler!==false
 });
 const automation=options.scheduler===false?null:new AutomationCoordinator({
  store,aiClient,reviewQueue,runner,netease,telegram,
  preparePreviews:albums=>previews.prepare(albums),
  refreshSimilarArtists:(isStopped)=>refreshSimilarArtists(store,{fetchImpl:options.patrolFetch,skipDns:options.skipPatrolDns,isStopped})
 });
 const patrol=new PatrolService(store,extension,{
  fetchImpl:options.patrolFetch,skipDns:options.skipPatrolDns,llm:aiClient,automation:automation??undefined,
  onDailyHealthSummary:async(summary)=>{
   try{
    await telegram.notifyPatrolHealth(summary);
   }catch{
    console.error('[telegram] patrol health notification could not be completed');
   }
  }
 });
 if(store.getValue('patrol-server-first-v4')!=='true'){
  store.transaction(()=>{
   const migratedV3=store.getValue('patrol-server-first-v3')==='true';
   patrol.migrateToServerFirstTargets(
    migratedV3||store.getValue('patrol-server-first-v1')==='true'||store.getValue('patrol-server-first-v2')==='true',
    migratedV3
   );
   store.setValue('patrol-server-first-v1','true');
   store.setValue('patrol-server-first-v2','true');
   store.setValue('patrol-server-first-v3','true');
   store.setValue('patrol-server-first-v4','true');
  });
 }
 const recovered=recoverExpiredObservations(store.albums(),store.settings());
 if(recovered.recoveredCount>0){
  store.saveAlbums(recovered.albums);
 }
 // Re-evaluate libraries even if the patrol v3 migration already ran.
 if(store.getValue('policy-independent-clusters-v1')!=='true'){
  store.transaction(()=>{
   const settings=store.settings();
   const today=todayInTimezone(settings.schedule.timezone);
   const albums=store.albums();
   if(albums.length)store.saveAlbums(albums.map(a=>({...a,decision:decide(a,settings,today)})));
   store.setValue('latest-preview','');
   store.setValue('policy-independent-clusters-v1','true');
  });
 }
 if(store.getValue('albums-normalized-clean-v1')!=='true'){
  store.transaction(()=>{
   const existing=store.albums();
   if(existing.length>0){
    const curSettings=store.settings();
    const today=todayInTimezone(curSettings.schedule.timezone);
    const playlistIds=new Set(store.playlists().flatMap(p=>p.albumIds));
    const cleaned=existing
     .filter(a=>{
      const allScoreless=a.sources.length>0&&a.sources.every(s=>s.score===null);
      const isPendingNonAlbum=
       allScoreless&&
       (!a.listeningStatus||a.listeningStatus==='unheard')&&
       !a.excluded&&
       !playlistIds.has(a.id)&&
       a.decision?.status!=='selected'&&
       isLikelyNonAlbumArticle(a.artist,a.title,a.sources[0]?.url);
      return !isPendingNonAlbum;
     })
     .map(a=>{
      const artist=cleanArtistName(a.artist)||a.artist;
      const title=cleanAlbumTitle(a.title)||a.title;
      return {
       ...a,
       artist,
       title,
       genres:normalizeGenres(a.genres,artist,title)
      };
     });
    const deduped=dedupeCollaborativeAlbums(cleaned);
    const evaluated=deduped.albums.map(a=>({...a,decision:decide(a,curSettings,today)}));
    store.saveAlbums(evaluated);
    store.setValue('latest-preview','');
   }
   store.setValue('albums-normalized-clean-v1','true');
  });
 }
 if(store.getValue('albums-same-page-v1')!=='true'){
  store.transaction(()=>{
   const settings=store.settings();
   const today=todayInTimezone(settings.schedule.timezone);
   const {albums,mergedCount}=dedupeCollaborativeAlbums(store.albums());
   if(mergedCount){
    store.saveAlbums(albums.map(a=>({...a,decision:decide(a,settings,today)})));
    store.setValue('latest-preview','');
   }
   store.setValue('albums-same-page-v1','true');
  });
 }
 if(store.getValue('editorial-summary-clean-v1')!=='true'){
  store.transaction(()=>{
   const existing=store.albums();
   let mutated=false;
   for(const a of existing){
    for(const obs of a.sources){
     if(obs.editorialSummary){
      const next=cleanEditorialSummary(obs.editorialSummary,a.artist,a.title);
      if(next&&next!==obs.editorialSummary){obs.editorialSummary=next;mutated=true;}
     }
     if(obs.reviewSnippets?.length){
      obs.reviewSnippets=obs.reviewSnippets.map((sn,idx)=>{
       if(idx!==0||sn.kind!=='critic')return sn;
       const nextText=cleanEditorialSummary(sn.text,a.artist,a.title);
       if(nextText&&nextText!==sn.text){mutated=true;return {...sn,text:nextText};}
       return sn;
      });
     }
    }
   }
   if(mutated)store.saveAlbums(existing);
   store.setValue('editorial-summary-clean-v1','true');
  });
 }
 telegram.setAutomation(automation);
 automation?.bootstrapIfNeeded();
 if(options.scheduler!==false){telegram.start();patrol.start();}
 let connection:ConnectionStatus={configured:store.getValue('netease-configured')==='true',loggedIn:false,message:'尚未检查网易云连接',loginState:'idle'};
 let checkPromise:Promise<ConnectionStatus>|undefined;
 const loginAttempts=new Map<string,{count:number;expires:number}>();
 const coverMisses=new Map<string,number>();
 const coverInFlight=new Map<string,Promise<string|null>>();
 const presentAlbum=(
  album:Album,
  covers:Record<string,string>,
  linksMap?:Map<string,{spotify_url:string|null;youtube_music_url:string|null}>,
  reviewsMap?:Map<string,AlbumAiReview>
 ):Album=>{
  const cover=isDirectlyLoadableCover(album.coverUrl)?album.coverUrl:covers[album.id];
  const copy:Album={...album};
  if(cover)copy.coverUrl=cover;else delete copy.coverUrl;
  copy.listenLinks=buildListenLinks(copy,linksMap?.get(album.id));
  copy.aiReview=reviewsMap?.get(album.id)??null;
  return copy;
 };
 const presentAlbums=():Album[]=>{
  const covers=store.covers();
  const linksMap=readListenLinksCacheMap(store);
  const reviewsMap=readAiReviewsMap(store);
  const seen=readSeenBeforeToday(store),silent=previews.missingIds();
  return store.albums().map(a=>({
   ...presentAlbum(a,covers,linksMap,reviewsMap),
   ...(seen.has(a.id)?{seenBefore:true}:{}),
   ...(silent.has(a.id)?{noPreview:true}:{})
  }));
 };
 // RYM/AOTY status comes from the extension's latest report; the server never fetches them.
 const statuses=():SourceStatus[]=>{
  const seen=new Set<string>(names);
  for(const t of patrol.listTargets())seen.add(t.sourceId);
  for(const k of Object.keys(store.settings().extraSources??{}))seen.add(k);
  return [...seen].map(s=>{
   if(!(SERVER_FETCH_SOURCES as string[]).includes(s)){
    const r=extension.state().reports.find(x=>x.source===s);
    if(!r)return {source:s,status:'unknown',message:getSourceDefinition(s)?.transport==='rss'?'RSS 无人值守巡检（尚未执行）':EXTENSION_ONLY_MESSAGE};
    return {source:s,status:r.state==='ok'?'ok':r.state==='challenge'?'blocked':'error',checkedAt:r.at,message:r.state==='challenge'?`需要验证：请在 Chrome 中打开 ${r.url} 手动完成一次`:`巡检收录：${r.message}`};
   }
   return store.sourceStatuses().find(x=>x.source===s)??{source:s,status:'unknown',message:'尚未检查'};
  });
 };
 const sourceAction=async<T>(reply:FastifyReply,action:()=>Promise<T>)=>{
  const owner=`http-action:${randomUUID()}`;if(!store.acquireLock(owner))return reply.code(409).send({error:'任务或来源操作正在运行，请等待完成后重试'});
  try{return await action();}finally{store.releaseLock(owner);}
 };
 app.addHook('onRequest',async(req,reply)=>{
  const pathname=req.url.split('?')[0]??'';
  if(pathname.startsWith(EXTENSION_PREFIX)){
   // The paired extension authenticates with its bearer token only; session cookies are never accepted here.
   if(!extension.authenticate(req.headers.authorization))return reply.code(401).send({error:'扩展未配对或令牌已失效，请在「听点好的」重新生成配对令牌'});
   return;
  }
  if(!pathname.startsWith('/api/'))return;
  if(req.headers.origin){
   const expected=`${req.protocol}://${req.host}`;
   if(req.headers.origin!==expected)return reply.code(403).send({error:'请求来源不受信任'});
  }
  if(['/api/health','/api/session','/api/setup','/api/login'].includes(pathname))return;
  if(!auth.authenticate(req.cookies[AUTH_COOKIE_NAME]))return reply.code(401).send({error:'请先登录'});
 });
 app.setErrorHandler((error,_req,reply)=>{
  const e=error as {statusCode?:number;message?:string};
  const status=e.statusCode&&e.statusCode>=400&&e.statusCode<500?e.statusCode:500;
  reply.code(status).send({error:status===500?'操作失败，请检查配置和运行记录':e.message??'请求无效'});
 });
 app.get('/api/health',async(_req,reply)=>{
  try{
   store.database.prepare('SELECT 1').get();
  }catch{
   return reply.code(503).send({status:'error',db:false,env:resolveAppEnv()});
  }
  let patrolHealth:ReturnType<PatrolService['getHealthSummary']>|null=null;
  try{
   patrolHealth=patrol.getHealthSummary();
  }catch{
   console.error('[patrol] health summary could not be read');
  }
  return {status:'ok',db:true,env:resolveAppEnv(),uptimeSec:Math.round(process.uptime()),version:'0.1.0',patrol:patrolHealth};
 });
 app.get('/api/session',async(req)=>({authenticated:auth.authenticate(req.cookies[AUTH_COOKIE_NAME]),setupRequired:auth.setupRequired(),env:resolveAppEnv()}));
 const password=z.object({password:z.string().min(12).max(1024)});
 app.post('/api/setup',async(req,reply)=>{const parsed=password.safeParse(req.body);if(!parsed.success)return reply.code(400).send({error:'密码须为 12 至 1024 个字符'});try{const token=auth.setup(parsed.data.password);reply.setCookie(AUTH_COOKIE_NAME,token,{...AUTH_COOKIE_OPTIONS,secure:req.protocol==='https'});return {authenticated:true,setupRequired:false};}catch{return reply.code(409).send({error:'管理员已设置或密码无效'});}});
 app.post('/api/login',async(req,reply)=>{const now=Date.now();for(const [ip,entry] of loginAttempts)if(entry.expires<=now)loginAttempts.delete(ip);const existing=loginAttempts.get(req.ip);if(existing&&existing.count>=10)return reply.code(429).send({error:'登录尝试过多，请五分钟后重试'});const failed=()=>{if(!existing&&loginAttempts.size>=1000)loginAttempts.delete(loginAttempts.keys().next().value!);loginAttempts.set(req.ip,{count:(existing?.count??0)+1,expires:existing?.expires??now+5*60*1000});return reply.code(401).send({error:'密码错误'});};const parsed=password.safeParse(req.body);if(!parsed.success)return failed();try{const token=auth.login(parsed.data.password);loginAttempts.delete(req.ip);reply.setCookie(AUTH_COOKIE_NAME,token,{...AUTH_COOKIE_OPTIONS,secure:req.protocol==='https'});return {authenticated:true,setupRequired:false};}catch{return failed();}});
 app.post('/api/logout',async(req,reply)=>{auth.logout(req.cookies[AUTH_COOKIE_NAME]);reply.clearCookie(AUTH_COOKIE_NAME,{path:'/'});return {authenticated:false};});
 app.get('/api/settings',async()=>store.settings());
 app.put('/api/settings',async(req,reply)=>{const parsed=settingsSchema.safeParse(req.body);if(!parsed.success)return reply.code(400).send({error:'设置无效：请检查分数、时区、月份占位符及采集间隔（至少 6000 毫秒）'});const owner=`http-action:${randomUUID()}`;if(!store.acquireLock(owner))return reply.code(409).send({error:'任务运行中，请完成后再修改规则'});try{store.transaction(()=>{store.saveSettings(parsed.data);const today=todayInTimezone(parsed.data.schedule.timezone);store.saveAlbums(store.albums().map(a=>({...a,decision:decide(a,parsed.data,today)})));store.setValue('latest-preview','');});patrol.reconfigureSchedule();telegram.reconfigureSchedule();automation?.scheduleAfterTasteChange(false);return parsed.data;}finally{store.releaseLock(owner);}});
 app.get('/api/overview',async()=>{const albums=store.albums();const result:Overview={albums:albums.length,selected:albums.filter(a=>a.decision?.status==='selected').length,pending:albums.filter(a=>a.decision?.status==='pending').length,disagreements:albums.filter(a=>a.decision?.status==='disagreement').length,playlists:store.playlists(),lastRun:store.runs()[0]??null,nextRun:patrol.nextRun(),sourceStatuses:statuses(),connection};return result;});
 app.get('/api/albums',async()=>presentAlbums());
 app.get<{Params:{id:string}}>('/api/albums/:id/cover',async(req,reply)=>{
  const album=store.albums().find(a=>a.id===req.params.id);
  if(!album)return reply.code(404).send({error:'专辑不存在'});
  if(isDirectlyLoadableCover(album.coverUrl)){
   reply.header('Cache-Control','private, max-age=86400');
   return reply.redirect(album.coverUrl!,302);
  }
  const cached=store.covers()[album.id];
  if(isDirectlyLoadableCover(cached)){
   reply.header('Cache-Control','private, max-age=86400');
   return reply.redirect(cached!,302);
  }
  const missedAt=coverMisses.get(album.id);
  if(missedAt&&Date.now()-missedAt<3600_000)return reply.code(404).send({error:'暂无可用封面'});
  let pending=coverInFlight.get(album.id);
  if(!pending){
   pending=resolvePublicCover(album.artist,album.title).finally(()=>{coverInFlight.delete(album.id);});
   coverInFlight.set(album.id,pending);
  }
  const resolved=await pending;
  if(!resolved){
   if(coverMisses.size>=1000)coverMisses.delete(coverMisses.keys().next().value!);
   coverMisses.set(album.id,Date.now());
   return reply.code(404).send({error:'暂无可用封面'});
  }
  store.saveCover(album.id,resolved);
  reply.header('Cache-Control','private, max-age=86400');
  return reply.redirect(resolved,302);
 });
 const findPreview=async(id:string,reply:FastifyReply)=>{
  const album=store.albums().find(a=>a.id===id);
  if(!album){reply.code(404);return null;}
  try{
   const preview=await previews.find(album);
   if(!preview)reply.code(404);
   return preview;
  }catch{
   reply.code(502);
   return null;
  }
 };
 app.get<{Params:{id:string}}>('/api/albums/:id/preview',async(req,reply)=>{
  const preview=await findPreview(req.params.id,reply);
  return preview?{track:preview.track}:{error:reply.statusCode===404?'没有找到这张专辑的试听':'暂时连不上试听来源'};
 });
 // A plain address for the audio element, so that playing starts right inside the user's click.
 app.get<{Params:{id:string}}>('/api/albums/:id/preview/audio',async(req,reply)=>{
  const preview=await findPreview(req.params.id,reply);
  return preview?reply.redirect(preview.url,302):{error:'没有试听'};
 });
 app.post('/api/albums/seen',async(req,reply)=>{
  const parsed=z.object({albumIds:z.array(z.string().min(1).max(100)).min(1).max(500)}).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'参数无效'});
  markAlbumsSeen(store,parsed.data.albumIds);
  return {ok:true};
 });
 app.get('/api/captures',async()=>store.captures());
 app.post<{Params:{id:string}}>('/api/captures/:id/merge',async(req,reply)=>{
  const parsed=z.object({url:z.string().url().max(500)}).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'合并参数无效'});
  return sourceAction(reply,async()=>{try{const receipt=mergeCaptureConflict(store,req.params.id,parsed.data.url);automation?.scheduleAfterCapture();return receipt;}catch{return reply.code(404).send({error:'待合并记录不存在或已处理'});}});
 });
 const withAlbumLock=async(reply:FastifyReply,fn:()=>unknown)=>{
  const owner=`http-action:${randomUUID()}`;if(!store.acquireLock(owner))return reply.code(409).send({error:'任务运行中，请完成后再调整专辑'});
  try{return fn();}finally{store.releaseLock(owner);}
 };
 app.post<{Params:{id:string}}>('/api/albums/:id/exclude',async(req,reply)=>{
  const parsed=z.object({excluded:z.boolean()}).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'参数无效'});
  const album=store.setUserAlbumState(req.params.id,{excluded:parsed.data.excluded});
  if(!album)return reply.code(404).send({error:'专辑不存在'});
  automation?.scheduleAfterTasteChange(false);
  return presentAlbum(album,store.covers(),readListenLinksCacheMap(store),readAiReviewsMap(store));
 });
 app.post('/api/albums/batch-exclude',async(req,reply)=>{
  const parsed=z.object({albumIds:z.array(z.string().min(1).max(100)).min(1).max(200),excluded:z.boolean()}).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'批量隐藏参数无效'});
  const {updatedCount}=store.setUserAlbumsExcluded(parsed.data.albumIds,parsed.data.excluded);
  if(updatedCount>0)automation?.scheduleAfterTasteChange(false);
  return {updatedCount,albums:presentAlbums()};
 });
 app.post<{Params:{id:string}}>('/api/albums/:id/status',async(req,reply)=>{
  const parsed=z.object({
   listeningStatus:z.enum(['unheard','saved','listened','liked','disliked','skipped']),
   reaction:z.enum(['liked','neutral','disliked']).optional(),
   reasonTags:z.array(z.enum(['wrong_genre','too_harsh','too_bland','dislike_artist'])).max(4).optional(),
   recommendationSetId:z.string().max(100).optional(),
   slotType:z.enum(['preference','exploration']).optional()
  }).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'听歌状态无效'});
  const album=store.setUserAlbumState(req.params.id,{listeningStatus:parsed.data.listeningStatus},(target)=>{
   recordAlbumFeedback(
    store,
    target,
    parsed.data.listeningStatus,
    parsed.data.reaction,
    'library-ui',
    {
     reasonTags:parsed.data.reasonTags,
     recommendationSetId:parsed.data.recommendationSetId,
     slotType:parsed.data.slotType
    }
   );
   if(parsed.data.reaction==='disliked')store.setValue('latest-preview','');
  });
  if(!album)return reply.code(404).send({error:'专辑不存在'});
  automation?.scheduleAfterTasteChange(false);
  return presentAlbum(album,store.covers(),readListenLinksCacheMap(store),readAiReviewsMap(store));
 });
 const presentRecommendationSet=(set:RecommendationSet):RecommendationSet=>({...set,items:presentRecommendationItems(set.items)});
 const presentRecommendationItems=(items:RecommendationItem[]):RecommendationItem[]=>{
  const covers=store.covers();
  const linksMap=readListenLinksCacheMap(store);
  const reviewsMap=readAiReviewsMap(store);
  const liveAlbums=new Map(store.albums().map(a=>[a.id,a]));
  const playlists=store.playlists();
  const silent=previews.missingIds();
  return items.map(item=>{
    const live=liveAlbums.get(item.album.id);
    const playlistMonth=playlists.find(p=>p.albumIds.includes(item.album.id))?.month;
    const merged:Album=live
     ?{
       ...item.album,
       format:live.format,
       listeningStatus:live.listeningStatus,
       admittedMonth:live.admittedMonth??playlistMonth,
       match:live.match??item.album.match,
       capturedLinks:live.capturedLinks??item.album.capturedLinks,
       sources:live.sources.length?live.sources:item.album.sources
      }
     :playlistMonth?{...item.album,admittedMonth:item.album.admittedMonth??playlistMonth}:item.album;
    return {...item,album:{...presentAlbum(merged,covers,linksMap,reviewsMap),...(silent.has(item.album.id)?{noPreview:true}:{})}};
   });
 };
 const getPersonalOverview=():PersonalOverview=>{
  const covers=store.covers();
  const linksMap=readListenLinksCacheMap(store);
  const reviewsMap=readAiReviewsMap(store);
  const taste=computeTasteData(store);
  const profile=taste.profile;
  const sets=listRecommendationSets(store);
  return {
   calibration:readTasteCalibration(store),
   profile,
   batches:listImportBatches(store),
   recommendations:sets.map(presentRecommendationSet),
   upNext:presentRecommendationItems(listUpNext(store,taste,sets[0])),
   artistMetadata:listArtistMetadataSummary(store),
   corroborationQueue:buildCorroborationQueue(store).map(c=>({...c,album:presentAlbum(c.album,covers,linksMap,reviewsMap)})),
   persona:readLatestPersona(store,profile.revision),
   aiEnabled:getAiSettings(store).enabled,
   neteaseSync:getNeteaseSyncStatus(store),
   fitScores:computeAllAlbumFitScores(store,taste)
  };
 };
 const calibrationVoteSchema=z.object({
  vote:z.enum(['like','dislike','unheard','unsure']),
  scope:z.enum(['artist','sound','both']).optional(),
  votedAt:z.string().max(64).optional(),
  artist:z.string().trim().min(1).max(200),
  title:z.string().trim().min(1).max(200),
  genres:z.array(z.string().trim().min(1).max(80)).max(12).optional(),
  descriptors:z.array(z.string().trim().min(1).max(80)).max(12).optional()
 });
 const calibrationSchema=z.object({
  preferredBuckets:z.array(z.string().trim().min(1).max(60)).max(16).optional(),
  preferredStyles:z.array(z.string().trim().min(1).max(60)).max(48).optional(),
  preferredSonicPoles:z.array(z.string().trim().min(1).max(60)).max(24).optional(),
  hardAvoidances:z.array(z.string().trim().min(1).max(60)).max(16).optional(),
  albumVotes:z.record(z.string().trim().min(1).max(200),calibrationVoteSchema).optional()
 });
 app.get('/api/personal/calibration',async():Promise<TasteCalibrationResponse>=>{
  const saved=readTasteCalibration(store);
  const config=saved??defaultTasteCalibration();
  return {config,anchors:buildCalibrationAnchors(store,saved,store.covers())};
 });
 app.put('/api/personal/calibration',async(req,reply)=>{
  const parsed=calibrationSchema.safeParse(req.body??{});
  if(!parsed.success)return reply.code(400).send({error:'口味校准参数无效'});
  return withAlbumLock(reply,()=>{
   const config=saveTasteCalibration(store,{
    ...parsed.data,
    albumVotes:parsed.data.albumVotes
     ?Object.fromEntries(Object.entries(parsed.data.albumVotes).map(([id,entry])=>[id,{...entry,votedAt:entry.votedAt??new Date().toISOString()}]))
     :undefined
   });
   automation?.scheduleAfterTasteChange(true);
   return {config,anchors:buildCalibrationAnchors(store,config,store.covers()),overview:getPersonalOverview()};
  });
 });
 app.delete('/api/personal/calibration',async(_req,reply)=>{
  return withAlbumLock(reply,()=>{
   const config=resetTasteCalibration(store);
   automation?.scheduleAfterTasteChange(false);
   return {config,anchors:buildCalibrationAnchors(store,null,store.covers()),overview:getPersonalOverview()};
  });
 });
 app.get('/api/personal/overview',async():Promise<PersonalOverview>=>{
  replaceSeenPicks(store);
  const overview=getPersonalOverview();
  if(automation)previews.prepare([...(overview.recommendations[0]?.items??[]),...(overview.upNext??[])].map(({album})=>album));
  return overview;
 });
 app.get('/api/personal/netease/sync-status',async()=>getNeteaseSyncStatus(store));
 app.post('/api/personal/netease/sync',async(_req,reply)=>{
  return sourceAction(reply,async()=>{
   try {
    const sync=await syncNeteaseTaste(store,netease);
    return {sync,overview:getPersonalOverview()};
   } catch(error) {
    if(error instanceof NeteaseSyncError){
     return reply.code(error.statusCode).send({error:error.message,streamWarnings:error.streamWarnings});
    }
    throw error;
   }
  });
 });
 app.post('/api/personal/corroborate',async(_req,reply)=>{
  return sourceAction(reply,async():Promise<CorroborationRunResult>=>{
   const stats=await autoCorroborateAlbums(store);
   const aiCfg=getAiSettings(store);
   if(aiCfg.enabled&&aiCfg.autoReviewSelected&&stats.newlySelectedCount>0){
    reviewQueue.enqueueSelected(store,aiClient);
   }
   return {...stats,overview:getPersonalOverview()};
  });
 });
 app.post('/api/personal/enrich',async(_req,reply)=>{
  return sourceAction(reply,async()=>enrichArtistGenres(store));
 });
 app.post<{Params:{artistNorm:string}}>('/api/personal/artists/:artistNorm/genres',async(req,reply)=>{
  const parsed=z.object({artistName:z.string().trim().min(1).max(200),genres:z.array(z.string().trim().min(1).max(60)).min(1).max(20)}).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'请填写有效的艺人名和至少一个流派标签'});
  return withAlbumLock(reply,()=>{
   try{
    saveManualArtistGenres(store,{artistNorm:req.params.artistNorm,artistName:parsed.data.artistName,genres:parsed.data.genres});
    automation?.scheduleAfterTasteChange(false);
    return {profile:buildTasteProfile(store),artistMetadata:listArtistMetadataSummary(store)};
   }catch(e){
    return reply.code(400).send({error:e instanceof Error?e.message:'保存流派失败'});
   }
  });
 });
 const importSchema=z.object({
  source:z.enum(['netease','spotify','youtube_music','rym_export','generic']),
  accountAlias:z.string().max(64).optional(),
  fileName:z.string().min(1).max(200),
  content:z.string().min(1).max(IMPORT_BODY_LIMIT)
 });
 app.post('/api/personal/imports',{bodyLimit:IMPORT_BODY_LIMIT},async(req,reply)=>{
  const parsed=importSchema.safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'导入请求参数或文件大小超出限制'});
  return sourceAction(reply,async()=>{
   try{
    const batch=importPersonalData(store,parsed.data);
    automation?.scheduleAfterTasteChange(true);
    return {batch,profile:buildTasteProfile(store)};
   }catch(e){
    return reply.code(400).send({error:e instanceof Error?e.message:'导入解析失败'});
   }
  });
 });
 app.post('/api/personal/favorites',async(req,reply)=>{
  const parsed=z.object({artist:z.string().trim().min(1).max(200),title:z.string().trim().max(200).optional(),genres:z.array(z.string().trim().min(1).max(60)).max(20).optional()}).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'请填写有效的艺人或专辑名称'});
  return withAlbumLock(reply,()=>{
   addManualFavorite(store,parsed.data);
   automation?.scheduleAfterTasteChange(true);
   return {profile:buildTasteProfile(store)};
  });
 });
 app.post('/api/personal/learning/reset',async(_req,reply)=>{
  return withAlbumLock(reply,()=>{
   resetTasteLearning(store);
   automation?.scheduleAfterTasteChange(false);
   return {profile:buildTasteProfile(store)};
  });
 });
 app.delete<{Params:{kind:string;normKey:string}}>('/api/personal/avoidances/:kind/:normKey',async(req,reply)=>{
  const kindParsed=z.enum(['genre','descriptor','artist']).safeParse(req.params.kind);
  const normKey=req.params.normKey?.trim();
  if(!kindParsed.success||!normKey)return reply.code(400).send({error:'避雷标签参数无效'});
  return withAlbumLock(reply,()=>{
   addAvoidanceOverride(store,kindParsed.data,normKey);
   automation?.scheduleAfterTasteChange(false);
   return {profile:buildTasteProfile(store)};
  });
 });
 app.get('/api/recommendations',async()=>listRecommendationSets(store).map(presentRecommendationSet));
 app.post('/api/recommendations/generate',async(req,reply)=>{
  const parsed=z.object({preferenceSlots:integer(0,7).optional(),explorationSlots:integer(0,3).optional()}).safeParse(req.body??{});
  if(!parsed.success)return reply.code(400).send({error:'推荐数量参数无效'});
  const generated=await maintainWeeklyRecommendations(store,{...parsed.data,forceRegenerate:true},aiClient);
  return presentRecommendationSet(generated);
 });
 const presentDismissal=({changed,set,upNext,undoToken}:Dismissal):DismissResult=>{
  if(changed.length)automation?.scheduleAfterTasteChange(false);
  const covers=store.covers(),linksMap=readListenLinksCacheMap(store),reviewsMap=readAiReviewsMap(store);
  return {recommendation:set&&presentRecommendationSet(set),upNext:presentRecommendationItems(upNext),albums:changed.map(a=>presentAlbum(a,covers,linksMap,reviewsMap)),...(undoToken?{undoToken}:{})};
 };
 app.post('/api/recommendations/dismiss',async(req,reply)=>{
  const parsed=z.object({albumIds:z.array(z.string().min(1).max(100)).min(1).max(500),reason:z.enum(['not_interested','new_page'])}).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'要换掉的专辑参数无效'});
  return presentDismissal(dismissAlbums(store,parsed.data.albumIds,parsed.data.reason));
 });
 app.post('/api/recommendations/dismiss/undo',async(req,reply)=>{
  const parsed=z.object({undoToken:z.string().min(1).max(100)}).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'撤销参数无效'});
  const undone=undoDismissal(store,parsed.data.undoToken);
  if(!undone)return reply.code(409).send({error:'只能撤销最近一次操作；更早的可以在「已隐藏」里恢复'});
  return presentDismissal(undone);
 });
 app.get('/api/ai',async()=>({settings:getAiSettings(store)}));
 const aiSettingsSchema=z.object({
  enabled:z.boolean(),
  provider:z.enum(['ollama','gemini','openai_compatible']),
  baseUrl:z.string().trim().min(1).max(500),
  model:z.string().trim().min(1).max(120),
  autoReviewSelected:z.boolean().optional().default(true),
  timeoutMs:integer(5000,180000).optional().default(45000),
  apiKey:z.string().max(1024).optional(),
  clearApiKey:z.boolean().optional()
 });
 app.put('/api/ai',async(req,reply)=>{
  const parsed=aiSettingsSchema.safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'AI 配置无效：请检查模型服务地址、模型名称与超时时间（5000–180000ms）'});
  try{
   const settings=saveAiSettings(store,parsed.data);
   return {settings};
  }catch(e){
   return reply.code(400).send({error:e instanceof Error?e.message:'AI 配置保存失败'});
  }
 });
 app.post('/api/ai/check',async(req,reply)=>{
  const draftSchema=z.object({
   provider:z.enum(['ollama','gemini','openai_compatible']).optional(),
   baseUrl:z.string().trim().min(1).max(500).optional(),
   model:z.string().trim().min(1).max(120).optional(),
   apiKey:z.string().max(1024).optional(),
   clearApiKey:z.boolean().optional()
  });
  const parsed=draftSchema.safeParse(req.body??{});
  if(!parsed.success)return reply.code(400).send({error:'模型连接测试参数无效'});
  const saved=getAiSettings(store);
  try{
   const provider=parsed.data.provider??saved.provider;
   const baseUrl=parsed.data.baseUrl?normalizeAiBaseUrl(parsed.data.baseUrl,provider):saved.baseUrl;
   const model=parsed.data.model??saved.model;
   const draft={...saved,provider,baseUrl,model};
   const savedKey=isSameAiEndpoint(saved,draft)?getAiApiKey(store):null;
   const apiKey=parsed.data.clearApiKey?null:parsed.data.apiKey?.trim()||savedKey;
   return await aiClient.checkConnection({...draft,hasApiKey:Boolean(apiKey)},apiKey);
  }catch(e){
   return reply.code(400).send({error:e instanceof Error?e.message:'模型地址无效'});
  }
 });
 app.post<{Params:{id:string}}>('/api/albums/:id/review',async(req,reply)=>{
  const parsed=z.object({force:z.boolean().optional()}).safeParse(req.body??{});
  if(!parsed.success)return reply.code(400).send({error:'请求参数无效'});
  const album=store.albums().find(a=>a.id===req.params.id);
  if(!album)return reply.code(404).send({error:'专辑不存在'});
  try{
   const review=await generateAlbumAiReview(store,album,aiClient,{force:parsed.data.force});
   return {review,album:presentAlbum(album,store.covers(),readListenLinksCacheMap(store),readAiReviewsMap(store))};
  }catch(e){
   const message=e instanceof Error?e.message:'AI 评论生成失败';
   return reply.code(/启用并配置|暂无原页乐评/.test(message)?400:502).send({error:message});
  }
 });
 app.post('/api/ai/reviews/generate-selected',async(_req,reply)=>{
  if(!getAiSettings(store).enabled)return reply.code(400).send({error:'请先启用并保存 AI 策展引擎配置'});
  return reviewQueue.enqueueSelected(store,aiClient);
 });
 app.post<{Params:{id:string}}>('/api/albums/:id/resolve-links',async(req,reply)=>{
  const album=store.albums().find(a=>a.id===req.params.id);
  if(!album)return reply.code(404).send({error:'专辑不存在'});
  await resolveAlbumListenLinks(store,album);
  let latestAlbum=album;
  if(connection.loggedIn&&!album.match){
   try{
    const matched=await netease.match(album, store.settings().lookbackDays);
    if(matched){
     const owner=`http-action:${randomUUID()}`;
     if(store.acquireLock(owner)){
      try{
       const current=store.albums();
       const target=current.find(a=>a.id===album.id);
       if(target&&!target.match){
        target.match=matched;
        store.saveAlbums(current);
        latestAlbum=target;
       }
      }finally{store.releaseLock(owner);}
     }
    }
   }catch{
    // Ignore transient NetEase lookup error when resolving public links.
   }
  }
  return presentAlbum(latestAlbum,store.covers(),readListenLinksCacheMap(store),readAiReviewsMap(store));
 });
 app.post<{Params:{id:string}}>('/api/albums/:id/format',async(req,reply)=>{
  const parsed=z.object({format:z.enum(['LP','EP','Reissue','Unknown'])}).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'专辑格式无效'});
  const album=store.setUserAlbumState(req.params.id,{format:parsed.data.format});
  if(!album)return reply.code(404).send({error:'专辑不存在'});
  automation?.scheduleAfterCapture(2000);
  return presentAlbum(album,store.covers(),readListenLinksCacheMap(store),readAiReviewsMap(store));
 });
 app.get('/api/runs',async()=>store.runs());
 // Administrator side of the Chrome extension: pairing and scheduled refresh settings.
 const priorityAlbumIds=():Set<string>=>new Set((listRecommendationSets(store,1)[0]?.items??[]).map(item=>item.album.id));
 const weeklyCheckup = (albums: ReturnType<Store['albums']>) => {
  const now = new Date();
  const directUrlMap = readCorroborationDirectUrls(store);
  return buildWeeklyCheckup({
   albums, now, directUrlMap, settings: store.settings(), reports: extension.state().reports,
   corroborationItems: buildCorroborationQueue(store, now, albums.length, directUrlMap),
   isRecent: url => extension.recentlyCaptured(url, now.getTime())
  });
 };
 const getAdminExtensionState = () => {
  const albums=store.albums();
  return extension.state(albums,priorityAlbumIds(),weeklyCheckup(albums));
 };
 app.get('/api/extension',async()=>getAdminExtensionState());
 app.post('/api/extension/token',async()=>({token:extension.issueToken()}));
 app.delete('/api/extension/token',async()=>{extension.revoke();return getAdminExtensionState();});
 const refreshSchema=z.object({enabled:z.boolean(),hour:integer(0,23),targets:z.array(z.string().trim().min(1).max(300)).max(MAX_REFRESH_TARGETS),detailBackfill:z.boolean().optional(),detailBatchSize:integer(1,6).optional()});
 app.put('/api/extension/refresh',async(req,reply)=>{
  const parsed=refreshSchema.safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:`定时刷新设置无效：时间为 0–23 点，最多 ${MAX_REFRESH_TARGETS} 个页面`});
  const customOrigins=patrol.getCustomExtensionOrigins();
  const invalid=parsed.data.targets.find(t=>capturableSource(resolveTarget(t),customOrigins)===null);
  if(invalid)return reply.code(400).send({error:`不支持的页面：${invalid}。请先在「巡检页面配置」注册自定义域名或使用受支持的内置音乐站点`});
  const {enabled,targets}=parsed.data;
  const refresh={...parsed.data,targets:enabled&&!targets.length?browserChartTargets(store.settings()):targets};
  extension.saveRefresh(refresh);
  patrol.syncFromExtensionTargets(refresh.targets);
  return getAdminExtensionState();
 });
 // Extension side (bearer token, see onRequest hook).
 app.get('/api/ext/config',async(req)=>{
  const version=req.headers['x-listen-better-extension']??req.headers['x-album-relay-extension'];
  extension.seen(typeof version==='string'?version:undefined);
  const albums=store.albums();
  return extension.config(albums,{customOrigins:patrol.getCustomExtensionOrigins(),priorityAlbumIds:priorityAlbumIds(),weeklyCheckup:weeklyCheckup(albums),relayTargets:patrol.getBrowserRelayUrls()});
 });
 const extensionPage=z.object({url:z.string().url().max(2000),html:z.string().min(1).max(EXTENSION_BODY_LIMIT)});
 app.post('/api/ext/capture',{bodyLimit:EXTENSION_BODY_LIMIT},async(req,reply)=>{
  const parsed=extensionPage.safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'页面内容无效'});
  const {url,html}=parsed.data;
  const customOrigins=patrol.getCustomExtensionOrigins();
  const matchedTarget=patrol.findTargetForUrl(url);
  const name=capturableSource(url,customOrigins);
  if(!name)return reply.code(400).send({error:'页面不属于受支持的榜单、专辑页或已注册巡检页'});
  const key=url.split('#')[0]!;
  if(extension.recentlyCaptured(key))return {status:'skipped',reason:'recent'} satisfies ExtensionCaptureResult;
  const at=new Date().toISOString();
  return sourceAction(reply,async()=>{
   try{
    const parserMode=matchedTarget?.parserMode;
    const capture=getSourceDefinition(name)?.transport==='server'&&(!parserMode||parserMode==='builtin')
     ?parseCapturedPage(name,html,url)
     :await parseCustomCapturedPage(html,url,{sourceId:name,parserMode,selectorConfig:matchedTarget?.selectorConfig,store,llm:aiClient});
    const receipt=saveCapture(store,capture);
    extension.markCaptured(key);
    const msg=`收录 ${receipt.albums.length} 条评分证据，新增 ${receipt.added}、更新 ${receipt.updated}`;
    extension.report({source:name,state:'ok',message:msg,url:receipt.pageUrl,at});
    // Sites may add their own address parameters; the receipt holds the cleaned page address.
    if(!patrol.recordCaptureResult(url,'ok',msg))patrol.recordCaptureResult(receipt.pageUrl,'ok',msg);
    if(automation){
     automation.scheduleAfterCapture();
    }else{
     const aiCfg=getAiSettings(store);
     if(aiCfg.enabled&&aiCfg.autoReviewSelected)reviewQueue.enqueueSelected(store,aiClient);
    }
    return {status:'captured',receipt} satisfies ExtensionCaptureResult;
   }catch(e){
    const message=e instanceof CaptureError?e.message:'页面解析失败';
    const rep={source:name,state:/验证/.test(message)?'challenge' as const:'error' as const,message,url:key,at};
    extension.report(rep);
    patrol.recordCaptureResult(key,rep.state,message);
    if(rep.state==='challenge')void telegram.notifyChallenge(rep);
    return reply.code(422).send({error:message});
   }
  });
 });
 const reportSchema=z.object({source:z.string().trim().min(1).max(80),state:z.enum(['challenge','error']),message:z.string().trim().min(1).max(300),url:z.string().url().max(2000)});
 app.post('/api/ext/report',async(req,reply)=>{
  const parsed=reportSchema.safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'报告无效'});
  const rep={...parsed.data,at:new Date().toISOString()};
  extension.report(rep);
  patrol.recordCaptureResult(rep.url,rep.state,rep.message);
  if(rep.state==='challenge')void telegram.notifyChallenge(rep);
  return {ok:true};
 });
 const selectorSchema=z.object({
  itemSelector:z.string().trim().min(1).max(200),
  titleSelector:z.string().trim().min(1).max(200),
  artistSelector:z.string().trim().max(200).optional(),
  scoreSelector:z.string().trim().max(200).optional(),
  linkSelector:z.string().trim().max(200).optional(),
  summarySelector:z.string().trim().max(200).optional()
 });
 const patrolTargetSchema=z.object({
  id:z.string().trim().max(80).optional(),
  label:z.string().trim().min(1).max(120),
  url:z.string().trim().min(1).max(500),
  sourceId:z.string().trim().max(80).optional(),
  transport:z.enum(['extension','rss','server']),
  enabled:z.boolean().optional().default(true),
  cadence:z.enum(['daily','weekly']).optional().default('daily'),
  parserMode:z.enum(['builtin','rss','selector','ai_extract']).optional(),
  selectorConfig:selectorSchema.optional()
 });
 app.get('/api/patrol/targets',async()=>({targets:patrol.listTargets(),presets:patrol.getPresets()}));
 app.post('/api/patrol/targets',async(req,reply)=>{
  const parsed=patrolTargetSchema.safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'巡检页面参数无效'});
  try{
   const target=await patrol.upsertTarget(parsed.data);
   return {target,targets:patrol.listTargets(),extension:extension.state(store.albums(),priorityAlbumIds())};
  }catch(e){
   return reply.code(400).send({error:e instanceof Error?e.message:'添加巡检页面失败'});
  }
 });
 app.put<{Params:{id:string}}>('/api/patrol/targets/:id',async(req,reply)=>{
  const parsed=patrolTargetSchema.safeParse({...((req.body as Record<string,unknown>)??{}),id:req.params.id});
  if(!parsed.success)return reply.code(400).send({error:'巡检页面更新参数无效'});
  try{
   const target=await patrol.upsertTarget(parsed.data);
   return {target,targets:patrol.listTargets(),extension:extension.state(store.albums(),priorityAlbumIds())};
  }catch(e){
   return reply.code(400).send({error:e instanceof Error?e.message:'更新巡检页面失败'});
  }
 });
 app.delete<{Params:{id:string}}>('/api/patrol/targets/:id',async(req)=>({
  targets:patrol.deleteTarget(req.params.id),
  extension:extension.state(store.albums(),priorityAlbumIds())
 }));
 app.post('/api/patrol/run',async(req,reply)=>{
  const parsed=z.object({targetId:z.string().trim().min(1).max(80).optional(),includeRss:z.boolean().optional()}).safeParse(req.body??{});
  if(!parsed.success)return reply.code(400).send({error:'服务端巡检参数无效'});
  return sourceAction(reply,async()=>patrol.runServerPatrol(parsed.data));
 });
 app.post('/api/patrol/rss/run',async(req,reply)=>{
  const parsed=z.object({targetId:z.string().trim().max(80).optional()}).safeParse(req.body??{});
  if(!parsed.success)return reply.code(400).send({error:'RSS 巡检参数无效'});
  return sourceAction(reply,async()=>patrol.runRssPatrol({targetId:parsed.data.targetId}));
 });
 app.post('/api/patrol/test',{bodyLimit:EXTENSION_BODY_LIMIT},async(req,reply)=>{
  const parsed=z.object({
   url:z.string().trim().min(1).max(500),
   transport:z.enum(['extension','rss','server']),
   sourceId:z.string().trim().max(80).optional(),
   parserMode:z.enum(['builtin','rss','selector','ai_extract']).optional(),
   selectorConfig:selectorSchema.optional(),
   html:z.string().max(EXTENSION_BODY_LIMIT).optional()
  }).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'试抓预览参数无效'});
  try{
   return await patrol.testParseTarget(parsed.data);
  }catch(e){
   return reply.code(400).send({error:e instanceof Error?e.message:'试抓预览失败'});
  }
 });
 app.get<{Params:{id:string}}>('/api/runs/:id',async(req,reply)=>store.runs().find(r=>r.id===req.params.id)??reply.code(404).send({error:'运行记录不存在'}));
 app.post('/api/runs',async(req,reply)=>{
  const parsed=z.object({
   mode:z.enum(['refresh','preview','library_preview','sync','auto_sync']),
   selection:z.object({
    recommendationSetId:z.string().max(100).optional(),
    albumIds:z.array(z.string().min(1).max(100)).min(1).max(50),
    description:z.string().max(1000).optional(),
    replacePlaylist:z.boolean().optional()
   }).optional()
  }).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'任务类型或入选专辑参数无效'});
  if(parsed.data.selection&&parsed.data.mode!=='library_preview'&&parsed.data.mode!=='auto_sync')return reply.code(400).send({error:'仅预览或自动同步支持指定入选专辑列表'});
  try{return runner.start(parsed.data.mode as RunMode,parsed.data.selection);}catch(e){return reply.code(409).send({error:e instanceof Error?e.message:'无法启动任务'});}
 });
 app.post('/api/automation/run',async()=>{automation?.triggerNow();return {ok:true};});
 const getCurrentMonthlyDraft=async()=>{
  const currentMonth=todayInTimezone(store.settings().schedule.timezone).slice(0,7);
  const existingDraft=readLatestMonthlyDraft(store);
  if(existingDraft&&existingDraft.month===currentMonth)return existingDraft;
  return buildMonthlyAiDraft(store,aiClient);
 };
 app.get('/api/playlists',async()=>store.playlists());
 app.get('/api/playlists/draft',async()=>({draft:readLatestMonthlyDraft(store)}));
 app.post('/api/playlists/preview-ai',async()=>{const draft=await buildMonthlyAiDraft(store,aiClient);return {draft};});
 app.put('/api/playlists/draft',async(req,reply)=>{
  const parsed=z.object({
   admittedIds:z.array(z.string().min(1).max(100)).max(50),
   description:z.string().trim().min(1).max(1000)
  }).safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'月度方案参数无效'});
  const submittedIds=[...new Set(parsed.data.admittedIds)];
  const current=await getCurrentMonthlyDraft();
  const settings=store.settings();
  const maxAlbums=settings.playlist.maxAlbumsPerMonth??12;
  const playlist=store.playlists().find(p=>p.month===current.month);
  const albumList=store.albums();
  const allAlbums=new Map(albumList.map(a=>[a.id,a]));
  const retainedIds=new Set(playlist?.albumIds??[]);
  for(const alb of albumList){
   if(alb.admittedMonth===current.month)retainedIds.add(alb.id);
  }
  const newlyAdmittedIds=submittedIds.filter(id=>allAlbums.has(id)&&!retainedIds.has(id));
  if(newlyAdmittedIds.length>0&&retainedIds.size+newlyAdmittedIds.length>maxAlbums){
   return reply.code(400).send({error:`本月歌单最多收录 ${maxAlbums} 张专辑`});
  }
  const orderedRetainedIds=[
   ...submittedIds.filter(id=>retainedIds.has(id)),
   ...[...retainedIds].filter(id=>!submittedIds.includes(id))
  ];
  const finalAdmittedIds=[...orderedRetainedIds,...newlyAdmittedIds];
  const finalAdmittedSet=new Set(finalAdmittedIds);
  const fitScores=computeAllAlbumFitScores(store);
  const existingItemMap=new Map<string,{reason:string}>();
  for(const item of [...current.admitted,...current.held]){
   existingItemMap.set(item.albumId,{reason:item.reason});
  }
  const nextAdmitted=finalAdmittedIds
   .map(id=>{
    const alb=allAlbums.get(id);
    if(!alb)return null;
    const isRetained=retainedIds.has(id);
    return {
     albumId:alb.id,
     artist:alb.artist,
     title:alb.title,
     decision:(isRetained?'retained':'admit') as 'retained'|'admit',
     reason:existingItemMap.get(id)?.reason||(isRetained?'本月歌单已保留收录':'手动调入本月方案'),
     ...(fitScores[alb.id]?{fitScore:fitScores[alb.id]!.score}:{}),
     matchedOnNetease:Boolean(alb.match?.tracks.length)
    };
   })
   .filter((x):x is NonNullable<typeof x>=>Boolean(x));
  const nextHeld=[...current.admitted,...current.held]
   .filter((item,idx,arr)=>!finalAdmittedSet.has(item.albumId)&&arr.findIndex(x=>x.albumId===item.albumId)===idx)
   .map(item=>({
    albumId:item.albumId,
    artist:item.artist,
    title:item.title,
    decision:'hold' as const,
    reason:item.decision==='hold'?item.reason:'手动移至暂缓池',
    ...(fitScores[item.albumId]?{fitScore:fitScores[item.albumId]!.score}:item.fitScore!==undefined?{fitScore:item.fitScore}:{}),
    matchedOnNetease:Boolean(allAlbums.get(item.albumId)?.match?.tracks.length)
   }));
  const updatedDraft={
   ...current,
   description:parsed.data.description,
   maxAlbums,
   overLimitCount:Math.max(0,nextAdmitted.length-maxAlbums),
   manualOverrides:true,
   admitted:nextAdmitted,
   held:nextHeld,
   generatedAt:new Date().toISOString()
  };
  saveLatestMonthlyDraft(store,updatedDraft);
  return {draft:updatedDraft};
 });
 app.post('/api/playlists/draft/rewrite-description',async(req,reply)=>{
  const parsed=z.object({albumIds:z.array(z.string().min(1).max(100)).max(50).optional()}).safeParse(req.body??{});
  if(!parsed.success)return reply.code(400).send({error:'参数无效'});
  const current=await getCurrentMonthlyDraft();
  const settings=store.settings();
  const targetIds=parsed.data.albumIds??current.admitted.map(x=>x.albumId);
  const albumMap=new Map(store.albums().map(a=>[a.id,a]));
  const targetAlbums=targetIds.map(id=>albumMap.get(id)).filter((a):a is Album=>Boolean(a));
  const description=await generateAiPlaylistDescription(store,current.month,current.playlistName,targetAlbums,settings.playlist.descriptionMaxChars,aiClient);
  const updated={...current,description,generatedAt:new Date().toISOString()};
  saveLatestMonthlyDraft(store,updated);
  return {draft:updated};
 });
 app.post('/api/playlists/draft/sync',async(req,reply)=>{
  const parsed=z.object({
   admittedIds:z.array(z.string().min(1).max(100)).max(50).optional(),
   description:z.string().trim().min(1).max(1000).optional()
  }).safeParse(req.body??{});
  if(!parsed.success)return reply.code(400).send({error:'同步方案参数无效'});
  const current=await getCurrentMonthlyDraft();
  const uniqueAdmittedIds=[...new Set(parsed.data.admittedIds??current.admitted.map(x=>x.albumId))];
  const description=parsed.data.description??current.description;
  const settings=store.settings();
  const maxAlbums=settings.playlist.maxAlbumsPerMonth??12;
  const syncMonth=current.month;
  const playlists=store.playlists();
  const retainedIds=new Set(playlists.find(p=>p.month===syncMonth)?.albumIds??[]);
  const albums=store.albums();
  const albumMap=new Map(albums.map(a=>[a.id,a]));
  for(const album of albums){
   if(album.admittedMonth===syncMonth)retainedIds.add(album.id);
  }
  const newlyAdmittedIds=uniqueAdmittedIds.filter(id=>{
   const a=albumMap.get(id);
   return a&&!retainedIds.has(id)&&!a.admittedMonth;
  });
  if(newlyAdmittedIds.length>0&&retainedIds.size+newlyAdmittedIds.length>maxAlbums){
   return reply.code(400).send({error:`本月歌单最多收录 ${maxAlbums} 张专辑`});
  }
  if(newlyAdmittedIds.length>0){
   try{
    const run=runner.start('auto_sync',{albumIds:newlyAdmittedIds,description});
    return {mode:'run',run};
   }catch(e){
    return reply.code(409).send({error:e instanceof Error?e.message:'无法启动同步任务'});
   }
  }
  const playlist=playlists.find(p=>p.month===current.month);
  if(playlist&&description){
   return sourceAction(reply,async()=>{
    try{
     await netease.describe(playlist.id,description);
     const nextPlaylist={...playlist,description,updatedAt:new Date().toISOString()};
     store.savePlaylist(nextPlaylist);
     saveLatestMonthlyDraft(store,{...current,description,generatedAt:new Date().toISOString()});
     return {mode:'description_updated',playlist:nextPlaylist};
    }catch(e){
     return reply.code(400).send({error:e instanceof Error?e.message:'更新网易云歌单简介失败，请检查登录状态'});
    }
   });
  }
  return reply.code(400).send({error:'当前方案没有新增可同步的专辑'});
 });
 app.post<{Params:{month:string}}>('/api/playlists/:month/prune',async(req,reply)=>{
  const month=req.params.month;
  const parsed=z.object({
   keepAlbumIds:z.array(z.string().min(1).max(100)).min(1).max(50).optional(),
   targetCount:integer(1,50).optional(),
   syncMode:z.enum(['local_only','sync_netease','recreate_netease']).optional().default('recreate_netease')
  }).safeParse(req.body??{});
  if(!parsed.success)return reply.code(400).send({error:'精简参数无效'});
  const existingPlaylist=store.playlists().find(p=>p.month===month);
  if(!existingPlaylist)return reply.code(404).send({error:`未找到 ${month} 月度歌单`});
  return sourceAction(reply,async()=>{
   const settings=store.settings();
   const { albums: allAlbums, userStateSeq: startUserStateSeq } = store.snapshotAlbums();
   const startSnapshot = structuredClone(allAlbums);
   const fitScores=computeAllAlbumFitScores(store);
   const currentSet=new Set(existingPlaylist.albumIds);
   const monthAlbums=allAlbums.filter(a=>currentSet.has(a.id)||a.admittedMonth===month);
   const targetCount=parsed.data.targetCount??(settings.playlist.maxAlbumsPerMonth??12);
   const keepAlbumIds=parsed.data.keepAlbumIds?.length
    ? parsed.data.keepAlbumIds.filter(id=>monthAlbums.some(a=>a.id===id))
    : rankAlbumsForMonthlyCap(store,monthAlbums,fitScores).slice(0,targetCount).map(a=>a.id);
   if(!keepAlbumIds.length)return reply.code(400).send({error:'至少需保留 1 张专辑'});
   const keepSet=new Set(keepAlbumIds);
   const keptAlbums=allAlbums
    .filter(a=>keepSet.has(a.id))
    .sort((a,b)=>(fitScores[b.id]?.score??0)-(fitScores[a.id]?.score??0));
   const description=await generateAiPlaylistDescription(store,month,existingPlaylist.name,keptAlbums,settings.playlist.descriptionMaxChars,aiClient);
   if(parsed.data.syncMode==='local_only'){
    const local=pruneMonthlyPlaylistLocal(store,month,keepAlbumIds,description);
    return {playlist:local.playlist,removedIds:local.removedIds,modeUsed:'local_only'};
   }
   for(const alb of keptAlbums){
    if(!alb.match?.tracks.length){
     try{alb.match=await netease.match(alb,settings.lookbackDays);}catch{alb.match=null;}
    }
   }
   store.saveAlbumsPreservingUserState(allAlbums, startSnapshot, { startUserStateSeq });
   const matchedKept=keptAlbums.filter(a=>Boolean(a.match?.tracks.length));
   if(!matchedKept.length)return reply.code(400).send({error:'保留专辑在网易云暂无完整曲目匹配，未改动远端歌单'});
   const clientObj=netease as unknown as {
    tracks:(id:string)=>Promise<import('../shared/types.js').Track[]>;
    create:(name:string)=>Promise<{id:string;originalId:number}>;
    add:(id:string,ids:string[])=>Promise<void>;
    remove?:(id:string,ids:string[])=>Promise<void>;
    reorder:(id:string,ids:string[])=>Promise<void>;
    describe:(id:string,desc:string)=>Promise<void>;
    details:(id:string)=>Promise<{name:string;describe:string;trackCount:number}>;
   };
   const useInPlace=parsed.data.syncMode==='sync_netease'&&typeof clientObj.remove==='function';
   const removedAlbums=monthAlbums.filter(a=>!keepSet.has(a.id));
   const removeTrackIds=useInPlace?removedAlbums.flatMap(a=>a.match?.tracks.map(t=>t.id)??[]):undefined;
   const preview={
    descriptionMaxChars:settings.playlist.descriptionMaxChars,
    description,
    month,
    playlistName:existingPlaylist.name,
    albums:matchedKept,
    trackCount:new Set(matchedKept.flatMap(a=>a.match?.tracks.map(t=>t.id)??[])).size,
    existingPlaylist:useInPlace?existingPlaylist:null,
    warnings:[],
    replacePlaylist:!useInPlace,
    ...(removeTrackIds?.length?{removeTrackIds}:{})
   };
   let synced:import('../shared/types.js').Playlist|null=null;
   try{
    synced=await executePlan(preview,clientObj,p=>{store.savePlaylist(p);},()=>{});
   }catch(e){
    return reply.code(400).send({error:e instanceof Error?e.message:'网易云歌单精简同步失败，请检查登录状态'});
   }
   if(!synced)return reply.code(500).send({error:'精简同步未返回有效歌单'});
   const local=pruneMonthlyPlaylistLocal(store,month,matchedKept.map(a=>a.id),synced.description??description);
   const finalPlaylist={...synced,albumIds:local.playlist.albumIds,trackCount:synced.trackCount};
   store.savePlaylist(finalPlaylist);
   return {
    playlist:finalPlaylist,
    previousPlaylistUrl:useInPlace?undefined:existingPlaylist.url,
    removedIds:local.removedIds,
    modeUsed:useInPlace?'sync_netease':'recreate_netease'
   };
  });
 });
 app.get('/api/connection',async()=>connection);
 app.post('/api/connection/configure',async(req,reply)=>{const parsed=z.object({appId:z.string().min(1).max(256),privateKey:z.string().min(1).max(16384)}).safeParse(req.body);if(!parsed.success)return reply.code(400).send({error:'请填写开发者凭据'});connection=await netease.configure(parsed.data.appId,parsed.data.privateKey);store.setValue('netease-configured','true');return connection;});
 app.post('/api/connection/login',async()=>{connection=await netease.login();return connection;});
 app.post('/api/connection/check',async()=>{checkPromise??=netease.status().then(c=>{if(c.configured)store.setValue('netease-configured','true');connection={...c,configured:c.configured||store.getValue('netease-configured')==='true'};return connection;}).finally(()=>{checkPromise=undefined;});return checkPromise;});
 app.post('/api/connection/cancel',async()=>{connection=await netease.cancelLogin();return connection;});
 const telegramSchema=z.object({
  enabled:z.boolean(),
  botToken:z.string().max(256).optional(),
  clearBotToken:z.boolean().optional(),
  chatId:z.string().max(64).optional().default(''),
  apiBaseUrl:z.string().max(300).optional().default('https://api.telegram.org'),
  proxyUrl:z.string().max(300).optional().default(''),
  scheduledPush:z.object({
   enabled:z.boolean(),
   hour:integer(0,23),
   minute:integer(0,59),
   daysOfWeek:z.array(integer(0,6)).min(1).max(7),
   maxAlbums:integer(1,10),
   waitForAiReview:z.boolean()
  }),
  instantPush:z.object({
   enabled:z.boolean(),
   quietStartHour:integer(0,23),
   quietEndHour:integer(0,23)
  }),
  challengeAlerts:z.boolean()
 });
 app.get('/api/telegram',async()=>({settings:telegram.getSettings(),status:telegram.getStatus()}));
 app.put('/api/telegram',async(req,reply)=>{
  const parsed=telegramSchema.safeParse(req.body);
  if(!parsed.success)return reply.code(400).send({error:'Telegram 推送配置无效'});
  try{
   const settings=await telegram.saveSettings(parsed.data);
   return {settings,status:telegram.getStatus()};
  }catch(e){
   return reply.code(400).send({error:e instanceof Error?e.message:'Telegram 配置保存失败'});
  }
 });
 app.post('/api/telegram/check',async(req,reply)=>{
  const parsed=z.object({
   botToken:z.string().max(256).optional(),
   clearBotToken:z.boolean().optional(),
   apiBaseUrl:z.string().max(300).optional(),
   proxyUrl:z.string().max(300).optional()
  }).safeParse(req.body??{});
  if(!parsed.success)return reply.code(400).send({error:'测试参数无效'});
  return telegram.checkConnection(parsed.data);
 });
 app.post('/api/telegram/bind-code',async()=>telegram.issueBindCode());
 app.post('/api/telegram/push-now',async()=>{
  const res=await telegram.pushPicks('manual_pick');
  return {...res,status:telegram.getStatus()};
 });
 app.get('/api/sources',async()=>statuses());
 app.post<{Params:{source:string}}>('/api/sources/:source/check',async(req,reply)=>{const name=source(req.params.source);if(!name)return reply.code(400).send({error:'来源无效'});return sourceAction(reply,async()=>{const result=await sources.check(name,store.settings());store.saveSourceStatuses(statuses().map(s=>s.source===name?result:s));return result;});});
 const webDir=resolve('dist/web');if(existsSync(resolve(webDir,'index.html')))await app.register(staticFiles,{root:webDir,prefix:'/'});
 app.addHook('onClose',async()=>{patrol.stop();await telegram.stop();await automation?.stop();await reviewQueue.stop();previews.stop();await runner.wait();await sources.close();await netease.close();store.close();});
 return app;
}
