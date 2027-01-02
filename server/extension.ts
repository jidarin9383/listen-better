import { resolveAlbumVocabEvidence } from '../shared/taste-vocab.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hasAlbumReviewEvidence } from '../shared/review-evidence.js';
import type { Album, ExtensionRefresh, ExtensionReport, ExtensionState, Settings, SourceName, WeeklyCheckupItem, WeeklyCheckupState } from '../shared/types.js';
import type { CorroborationItem } from '../shared/personal.js';
import { countIndependentClusters } from './policy.js';
import type { CorroborationDirectUrls } from './personal/profile.js';
import type { Store } from './store.js';
import { customSourceIdForUrl, getSourceDefinition, matchBuiltInSourceByUrl } from './sources/registry.js';
import { isCanonicalSourceDetailUrl } from './links.js';

const SOURCE_BACKFILL_PRIORITY: Record<string, number> = {
 pitchfork: 0,
 aoty: 1,
 rym: 2,
 sputnikmusic: 3,
 anydecentmusic: 4,
 douban: 5,
 bandcamp_daily: 6,
 stereogum: 7,
 the_quietus: 8
};

const TOKEN_KEY='extension-token';
const REFRESH_KEY='extension-refresh';
const STATE_KEY='extension-state';
export const EXTENSION_PREFIX='/api/ext/';
export const MAX_REFRESH_TARGETS=24;
/** Same page should not be re-imported more often than this when the user simply revisits it. */
export const RECAPTURE_INTERVAL_MS=30*60*1000;

export const DEFAULT_REFRESH:ExtensionRefresh={
 enabled:false,
 hour:10,
 detailBackfill:false,
 detailBatchSize:4,
 targets:[]
};

const digest=(token:string)=>createHash('sha256').update(token).digest();

export function capturableSource(value:string, customOrigins?: Set<string>):SourceName|null{
 let url:URL;try{url=new URL(value);}catch{return null;}
 if(url.username||url.password)return null;
 const builtIn=matchBuiltInSourceByUrl(url.href);
 if(builtIn && builtIn.kind!=='rss'){
  return builtIn.sourceId;
 }
 if(customOrigins?.has(url.origin) && (url.protocol==='https:'||url.protocol==='http:')){
  return customSourceIdForUrl(url.href);
 }
 return null;
}
const formatRymDateRange = (now: Date, days: number): string => {
  const end = now.toISOString().slice(0, 10).replaceAll('-', '.');
  const start = new Date(now.getTime() - days * 86_400_000).toISOString().slice(0, 10).replaceAll('-', '.');
  return `${start}-${end}`;
};

/** Year charts are almost empty right after New Year, so January and February still use the previous year. */
const chartYear=(now:Date):number=>now.getFullYear()-(now.getMonth()<2?1:0);

export const resolveTarget=(template:string,now=new Date())=>template
  .replaceAll('{year}',String(chartYear(now)))
  .replaceAll('{recent45d}',formatRymDateRange(now,45))
  .replaceAll('{recent30d}',formatRymDateRange(now,30));

const BROWSER_CHARTS = [
  { source: 'rym', label: 'RYM 近 45 天 Top 榜', url: 'https://rateyourmusic.com/charts/top/album/{recent45d}/' },
  { source: 'aoty', label: 'AOTY Must Hear 近期精选', url: 'https://www.albumoftheyear.org/must-hear/' },
  { source: 'aoty', label: 'AOTY 年度用户高分榜', url: 'https://www.albumoftheyear.org/ratings/user-highest-rated/lp/{year}/' }
] as const;

/** Charts that refuse server requests and therefore need the user's own browser. */
export const browserChartTargets = (settings: Settings): string[] =>
  BROWSER_CHARTS.filter(({ source }) => settings.sources[source]).map(({ url }) => url);

