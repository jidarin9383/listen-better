import { createHash } from 'node:crypto';
import { formatSourceScore } from '../shared/format.js';
import type { Album, CoreSourceName, Decision, Observation, Settings, SourceName } from '../shared/types.js';
import { getSourceCluster, getSourceDefinition, getSourceKind, getSourceLabel } from './sources/registry.js';
export const SCRAPE_TTL_MS = 6 * 3600000;
export const CAPTURE_TTL_MS = 30 * 86_400_000;
export const SERVER_FETCH_TTL_MS = 90 * 86_400_000;
export function isObservationFresh(o: Observation, now = Date.now()): boolean {
 const at = Date.parse(o.observedAt);
 if (!Number.isFinite(at)) return false;
 if (o.collectionMethod === 'server-fetch') return now - at < SERVER_FETCH_TTL_MS;
 if (o.collectionMethod === 'browser-capture' || o.collectionMethod === 'rss-feed') {
  return now - at < CAPTURE_TTL_MS;
 }
 return now - at < SCRAPE_TTL_MS;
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
const SOURCE_DISPLAY_LABELS: Record<string, string> = {
 aoty: 'AOTY', rym: 'RYM', pitchfork: 'P4K', metacritic: 'MC', fantano: 'Fantano',
  angry_metal_guy: 'AMG',
  rapreviews: 'RapReviews',
  post_trash: 'Post-Trash',
 listenbrainz: '艺人雷达', douban: '豆瓣', stereogum: 'Stereogum', the_quietus: 'Quietus'
};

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

export function decide(album:Album,settings:Settings,today:string):Decision {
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
 for(const s of album.sources){
  if(s.status!=='ok'||s.source.startsWith('custom:'))continue;
  if(isCoreSource(s.source)){
   if(!settings.sources[s.source]||s.score===null)continue;
   const label=SOURCE_DISPLAY_LABELS[s.source];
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
   const label=SOURCE_DISPLAY_LABELS[s.source]??getSourceLabel(s.source);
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
