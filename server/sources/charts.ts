import { load } from 'cheerio';
import type { Album, CapturedStreamingLinks, ChartCapture, SourceName } from '../../shared/types.js';
import { albumId } from '../policy.js';
import { CaptureError, origins, parseReleaseDate, parseVotes, isChallenge, parseAoty, parseRym, parsePitchfork, parsePitchforkIndex, cleanImageUrl, extractStreamingLinks } from './parsers.js';
import {
  parseAdmChart,
  parseAdmDetail,
  parseBandcampDailyChart,
  parseBandcampDailyDetail,
  parseDoubanChart,
  parseDoubanDetail,
  parseQuietusChart,
  parseQuietusDetail,
  parseSputnikChart,
  parseSputnikDetail,
  parseStereogumChart,
  parseStereogumDetail
} from './site-parsers.js';

export { CaptureError };
function canonical(value:string, origin:string, pattern:RegExp, pageParam?:string):string {
 const url=new URL(value,origin);
 if(url.origin!==origin||url.username||url.password||!pattern.test(url.pathname))throw new CaptureError('页面或专辑链接不属于受支持的来源');
 const page=pageParam?url.searchParams.get(pageParam):null;
 url.search='';url.hash='';
 if(pageParam&&page&&/^[1-9]\d{0,3}$/.test(page))url.searchParams.set(pageParam,page);
 return url.href;
}
const clean=(value:string)=>value.replace(/\s+/g,' ').trim();
const INTERSTITIAL_SELECTOR = '#challenge-form, #challenge-running, #cf-challenge-running, #challenge-stage, .cf-browser-verification, #challenge-error-text, #challenge-body-text, #cf-wrapper';
const TURNSTILE_SELECTOR = '#turnstile-wrapper, .cf-turnstile, iframe[src*="challenges.cloudflare.com"], input[name="cf-turnstile-response"], input[id^="cf-chl-widget-"], .ray-id, a[href*="cloudflare.com"][href*="utm_source=challenge"]';
const CHALLENGE_ERROR = '当前页面仍需要验证，请在独立浏览器中完成后再收录';
function assertNotChallenge($: ReturnType<typeof load>): void {
 if ($(INTERSTITIAL_SELECTOR).length > 0 || isChallenge($.root().text(), 200)) {
  throw new CaptureError(CHALLENGE_ERROR);
 }
}
function hasTurnstileWidget($: ReturnType<typeof load>): boolean {
 return $(TURNSTILE_SELECTOR).length > 0;
}
const AOTY_CHART_RE = /^\/(?:ratings\/(?:user-highest-rated|6-highest-rated)\/|must-hear\/?|genre\/[^/]+\/?)/;