export function buildWeeklyCheckup({
 albums, settings, reports, corroborationItems, directUrlMap, isRecent, now = new Date()
}: {
 albums: Album[];
 settings: Settings;
 reports: ExtensionReport[];
 corroborationItems: CorroborationItem[];
 directUrlMap: CorroborationDirectUrls;
 isRecent: (url: string) => boolean;
 now?: Date;
}): WeeklyCheckupState {
 const maxPages = 10;
 const staleDays = 7;
 const dayMs = 86_400_000;
 const nowMs = now.getTime();
 const staleBefore = nowMs - staleDays * dayMs;
 const enabled = (['rym', 'aoty'] as const).filter(source => settings.sources[source]);
 const latest: Partial<Record<'rym' | 'aoty', string>> = {};
 function record(source: SourceName, at: string) {
  if (source !== 'rym' && source !== 'aoty') return;
  const timestamp = Date.parse(at);
  const previous = latest[source];
  if (Number.isFinite(timestamp) && (!previous || timestamp > Date.parse(previous))) latest[source] = at;
 }
 for (const report of reports) {
  if (report.state === 'ok') record(report.source, report.at);
 }
 for (const album of albums) {
  for (const obs of album.sources) {
   if (obs.status === 'ok' && obs.score !== null) record(obs.source, obs.observedAt);
  }
 }

 const chartTargets: WeeklyCheckupItem[] = BROWSER_CHARTS
  .filter(({ source }) => settings.sources[source])
  .map(({ source, label, url }) => ({ source, kind: 'chart', label, url: resolveTarget(url, now) }));

 const detailCap = Math.min(7, maxPages - chartTargets.length);
 const detailCandidates: { target: WeeklyCheckupItem; score: number; exploratory: boolean }[] = [];
 const seenUrls = new Set<string>();
 const seenAlbums = new Set<string>();
 let nearMissCount = 0;
 for (const { album, missingSources, qualifyingSources, personalScore, matchedArtists, matchedGenres } of corroborationItems) {
  if (!missingSources.some(source => source === 'rym' || source === 'aoty')) continue;
  const clusterCount = countIndependentClusters(qualifyingSources);
  if (clusterCount !== settings.minSources - 1 && !(clusterCount === 0 && qualifyingSources.includes('listenbrainz'))) continue;
  if (seenAlbums.has(album.id)) continue;
  seenAlbums.add(album.id);
  nearMissCount++;
  const cached = directUrlMap.get(album.id);
  for (const source of missingSources) {
   if ((source !== 'rym' && source !== 'aoty') || !settings.sources[source]) continue;
   const observations = album.sources.filter(obs => obs.source === source);
   if (observations.some(obs => obs.status === 'ok' && obs.score !== null && Date.parse(obs.observedAt) > staleBefore)) continue;
   const links = [...observations.map(obs => obs.url), source === 'rym' ? cached?.rymUrl : cached?.aotyUrl];
   const url = links.find(link => {
    if (!link || !isCanonicalSourceDetailUrl(source, link) || capturableSource(link) !== source) return false;
    const clean = new URL(link);
    if (clean.origin !== getSourceDefinition(source)?.origin) return false;
    return !seenUrls.has(clean.origin + clean.pathname.replace(/\/$/, '')) && !isRecent(clean.href.split('#')[0]!);
   });
   if (!url) continue;
   const clean = new URL(url);
   clean.hash = '';
   seenUrls.add(clean.origin + clean.pathname.replace(/\/$/, ''));
   const evidence = resolveAlbumVocabEvidence(album);
   detailCandidates.push({
    target: { url: clean.href, source, kind: 'detail', label: `${album.artist} — ${album.title}`, albumId: album.id },
    score: personalScore,
    exploratory: !matchedArtists?.length && !matchedGenres?.length ||
      ![...evidence.styles.values(), ...evidence.buckets.values()].some(({ tier }) => tier !== 'weak')
   });
   break;
  }
 }

 const ranked = detailCandidates.length > detailCap
  ? [...detailCandidates].sort((a, b) => b.score - a.score)
  : detailCandidates;
 const exploreQuota = detailCap > 0 ? Math.min(2, Math.max(1, Math.floor(detailCap / 3))) : 0;
 const reserved = detailCandidates.length > detailCap
  ? ranked.filter(({ exploratory }) => exploratory).slice(0, exploreQuota)
  : [];
 const selected = new Set([
  ...ranked.filter(candidate => !reserved.includes(candidate)).slice(0, detailCap - reserved.length),
  ...reserved
 ]);
 const detailTargets = ranked.filter(candidate => selected.has(candidate)).map(({ target }) => target);
 const targets = [...chartTargets, ...detailTargets].slice(0, maxPages);
 const dates = enabled.map(source => Date.parse(latest[source] ?? ''));
 const daysSinceLastCapture = dates.length && dates.every(Number.isFinite)
  ? Math.max(0, Math.floor((nowMs - Math.min(...dates)) / dayMs))
  : null;
 return {
  maxPages, staleDays, lastRymCaptureAt: latest.rym, lastAotyCaptureAt: latest.aoty,
  daysSinceLastCapture, isDue: targets.length > 0 && (daysSinceLastCapture === null || daysSinceLastCapture >= staleDays),
  chartTargets, detailTargets, targets, nearMissCount
 };
}

