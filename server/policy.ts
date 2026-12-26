import { getSharedSourceLabel } from '../shared/sources.js';
import { createHash } from 'node:crypto';
import { formatSourceScore } from '../shared/format.js';
import type { Album, CoreSourceName, Decision, Observation, Settings, SourceName } from '../shared/types.js';
import { getSourceCluster, getSourceDefinition, getSourceKind } from './sources/registry.js';
export const SCRAPE_TTL_MS = 6 * 3600000;
export const CAPTURE_TTL_MS = 90 * 86_400_000;
export const SERVER_FETCH_TTL_MS = 90 * 86_400_000;
export function isObservationFresh(o: Observation, now = Date.now(), lookbackDays = 90): boolean {
 const at = Date.parse(o.observedAt);
 if (!Number.isFinite(at)) return false;
 return now - at < Math.max(1, lookbackDays) * 86_400_000;
}
export const defaultSettings: Settings = {
  allowApproximateVotes: true,
  allowSingleSourceAcclaim: true,
  autoSyncPlaylist: true,
  lookbackDays: 90,
  minimumAgeDays: 0,
  minSources: 2,
  thresholds: { aoty: { score: 80, votes: 100, negative: 70 }, rym: { score: 3.5, votes: 100, negative: 3 }, pitchfork: { score: 8, negative: 7, allowBnm: true } },
  sources: { aoty: true, rym: true, pitchfork: true },
  extraSources: {
    metacritic: { enabled: true, scoreThreshold: 80, negativeThreshold: 65 },
    fantano: { enabled: true, scoreThreshold: 8, negativeThreshold: 5 },
    angry_metal_guy: { enabled: true, scoreThreshold: 4.0, negativeThreshold: 2.5 },
    rapreviews: { enabled: true, scoreThreshold: 8.0, negativeThreshold: 6.0 },
    post_trash: { enabled: true, countTowardSelection: true },
    douban: { enabled: true, scoreThreshold: 8.0, negativeThreshold: 6.5 },
    bandcamp_daily: { enabled: true, countTowardSelection: true },
    stereogum: { enabled: true, countTowardSelection: true },
    the_quietus: { enabled: true, countTowardSelection: true },
    listenbrainz: { enabled: true, countTowardSelection: true }
  },
  schedule: { enabled: false, weekday: 3, hour: 12, minute: 0, timezone: 'Asia/Taipei' },
  playlist: { namePattern: '高分新专辑｜YYYY-MM', descriptionMaxChars: 1000, aiCurated: true, aiDescription: true, maxAlbumsPerMonth: 12 },
  requestDelayMs: 6000
};
export function todayInTimezone(timezone:string,now=new Date()):string {
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
 const part=(name:string)=>parts.find(p=>p.type===name)!.value;
 return `${part('year')}-${part('month')}-${part('day')}`;
}
function parseYmd(ymd: string): number {
 const ms = /^\d{4}-\d{2}-\d{2}$/.test(ymd) ? Date.parse(`${ymd}T00:00:00Z`) : NaN;
 return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === ymd ? ms : NaN;
}

export function computeWeeklyPlaylistAllowance(todayYmd: string, maxMonthly: number): {
 week: number; weeksInMonth: number; allowance: number;
} {
 if (!Number.isFinite(parseYmd(todayYmd))) throw new RangeError('Expected a valid YYYY-MM-DD date');
 const year = Number(todayYmd.slice(0, 4));
 const month = Number(todayYmd.slice(5, 7));
 const dayOfMonth = Number(todayYmd.slice(8, 10));
 const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
 const week = Math.max(1, Math.ceil(dayOfMonth / 7));
 const weeksInMonth = Math.max(1, Math.ceil(daysInMonth / 7));
 const allowance = Math.min(maxMonthly, Math.ceil((maxMonthly * week) / weeksInMonth));
 return { week, weeksInMonth, allowance };
}
export function albumId(artist:string,title:string):string {const norm=(x:string)=>x.normalize('NFKD').toLowerCase().replace(/\p{M}/gu,'').replace(/[^\p{L}\p{N}]/gu,'');return createHash('sha256').update(`${norm(artist)}\0${norm(title)}`).digest('hex').slice(0,24)}
export function effectiveVotes(s:Observation,allowApproximate?:boolean):number {
 const m=/^\s*(\d+(?:\.\d+)?)\s*([km])\s*$/i.exec(s.votesDisplay??'');
 const unit=m?.[2]?.toLowerCase()==='m'?1_000_000:1_000;
 const point=s.votes??(m?Math.round(Number.parseFloat(m[1]!)*unit):0);
 const approx=Boolean(s.votesApproximate||m);
 if(!approx||allowApproximate)return point;
 if(m){
  const decimals=m[1]!.includes('.')?m[1]!.split('.')[1]!.length:0;
  const halfStep=(0.5*unit)/(10**decimals);
  return Math.max(0,Math.round(Number.parseFloat(m[1]!)*unit-halfStep));
 }
 return 0;
}
function isCoreSource(source: string): source is CoreSourceName {
  return source === 'aoty' || source === 'rym' || source === 'pitchfork';
}