/** Parse only the current public chart document, never fetch linked pages. */
export function parseChart(source:'rym'|'aoty',html:string,pageUrl:string):ChartCapture {
 const origin=origins[source]!;
 const page=canonical(pageUrl,origin,source==='rym'?/^\/charts\/(top|popular|esoteric)\/album\//:AOTY_CHART_RE,source==='aoty'?'p':undefined);
 const $=load(html);$('script,style,noscript').remove();
 assertNotChallenge($);
 const pageTitle=clean($('title').text()).slice(0,120);
 const localeText=(node:ReturnType<typeof $>)=>clean(node.find('.ui_name_locale_original').first().text()||node.find('.ui_name_locale').first().text()||node.text());
 const observedAt=new Date().toISOString(),warnings:string[]=[],records=new Map<string,Album>();
 const rows=$(source==='rym'?'.page_charts_section_charts_item.object_release':'.albumListRow, .albumBlock').toArray();
 let sampleError='';
 if(rows.length>60)warnings.push('本次只收录当前页面的前 60 个条目');
 for(const el of rows.slice(0,60)){
  const row=$(el);
  try{
   let artist='',title='',href='',released='',scoreText='',votesDisplay='',format:Album['format']='Unknown',coverUrl:string|undefined,genres:string[]=[],descriptors:string[]=[],capturedLinks:CapturedStreamingLinks|undefined;
   let isCriticFallback=false;
   if(source==='rym'){
    const link=row.find('.page_charts_section_charts_item_title a, .page_charts_section_charts_item_link').first();
    title=localeText(link);
    const primary=row.find('.page_charts_section_charts_item_credited_links_primary a.artist');
    const artistNodes=primary.length?primary:row.find('.page_charts_section_charts_item_credited_text a.artist');
    artist=artistNodes.toArray().map(n=>localeText($(n))).filter(Boolean).join(' / ');
    href=link.attr('href')??'';released=clean(row.find('.page_charts_section_charts_item_title_date_compact span').first().text());
    scoreText=row.find('.page_charts_section_charts_item_details_average_num').first().text().trim();
    votesDisplay=clean(row.find('.page_charts_section_charts_item_details_ratings').first().text()).replace(/^\/\s*/,'');
    genres=[...new Set(row.find('.page_charts_section_charts_item_genres_primary a.genre, .page_charts_section_charts_item_genres_secondary a.genre, .page_charts_section_charts_item_genres a.genre').toArray().map(n=>clean($(n).text())).filter(Boolean))];
    descriptors=[...new Set(row.find('.page_charts_section_charts_item_genres_descriptors span, .page_charts_section_charts_item_descriptors span').toArray().map(n=>clean($(n).text())).filter(Boolean))].slice(0,15);
    const coverEl=row.find('.page_charts_section_charts_item_image img, img').first();
    coverUrl=cleanImageUrl(coverEl.attr('data-src')||coverEl.attr('data-srcset')||coverEl.attr('src'));
    capturedLinks=extractStreamingLinks($,row);
    format='LP';
   }else{
    const albumLink=row.find('.albumListTitle a[href*="/album/"], .albumTitle a[href*="/album/"], a[href*="/album/"]').first();
    const artistLinks=row.find('.albumListTitle a[href*="/artist/"], .albumListArtist a[href*="/artist/"], .artistTitle a[href*="/artist/"]');
    const explicitArtist=artistLinks.length
     ?artistLinks.toArray().map((n)=>clean($(n).text())).filter(Boolean).join(' / ')
     :clean(row.find('.albumListArtist, .artistTitle').first().text());
    const splitIdentity=(raw:string):[string,string]|null=>{
     const stripped=raw.replace(/^\d+\.\s*/,'').trim();
     const parts=stripped.split(/\s+[-–—]\s+/);
     if(parts.length<2)return null;
     const a=parts[0]!.trim(),t=parts.slice(1).join(' - ').trim();
     return a&&t?[a,t]:null;
    };
    if(explicitArtist&&albumLink.length){
     artist=explicitArtist;
     let rawTitle=clean(albumLink.text()||row.find('.albumTitle').first().text());
     for(const sep of [' - ',' – ',' — ']){
      if(rawTitle.startsWith(`${artist}${sep}`)){
       rawTitle=rawTitle.slice(artist.length+sep.length).trim();
       break;
      }
     }
     title=rawTitle;
     href=albumLink.attr('href')??'';
    }else if(albumLink.length){
     const listTitleText=clean(row.find('.albumListTitle').first().clone().find('.albumListRank, .rank').remove().end().text());
     const matched=splitIdentity(clean(albumLink.text()))??splitIdentity(listTitleText);
     if(!matched)throw new Error('歌手与专辑名称存在歧义');
     [artist,title]=matched;
     href=albumLink.attr('href')??'';
    }else{
     artist=clean(row.find('.artistTitle').first().text());
     title=clean(row.find('.albumTitle').first().text());
     href='';
    }
    released=clean(row.find('.albumListDate, .date').first().text());
    const allowCriticFallback=!/^\/ratings\/user-highest-rated\//.test(new URL(page).pathname);
    const scoreContainers=row.find('.albumListScoreContainer');
    const ratingRows=row.find('.ratingRow');
    const scoreScope='.albumListScoreContainer, .ratingRow, .scoreValueContainer';
    const criticText=/critic|review/i;
    const hasHeader=(node:ReturnType<typeof $>, header:string)=>clean(node.find('.scoreHeader').text()).toUpperCase()===header;
    const readScore=(nodes:ReturnType<typeof $>,valueSelector='.rating, .scoreValue',votesSelector='.ratingCount, .scoreText')=>{
     for(const node of nodes.toArray()){
      const block=$(node);
      const value=clean(block.find(valueSelector).first().text());
      if(!/^\d+(?:\.\d+)?$/.test(value)||Number(value)>100)continue;
      const votes=block.find(votesSelector).first().text().match(/\d[\d,]*(?:\.\d+)?(?:\s*[km]\b)?/i)?.[0]??'';
      return {value,votes};
     }
    };
    const withoutCriticContext=(node:ReturnType<typeof $>)=>{
     if(criticText.test(node.text()))return false;
     if(node.parentsUntil(row,scoreScope).toArray().some(parent=>criticText.test($(parent).text())))return false;
     // A score wrapper can have its label and vote count as siblings.
     const siblings=node.siblings().not(`${scoreScope}, .albumListTitle, .albumListArtist, .albumTitle, .artistTitle, a[href*="/album/"]`);
     const parentText=node.parent().contents().filter((_,n)=>n.type==='text').text();
     return !criticText.test(siblings.text())&&!criticText.test(parentText);
    };
    let rating=readScore(scoreContainers.filter((_,n)=>hasHeader($(n),'USER SCORE')),'.scoreValue','.scoreText')
     ??readScore(ratingRows.filter((_,n)=>/user\s+score/i.test($(n).text())&&!/critic\s+score/i.test($(n).text())))
     ??readScore(scoreContainers.filter((_,n)=>withoutCriticContext($(n))&&/\bratings?\b/i.test($(n).find('.scoreText').text())));
    if(!rating&&!allowCriticFallback){
     rating=readScore(row.find(scoreScope).filter((_,n)=>withoutCriticContext($(n))));
    }
    if(!rating&&allowCriticFallback){
     rating=readScore(scoreContainers.filter((_,n)=>hasHeader($(n),'CRITIC SCORE')),'.scoreValue','.scoreText')
      ??readScore(ratingRows.filter((_,n)=>/critic\s+score/i.test($(n).text())));
     isCriticFallback=Boolean(rating);
    }
    if(rating){
     scoreText=rating.value;
     votesDisplay=rating.votes;
    }
    const coverEl=row.find('.albumListCover img, .image img, img').first();
    coverUrl=cleanImageUrl(coverEl.attr('data-src')||coverEl.attr('src')||coverEl.attr('srcset'));
    capturedLinks=extractStreamingLinks($,row);
    format=new URL(page).pathname.includes('/lp/')?'LP':'Unknown';
   }
   if(!href||!artist||!title||artist.length>500||title.length>500||!scoreText)throw new Error('缺少专辑身份或用户评分');
   const score=Number(scoreText),scale=source==='rym'?5:100;
   if(!Number.isFinite(score)||score<0||score>scale)throw new Error('评分范围无效');
   const url=canonical(href,origin,source==='rym'?/^\/release\/album\/[^/]+\/[^/]+\/?$/:/^\/album\/\d+[^/]*\.php$/);
   const votes=parseVotes(votesDisplay),votesApproximate=/\d\s*[km]\b/i.test(votesDisplay);
   records.set(url,{id:albumId(artist,title),artist,title,releaseDate:parseReleaseDate(released),format,...(coverUrl?{coverUrl}:{}),genres,...(descriptors.length?{descriptors}:{}),...(capturedLinks?{capturedLinks}:{}),excluded:false,sources:[{source,url,score,scale,votes,votesDisplay,votesApproximate,...(isCriticFallback?{criticScore:score,...(votes!==null?{criticVotes:votes}:{})}:{}),observedAt,status:'ok',collectionMethod:'browser-capture',sourcePageUrl:page,...(descriptors.length?{descriptors}:{})}]});
  }catch(err){if(!sampleError)sampleError=err instanceof Error?err.message:String(err);warnings.push('一个条目无法可靠识别，已跳过；可打开专辑页核对身份与格式');}
 }
 if(!records.size){
  if(hasTurnstileWidget($)||isChallenge(html,200))throw new CaptureError(CHALLENGE_ERROR);
  const sampleRowHtml=rows.length?clean($(rows[0]).find('.albumListTitle, .albumTitle').first().html()??'').slice(0,220):'';
  console.warn(`[capture] parseChart 0 records source=${source} page=${page} rows=${rows.length} title="${pageTitle}"${sampleError?` sampleError="${sampleError}"`:''}${sampleRowHtml?` sampleRow="${sampleRowHtml}"`:''}`);
  throw new CaptureError('未找到可收录的用户评分榜单。请打开 RYM 专辑榜或 AOTY 评分榜后重试');
 }
 return {source,pageUrl:page,observedAt,albums:[...records.values()],warnings};
}

/** Parse either a supported public chart page or a single release/review detail page. */
export function parseCapturedPage(source:SourceName,html:string,pageUrl:string):ChartCapture {
 if(source==='sputnikmusic'){
  let u:URL;
  try{u=new URL(pageUrl,origins.sputnikmusic);}catch{throw new CaptureError('页面或专辑链接不属于受支持的来源');}
  if(u.hostname.toLowerCase()!=='www.sputnikmusic.com'&&u.hostname.toLowerCase()!=='sputnikmusic.com'){
   throw new CaptureError('页面或专辑链接不属于受支持的来源');
  }
  if(/^\/(?:review|album)\/\d+\//i.test(u.pathname))return parseSputnikDetail(html,pageUrl);
  return parseSputnikChart(html,pageUrl);
 }
 if(source==='anydecentmusic'){
  let u:URL;
  try{u=new URL(pageUrl,origins.anydecentmusic);}catch{throw new CaptureError('页面或专辑链接不属于受支持的来源');}
  if(!['anydecentmusic.com','www.anydecentmusic.com'].includes(u.hostname.toLowerCase())){
   throw new CaptureError('页面或专辑链接不属于受支持的来源');
  }
  if(/^\/album\/[^/]+/i.test(u.pathname))return parseAdmDetail(html,pageUrl);
  return parseAdmChart(html,pageUrl);
 }
 if(source==='douban'){
  let u:URL;
  try{u=new URL(pageUrl,origins.douban);}catch{throw new CaptureError('页面或专辑链接不属于受支持的来源');}
  if(u.hostname.toLowerCase()!=='music.douban.com'){
   throw new CaptureError('页面或专辑链接不属于受支持的来源');
  }
  if(/^\/subject\/\d+\/?$/.test(u.pathname))return parseDoubanDetail(html,pageUrl);
  return parseDoubanChart(html,pageUrl);
 }
 if(source==='bandcamp_daily'){
  let u:URL;
  try{u=new URL(pageUrl,origins.bandcamp_daily);}catch{throw new CaptureError('页面或专辑链接不属于受支持的来源');}
  if(u.hostname.toLowerCase()!=='daily.bandcamp.com'){
   throw new CaptureError('页面或专辑链接不属于受支持的来源');
  }
  if(/^\/album-of-the-day\/[^/]+\/?$/.test(u.pathname))return parseBandcampDailyDetail(html,pageUrl);
  return parseBandcampDailyChart(html,pageUrl);
 }
 if(source==='stereogum'){
  let u:URL;
  try{u=new URL(pageUrl,origins.stereogum);}catch{throw new CaptureError('页面或专辑链接不属于受支持的来源');}
  if(!['stereogum.com','www.stereogum.com'].includes(u.hostname.toLowerCase())){
   throw new CaptureError('页面或专辑链接不属于受支持的来源');
  }
  if(/^\/category\/reviews\/album-of-the-week(?:\/page\/\d+)?\/?$/.test(u.pathname))return parseStereogumChart(html,pageUrl);
  return parseStereogumDetail(html,pageUrl);
 }
 if(source==='the_quietus'){
  let u:URL;
  try{u=new URL(pageUrl,origins.the_quietus);}catch{throw new CaptureError('页面或专辑链接不属于受支持的来源');}
  if(!['thequietus.com','www.thequietus.com'].includes(u.hostname.toLowerCase())){
   throw new CaptureError('页面或专辑链接不属于受支持的来源');
  }
  if(/^\/(?:columns\/)?quietus-reviews\/(?:album-of-the-week(?:\/page\/\d+)?)?\/?$/.test(u.pathname))return parseQuietusChart(html,pageUrl);
  return parseQuietusDetail(html,pageUrl);
 }
 const origin=origins[source];
 if(!origin)throw new CaptureError('暂不支持该内置来源解析');
 let url:URL;
 try{url=new URL(pageUrl,origin);}catch{throw new CaptureError('页面或专辑链接不属于受支持的来源');}
 if(url.origin!==origin||url.username||url.password)throw new CaptureError('页面或专辑链接不属于受支持的来源');
 if(/^\/search\b/.test(url.pathname))throw new CaptureError('当前仍在搜索结果列表，请先点开目标专辑详情页后再收录');
 if(source==='rym'){
  if(/^\/charts\/(top|popular|esoteric)\/album\//.test(url.pathname))return parseChart('rym',html,pageUrl);
  const canonicalUrl=canonical(pageUrl,origin,/^\/release\/(?:album|ep|comp|single|mixtape|unauth|video|djmix|additional)\/[^/]+\/[^/]+\/?$/);
  const $=load(html);$('script,style,noscript').remove();
  assertNotChallenge($);
  const album=parseRym(html,canonicalUrl);
  if(!album||album.sources[0]?.score===null){
   if(hasTurnstileWidget($))throw new CaptureError(CHALLENGE_ERROR);
   throw new CaptureError('当前专辑页未识别到有效评分，请确认页面加载完成后重试');
  }
  const observedAt=new Date().toISOString();
  album.sources[0]={...album.sources[0]!,observedAt,collectionMethod:'browser-capture',sourcePageUrl:canonicalUrl};
  return {source,pageUrl:canonicalUrl,observedAt,albums:[album],warnings:[]};
 }
 if(source==='aoty'){
  if(AOTY_CHART_RE.test(url.pathname))return parseChart('aoty',html,pageUrl);
  const canonicalUrl=canonical(pageUrl,origin,/^\/album\/\d+[^/]*\.php$/);
  const $=load(html);$('script,style,noscript').remove();
  assertNotChallenge($);
  const album=parseAoty(html,canonicalUrl);
  if(!album||album.sources[0]?.score===null){
   if(hasTurnstileWidget($))throw new CaptureError(CHALLENGE_ERROR);
   throw new CaptureError('当前专辑页未识别到有效用户评分，请确认页面加载完成后重试');
  }
  const observedAt=new Date().toISOString();
  album.sources[0]={...album.sources[0]!,observedAt,collectionMethod:'browser-capture',sourcePageUrl:canonicalUrl};
  return {source,pageUrl:canonicalUrl,observedAt,albums:[album],warnings:[]};
 }
 if(/^\/reviews\/(?:best\/)?albums\/?$/.test(url.pathname)){
  const canonicalUrl=canonical(pageUrl,origin,/^\/reviews\/(?:best\/)?albums\/?$/,'page');
  const $=load(html);$('script,style,noscript').remove();
  assertNotChallenge($);
  const {albums,warnings}=parsePitchforkIndex(html,canonicalUrl);
  if(!albums.length){
   if(hasTurnstileWidget($))throw new CaptureError(CHALLENGE_ERROR);
   throw new CaptureError('当前 Pitchfork 列表页未识别到有效专辑评分，请确认页面加载完成后重试');
  }
  return {source,pageUrl:canonicalUrl,observedAt:albums[0]?.sources[0]?.observedAt??new Date().toISOString(),albums,warnings};
 }
 const canonicalUrl=canonical(pageUrl,origin,/^\/reviews\/albums\/[^/]+\/?$/);
 const $=load(html);$('script,style,noscript').remove();
 assertNotChallenge($);
 const album=parsePitchfork(html,canonicalUrl);
 if(!album||album.sources[0]?.score===null){
  if(hasTurnstileWidget($))throw new CaptureError(CHALLENGE_ERROR);
  throw new CaptureError('当前乐评页未识别到有效评分，请确认页面加载完成后重试');
 }
 const observedAt=new Date().toISOString();
 album.sources[0]={...album.sources[0]!,observedAt,collectionMethod:'browser-capture',sourcePageUrl:canonicalUrl};
 return {source,pageUrl:canonicalUrl,observedAt,albums:[album],warnings:[]};
}