export function selectDetailBackfillTargets(
 albums: Album[],
 batchSize: number,
 isRecent: (url: string) => boolean,
 priorityAlbumIds?: Set<string>
): { targets: string[]; pendingCount: number } {
 const cappedBatch = Math.max(1, Math.min(6, batchSize));
 const active = albums.filter((a) => !a.excluded);
 const priorityRank = (a: Album): number => {
  if (priorityAlbumIds?.has(a.id)) return 0;
  if (a.decision?.status === 'selected' && !a.admittedMonth) return 1;
  if (a.decision?.status === 'selected') return 2;
  if (a.decision?.status === 'pending' && (a.decision.qualifyingSources?.length ?? 0) >= 1) return 3;
  if (a.sources.some((s) => s.source === 'douban' && s.score === null && !s.detailCaptured)) return 3;
  return 99;
 };
 const prioritized = active
  .filter((a) => priorityRank(a) < 99)
  .sort((a, b) => {
   const rankDiff = priorityRank(a) - priorityRank(b);
   if (rankDiff !== 0) return rankDiff;
   const missingEvidenceDiff = Number(hasAlbumReviewEvidence(a)) - Number(hasAlbumReviewEvidence(b));
   if (missingEvidenceDiff !== 0) return missingEvidenceDiff;
   return a.id.localeCompare(b.id);
  });

 const selectedPending = new Set<string>();
 const albumCandidates: { album: Album; urls: string[] }[] = [];

 for (const album of prioritized) {
  const isSelected = album.decision?.status === 'selected';
  const sortedSources = [...album.sources].sort(
   (a, b) => (SOURCE_BACKFILL_PRIORITY[a.source] ?? 9) - (SOURCE_BACKFILL_PRIORITY[b.source] ?? 9)
  );
  const urls: string[] = [];
  for (const obs of sortedSources) {
   if (obs.detailCaptured || getSourceDefinition(obs.source)?.transport === 'server') continue;
   if (!isCanonicalSourceDetailUrl(obs.source, obs.url)) continue;
   if (isSelected) selectedPending.add(obs.url);
   urls.push(obs.url);
  }
  if (urls.length) albumCandidates.push({ album, urls });
 }

 const targets: string[] = [];
 const seenTargets = new Set<string>();
 const canSchedule = (url: string) => !seenTargets.has(url) && !isRecent(url);

 // Pass 1: Cover as many zero-evidence albums as possible (1 primary source per album first).
 for (const { album, urls } of albumCandidates) {
  if (targets.length >= cappedBatch) break;
  if (hasAlbumReviewEvidence(album)) continue;
  const primary = urls.find(canSchedule);
  if (primary) {
   seenTargets.add(primary);
   targets.push(primary);
  }
 }

 // Pass 2: Fill remaining batch capacity with secondary sources and already-evidenced albums.
 for (const { urls } of albumCandidates) {
  if (targets.length >= cappedBatch) break;
  for (const url of urls) {
   if (targets.length >= cappedBatch) break;
   if (!canSchedule(url)) continue;
   seenTargets.add(url);
   targets.push(url);
  }
 }

 return { targets, pendingCount: selectedPending.size };
}