export function isSourceEnabled(settings: Settings, source: SourceName): boolean {
  if (isCoreSource(source)) return Boolean(settings.sources[source]);
  return Boolean(settings.extraSources?.[source]?.enabled);
}

export function countIndependentClusters(sources: SourceName[]): number {
  const clusters = new Set<string>();
  const editorialClusters = new Set<string>();
  for (const source of sources) {
    const kind = getSourceKind(source);
    if (kind === 'personal' || source.startsWith('custom:')) continue;
    const cluster = getSourceCluster(source);
    (kind === 'editorial' ? editorialClusters : clusters).add(cluster);
  }
  return clusters.size + Number([...editorialClusters].some((cluster) => !clusters.has(cluster)));
}

export function decide(album:Album,settings:Settings,today:string,nowMs?:number):Decision {
 const result=(status:Decision['status'],reasons:string[],qualifyingSources:SourceName[]=[],negativeSources?:SourceName[]):Decision=>({
  status,
  reasons,
  qualifyingSources,
  ...(negativeSources?.length?{negativeSources}:{})
 });
 if(album.excluded)return result('excluded',['已隐藏']);
 if(album.format==='Reissue')return result('format_conflict',['重制或再版专辑不计入新专筛选']);
 const date=Date.parse(`${album.releaseDate}T00:00:00Z`), now=Date.parse(`${today}T00:00:00Z`);
 const hasDate=Boolean(album.releaseDate)&&Number.isFinite(date)&&Number.isFinite(now);
 if(hasDate){
  const age=(now-date)/86400000;
  if(age<settings.minimumAgeDays)return result('too_new',['等待发行满指定天数']);
  if(age>settings.lookbackDays)return result('out_of_window',['超出发行时间范围']);
 }
 const passing=new Set<SourceName>(),negative=new Set<SourceName>(),strongSingle=new Set<SourceName>();
 let radarDirect = false;
 const highLabels:string[]=[],lowLabels:string[]=[];
 const allowSingle=settings.allowSingleSourceAcclaim??true;
 const todayStartMs = nowMs === undefined ? parseYmd(today) : NaN;
 const refMs = nowMs ?? (Number.isFinite(todayStartMs) ? todayStartMs : Date.now());
 for(const s of album.sources){
  if(s.status!=='ok'||s.source.startsWith('custom:'))continue;
  // Legacy observations without a timestamp still participate in decisions.
  if(s.observedAt && !isObservationFresh(s, refMs, settings.lookbackDays))continue;
  if(isCoreSource(s.source)){
   if(!settings.sources[s.source]||s.score===null)continue;
   const label=getSharedSourceLabel(s.source, 'short');
   if(s.source==='pitchfork'){
    const t=settings.thresholds.pitchfork;
    if(s.score>=t.score||(t.allowBnm&&s.bestNewMusic)){
     passing.add(s.source);
     highLabels.push(`${label} ${formatSourceScore(s.score,s.scale)}${s.bestNewMusic?' BNM':''}（≥${t.score}）`);
    }
    if(s.score<t.negative){
     negative.add(s.source);
     lowLabels.push(`${label} ${formatSourceScore(s.score,s.scale)}（<${t.negative}）`);
    }
    if((t.allowBnm&&Boolean(s.bestNewMusic))||(hasDate&&s.score>=Math.max(t.score,8.3))){
     strongSingle.add(s.source);
    }
   }else{
    const t=settings.thresholds[s.source];
    const v=effectiveVotes(s,settings.allowApproximateVotes??true);
    if(t.votes===0||v>=t.votes){
     if(s.score>=t.score){
      passing.add(s.source);
      highLabels.push(`${label} ${formatSourceScore(s.score,s.scale)}（≥${t.score}）`);
     }
     if(s.score<t.negative){
      negative.add(s.source);
      lowLabels.push(`${label} ${formatSourceScore(s.score,s.scale)}（<${t.negative}）`);
     }
    }
    if(
     (hasDate||Boolean(s.collectionMethod))&&
     ((s.source==='rym'&&s.score>=Math.max(t.score,3.7)&&v>=Math.max(t.votes,300))||
      (s.source==='aoty'&&s.score>=Math.max(t.score,82)&&v>=Math.max(t.votes,250)))
    ){
     strongSingle.add(s.source);
    }
   }
  }else{
   const extraCfg=settings.extraSources?.[s.source];
   if(!extraCfg?.enabled)continue;
   const def=getSourceDefinition(s.source);
   const label=getSharedSourceLabel(s.source, 'short');
   if(s.source==='listenbrainz'){
    radarDirect = true;
   }else if(def?.role==='editorial'||(!def&&s.editorialPick)){
    if(extraCfg.countTowardSelection){
     passing.add(s.source);
     highLabels.push(`${label} 编辑推荐`);
    }
   }else if(s.score!==null){
    const minScore=extraCfg.scoreThreshold??def?.defaultThreshold?.score??8;
    const negScore=extraCfg.negativeThreshold??def?.defaultThreshold?.negative??0;
    if(s.source==='metacritic'){
     const mcVotes = s.votes ?? s.criticVotes ?? 0;
     const configuredVotes = 'votesThreshold' in extraCfg ? extraCfg.votesThreshold : undefined;
     const minVotes = Math.max(4, typeof configuredVotes === 'number' && Number.isSafeInteger(configuredVotes)
      ? configuredVotes : def?.defaultThreshold?.votes ?? 4);
     if(mcVotes<minVotes)continue;
     if(hasDate&&s.score>=Math.max(minScore,80))strongSingle.add(s.source);
    }
    if(s.source==='douban'&&hasDate&&s.score>=Math.max(minScore,8.3)&&(s.votes??0)>=1000){
     strongSingle.add(s.source);
    }
    if(s.score>=minScore){
     passing.add(s.source);
     highLabels.push(`${label} ${formatSourceScore(s.score,s.scale)}（≥${minScore}）`);
    }
    if(negScore>0&&s.score<negScore){
     negative.add(s.source);
     lowLabels.push(`${label} ${formatSourceScore(s.score,s.scale)}（<${negScore}）`);
    }
   }
  }
 }
 const qualified=[...passing];
 const lowList=[...negative];
 const independentClusterCount=countIndependentClusters(qualified);
 if(radarDirect){
  const radarQualified = [...qualified, 'listenbrainz'];
  if(negative.size){
   return result('disagreement',[`常听艺人新专雷达 vs 偏低站：${lowLabels.join('、')}`],radarQualified,lowList);
  }
  if(independentClusterCount>=settings.minSources){
   return result('selected',['跨站高分入选','常听艺人新专雷达'],radarQualified);
  }
  if(independentClusterCount>=1||strongSingle.size>0){
   return result('selected',['常听艺人新专雷达 + 质量印证'],radarQualified);
  }
  return result('pending',['常听艺人新专，等待质量信号印证'],radarQualified);
 }
 if(negative.size&&passing.size){
  return result('disagreement',[`高分站：${highLabels.join('、')} vs 偏低站：${lowLabels.join('、')}`],qualified,lowList);
 }
 if(negative.size){
  return result('pending',[`仅收单站偏低评分：${lowLabels.join('、')}`],[],lowList);
 }
 if(independentClusterCount>=settings.minSources){
  if(!hasDate&&passing.size===1&&passing.has('pitchfork')&&!strongSingle.has('pitchfork')){
   return result('pending',['等待确认发行时间'],qualified);
  }
  return result('selected',['跨站高分入选'],qualified);
 }
 if(allowSingle&&strongSingle.size>0){
  return result('selected',['高口碑佳作入选'],qualified.length?qualified:[...strongSingle]);
 }
 return result('pending',['未达入选门槛'],qualified);
}