/** Pairing token and scheduled-refresh configuration for the user's own browser extension. */
export class ExtensionService {
 private readonly recent=new Map<string,number>();
 constructor(private readonly store:Store){}
 paired():boolean{return this.store.getValue(TOKEN_KEY)!==null;}
 issueToken():string{
  const token=`lb_${randomBytes(32).toString('base64url')}`;
  this.store.setValue(TOKEN_KEY,digest(token).toString('hex'));
  this.store.setValue(STATE_KEY,JSON.stringify({reports:[]} satisfies Partial<ExtensionState>));
  return token;
 }
 revoke():void{this.store.deleteValue(TOKEN_KEY);this.store.deleteValue(STATE_KEY);}
 authenticate(header?:string):boolean{
  const stored=this.store.getValue(TOKEN_KEY);
  if(!stored||!header)return false;
  const match=/^Bearer ((?:lb|ar)_[A-Za-z0-9_-]{20,100})$/.exec(header);
  if(!match)return false;
  const expected=Buffer.from(stored,'hex'),supplied=digest(match[1]!);
  return expected.length===supplied.length&&timingSafeEqual(expected,supplied);
 }
 refresh():ExtensionRefresh{
  const raw=this.store.getValue(REFRESH_KEY);
  if(!raw)return structuredClone(DEFAULT_REFRESH);
  try{
   const saved=JSON.parse(raw) as Partial<ExtensionRefresh>;
   return {
    enabled:saved.enabled??DEFAULT_REFRESH.enabled,
    hour:saved.hour??10,
    targets:saved.targets??structuredClone(DEFAULT_REFRESH.targets),
    ...(saved.detailBackfill!==undefined?{detailBackfill:saved.detailBackfill}:{}),
    ...(saved.detailBatchSize!==undefined?{detailBatchSize:saved.detailBatchSize}:{})
   };
  }catch{return structuredClone(DEFAULT_REFRESH);}
 }
 saveRefresh(value:ExtensionRefresh):void{this.store.setValue(REFRESH_KEY,JSON.stringify(value));}
 state(albums?:Album[], priorityAlbumIds?: Set<string>, weeklyCheckup?: WeeklyCheckupState):ExtensionState{
  let saved:Partial<ExtensionState>={};
  try{saved=JSON.parse(this.store.getValue(STATE_KEY)??'{}') as Partial<ExtensionState>;}catch{}
  const refresh=this.refresh();
  const base:ExtensionState={paired:this.paired(),lastSeen:saved.lastSeen,version:saved.version,reports:saved.reports??[],refresh};
  if(albums){
   base.pendingDetailCount=selectDetailBackfillTargets(albums,refresh.detailBatchSize??4,u=>this.recentlyCaptured(u),priorityAlbumIds).pendingCount;
  }
  if(weeklyCheckup)base.weeklyCheckup=weeklyCheckup;
  return base;
 }
 private update(change:(state:ExtensionState)=>void):void{
  const state=this.state();change(state);
  this.store.setValue(STATE_KEY,JSON.stringify({lastSeen:state.lastSeen,version:state.version,reports:state.reports}));
 }
 seen(version?:string):void{this.update(s=>{s.lastSeen=new Date().toISOString();if(version&&/^[\w.-]{1,20}$/.test(version))s.version=version;});}
 report(report:ExtensionReport):void{
  const channel=report.channel??'extension';
  this.update(s=>{
   if(channel!=='server')s.lastSeen=report.at;
   s.reports=[report,...s.reports.filter(r=>r.source!==report.source||(r.channel??'extension')!==channel)].slice(0,20);
  });
 }
 /** Resolved targets handed to the extension; the server is the single source of truth. */
 config(albums?:Album[], options?: { customOrigins?: Set<string>; priorityAlbumIds?: Set<string>; weeklyCheckup?: WeeklyCheckupState; relayTargets?: string[] }){
  const refresh=this.refresh();
  const customOrigins=options?.customOrigins;
  const resolved={
   refresh:{
    enabled:refresh.enabled,
    hour:refresh.hour,
    targets:[...new Set([...refresh.targets.map(t=>resolveTarget(t)),...(options?.relayTargets??[])])].filter(t=>capturableSource(t,customOrigins)!==null)
   }
  } as {
   refresh:{enabled:boolean;hour:number;targets:string[]};
   detailBackfill?:{enabled:boolean;batchSize:number;targets:string[];pendingCount:number};
   customOrigins?:string[];
   weeklyCheckup?:WeeklyCheckupState;
  };
  if(refresh.detailBackfill===true){
   const batchSize=Math.max(1,Math.min(6,refresh.detailBatchSize??4));
   const selected=selectDetailBackfillTargets(albums??[],batchSize,u=>this.recentlyCaptured(u),options?.priorityAlbumIds);
   resolved.detailBackfill={enabled:true,batchSize,targets:selected.targets,pendingCount:selected.pendingCount};
  }
  if(customOrigins?.size){
   resolved.customOrigins=[...customOrigins];
  }
  if(options?.weeklyCheckup)resolved.weeklyCheckup=options.weeklyCheckup;
  return resolved;
 }
 recentlyCaptured(url:string,now=Date.now()):boolean{
  for(const [key,at] of this.recent)if(now-at>=RECAPTURE_INTERVAL_MS)this.recent.delete(key);
  return this.recent.has(url);
 }
 markCaptured(url:string,now=Date.now()):void{
  if(this.recent.size>=500)this.recent.delete(this.recent.keys().next().value!);
  this.recent.set(url,now);
 }
}