const expiredObservationNote = /(?:评分记录已超过有效期|浏览器收录记录已超过)[^。！？\r\n]*[。！？]?/g;
const legacyEnglishExpiryNote = 'Observation is older than the 6h refresh window; retained as historical evidence until reverified.';

export function recoverExpiredObservations(albums: Album[], settings: Settings, nowMs = Date.now()): {
 albums: Album[]; recoveredCount: number;
} {
 let recoveredCount = 0;
 const recoveredAlbums = albums.map((album) => {
  const previousCount = recoveredCount;
  const sources = album.sources.map((o): Observation => {
   if (o.status !== 'error' || !o.notes || !isObservationFresh(o, nowMs, settings.lookbackDays)) return o;
   const notes = o.notes.replaceAll(legacyEnglishExpiryNote, '').replace(expiredObservationNote, '').trim();
   if (notes === o.notes.trim()) return o;
   recoveredCount++;
   return { ...o, status: 'ok', notes: notes || undefined };
  });
  if (recoveredCount === previousCount) return album;
  const recovered = { ...album, sources };
  const today = todayInTimezone(settings.schedule.timezone, new Date(nowMs));
  return { ...recovered, decision: decide(recovered, settings, today, nowMs) };
 });
 return { albums: recoveredAlbums, recoveredCount };
}
