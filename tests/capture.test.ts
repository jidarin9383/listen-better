import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseChart, parseCapturedPage } from '../server/sources/charts.js';
import { dedupeCollaborativeAlbums, saveCapture } from '../server/capture.js';
import { Store } from '../server/store.js';
import { decide, defaultSettings } from '../server/policy.js';
import { autoCorroborateAlbums } from '../server/personal/corroborate.js';
import type { Album, Observation } from '../shared/types.js';
import { parseRym } from '../server/sources/parsers.js';

const rymUrl='https://rateyourmusic.com/charts/top/album/2026/1/';
const aotyUrl='https://www.albumoftheyear.org/ratings/user-highest-rated/lp/2026/';
import { rymChart, aotyChart } from './fixtures/charts.js';

const aotyLogAlbumPath='/album/2010013-piss-you-made-me-skin-on-linen.php';
const aotyLogRow=(scores:string)=>`
 <div class="albumListRow">
  <h2 class="albumListTitle"><span class="albumListRank">1.</span> <span class="albumListArtist"><a href="/artist/568723-piss/">PISS</a></span> - <a href="${aotyLogAlbumPath}" itemprop="url">you made me / skin on linen</a></h2>
  <div class="albumListDate">October 30, 2026</div>
  ${scores}
 </div>`;
const aotyCriticRatingRow='<div class="ratingRow">CRITIC SCORE <span class="rating">96</span> <span class="ratingCount">21 reviews</span></div>';
const aotyCriticScoreContainer='<div class="albumListScoreContainer"><div class="scoreHeader">CRITIC SCORE</div><div class="scoreValue">96</div><div class="scoreText">21 reviews</div></div>';

describe('AOTY chart score layouts',()=>{
 it.each([
  ['4,958',4958,false],
  ['1.2k',1200,true]
 ])('captures the logged album with %s user ratings',(votesDisplay,votes,votesApproximate)=>{
  const userScore=`<div class="ratingRow">USER SCORE <span class="rating">87</span> <span class="ratingCount">${votesDisplay} ratings</span></div>`;
  const result=parseCapturedPage('aoty',aotyLogRow(aotyCriticRatingRow+userScore),aotyUrl);
  expect(result).toMatchObject({source:'aoty',pageUrl:aotyUrl,warnings:[]});
  expect(result.albums).toHaveLength(1);
  expect(result.albums[0]).toMatchObject({artist:'PISS',title:'you made me / skin on linen',format:'LP',releaseDate:'2026-10-30'});
  const source=result.albums[0]?.sources[0];
  expect(source).toMatchObject({source:'aoty',url:new URL(aotyLogAlbumPath,aotyUrl).href,score:87,scale:100,votes,votesDisplay,votesApproximate,collectionMethod:'browser-capture',sourcePageUrl:aotyUrl,status:'ok'});
  expect(source).not.toHaveProperty('criticScore');
 });

 it.each([
  {count:'',votes:null,votesDisplay:''},
  {count:'4,958',votes:4958,votesDisplay:'4,958'},
  {count:'4,958 ratings',votes:4958,votesDisplay:'4,958'}
 ])('captures a single unlabelled score with count "$count"',({count,votes,votesDisplay})=>{
  const html=aotyLogRow(`<div class="albumListScoreContainer"><div class="scoreValueContainer"><div class="scoreValue">87</div></div>${count?`<div class="scoreText">${count}</div>`:''}</div>`);
  const source=parseChart('aoty',html,aotyUrl).albums[0]?.sources[0];
  expect(source).toMatchObject({score:87,votes,votesDisplay,votesApproximate:false});
  expect(source).not.toHaveProperty('criticScore');
 });

 it.each([
  ['labelled rating row',aotyCriticRatingRow],
  ['labelled score container',aotyCriticScoreContainer],
  ['unlabelled reviews',aotyCriticScoreContainer.replace('<div class="scoreHeader">CRITIC SCORE</div>','')],
  ['critic label and reviews beside the score container','<div><div class="scoreHeader">CRITIC SCORE</div><div class="albumListScoreContainer"><div class="scoreValue">96</div></div><div class="scoreText">21 reviews</div></div>']
 ])('skips a critic-only user-chart row with %s',(_layout,scores)=>{
  const result=parseChart('aoty',aotyLogRow(scores)+aotyChart,aotyUrl);
  expect(result.albums.map(album=>album.artist)).toEqual(['Stars']);
  expect(result.warnings).toHaveLength(1);
 });

 describe.each(['/ratings/6-highest-rated/2026/1','/must-hear/'])('%s',path=>{
  it.each([
   ['rating row',aotyCriticRatingRow],
   ['score container',aotyCriticScoreContainer]
  ])('preserves critic fallback for a %s',(_layout,scores)=>{
   const result=parseChart('aoty',aotyLogRow(scores),new URL(path,aotyUrl).href);
   expect(result.albums).toHaveLength(1);
   expect(result.albums[0]?.sources[0]).toMatchObject({score:96,votes:21,votesDisplay:'21',votesApproximate:false,criticScore:96,criticVotes:21});
  });
 });
});

describe('current chart capture',()=>{
 it('extracts one RYM record per release and preserves rounded vote precision',()=>{
  const result=parseChart('rym',rymChart,rymUrl+'?temporary=discard');
  expect(result.albums).toHaveLength(1);
  expect(result.pageUrl).toBe(rymUrl);
  expect(result.albums[0]).toMatchObject({artist:'Stars',title:'Moon',format:'LP',releaseDate:'2026-10-30'});
  expect(result.albums[0]?.sources[0]).toMatchObject({score:3.9,votes:6000,votesDisplay:'6k',votesApproximate:true,collectionMethod:'browser-capture'});
 });
 it('extracts AOTY users separately and only infers LP from an explicit chart filter',()=>{
  const result=parseChart('aoty',aotyChart,aotyUrl);
  expect(result.albums[0]).toMatchObject({artist:'Stars',title:'Moon',format:'LP'});
  expect(result.albums[0]?.sources[0]).toMatchObject({score:85,votes:4942,votesApproximate:false,scale:100});
  expect(parseChart('aoty',aotyChart,aotyUrl.replace('/lp/','/')).albums[0]?.format).toBe('Unknown');
  expect(()=>parseChart('aoty',aotyChart.replace('USER SCORE','CRITIC SCORE'),aotyUrl)).toThrow();
  const aotySplitLinks=`<div class="albumListRow"><h2 class="albumListTitle"><span class="albumListRank">1.</span> <a href="/artist/1-stars/">Stars</a> - <a href="/album/1-stars-moon.php">Moon</a></h2><div class="albumListDate">October 30, 2026</div><div class="albumListScoreContainer"><div class="scoreHeader">USER SCORE</div><div class="scoreValue">85</div><div class="scoreText">4,942 ratings</div></div></div>`;
  expect(parseChart('aoty',aotySplitLinks,aotyUrl).albums[0]).toMatchObject({artist:'Stars',title:'Moon',format:'LP'});
  const aotySeparateArtist=`<div class="albumListRow"><div class="albumListArtist"><a href="/artist/1-stars/">Stars</a></div><h2 class="albumListTitle"><a href="/album/1-stars-moon.php">Moon</a></h2><div class="albumListDate">October 30, 2026</div><div class="albumListScoreContainer"><div class="scoreHeader">USER SCORE</div><div class="scoreValue">85</div><div class="scoreText">4,942 ratings</div></div></div>`;
  expect(parseChart('aoty',aotySeparateArtist,aotyUrl).albums[0]).toMatchObject({artist:'Stars',title:'Moon',format:'LP'});
  const aotyMultiDash=aotyChart.replace('Stars - Moon','Stars — Moon - Deluxe Edition');
  expect(parseChart('aoty',aotyMultiDash,aotyUrl).albums[0]).toMatchObject({artist:'Stars',title:'Moon - Deluxe Edition'});
  const aotyTextArtist=`<div class="albumListRow"><h2 class="albumListTitle"><span class="albumListRank">2.</span> Stars - <a href="/album/1-stars-moon.php">Moon</a></h2><div class="albumListDate">October 30, 2026</div><div class="albumListScoreContainer"><div class="scoreHeader">USER SCORE</div><div class="scoreValue">85</div><div class="scoreText">4,942 ratings</div></div></div>`;
  expect(parseChart('aoty',aotyTextArtist,aotyUrl).albums[0]).toMatchObject({artist:'Stars',title:'Moon'});
 });
 it('rejects foreign URLs, challenges and unsupported pages without guessing',()=>{
  expect(()=>parseChart('rym',rymChart,'https://evil.example/charts/top/album/2026/')).toThrow();
  expect(()=>parseChart('aoty','<h1>Verify you are human</h1>',aotyUrl)).toThrow();
  expect(()=>parseChart('rym','<p>Nothing here</p>',rymUrl)).toThrow();
  expect(()=>parseChart('rym',rymChart.replace('/release/album/stars/moon/','https://evil.example/album'),rymUrl)).toThrow();
 });
 it('uses lower-bound math for rounded counts and requires opt-in inside the rounding interval',()=>{
  const r=parseChart('rym',rymChart,rymUrl).albums[0]!;
  const a=parseChart('aoty',aotyChart,aotyUrl).albums[0]!;
  r.sources.push(...a.sources);
  // '6k' guarantees >= 5,500 votes, well above default 100.
  expect(decide(r,defaultSettings,'2026-11-16').status).toBe('selected');
  // Against a threshold inside the [5500, 6499] uncertainty interval when opt-out is set, approximate votes stay pending.
  const narrow={...defaultSettings,allowApproximateVotes:false,allowSingleSourceAcclaim:false,thresholds:{...defaultSettings.thresholds,rym:{...defaultSettings.thresholds.rym,votes:5800}}};
  expect(decide(r,narrow,'2026-11-16').status).toBe('pending');
  expect(decide(r,{...narrow,allowApproximateVotes:true},'2026-11-16').status).toBe('selected');
 });
 it('keeps safe pagination provenance while discarding challenge and tracking parameters',()=>{
  const result=parseChart('aoty',aotyChart,aotyUrl+'?p=2&temporary=discard');
  expect(result.pageUrl).toBe(aotyUrl+'?p=2');expect(result.albums[0]?.sources[0]?.sourcePageUrl).toBe(result.pageUrl);
 });
 it('does not bypass vote precision through existing detail parsers or historical display values',()=>{
  const a=parseRym('<h1 class="album_title">Moon</h1><span class="album_artist"><a>Stars</a></span><span itemprop="ratingValue">3.9</span><span itemprop="ratingCount">1.2k</span><table><tr><th>Released</th><td>30 October 2026</td></tr></table>','https://rateyourmusic.com/release/album/stars/moon/')!;
  expect(a.sources[0]?.votesApproximate).toBe(true);
  delete a.sources[0]!.votesApproximate;
  expect(decide(a,{...defaultSettings,minSources:1},'2026-11-16').status).toBe('selected');
  const tight={...defaultSettings,minSources:1,allowApproximateVotes:false,thresholds:{...defaultSettings.thresholds,rym:{...defaultSettings.thresholds.rym,votes:1200}}};
  expect(decide(a,tight,'2026-11-16').status).toBe('pending');
  expect(decide(a,{...tight,allowApproximateVotes:true},'2026-11-16').status).toBe('selected');
 });
 it('persists corroboration and history across restart without losing exclusions',()=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-capture-'));let store=new Store(dir);
  try{
   saveCapture(store,parseChart('rym',rymChart,rymUrl));
   const albums=store.albums();albums[0]!.excluded=true;store.saveAlbums(albums);
   const second=saveCapture(store,parseChart('aoty',aotyChart,aotyUrl));
   expect(second).toMatchObject({added:0,updated:1});
   saveCapture(store,parseChart('aoty',aotyChart,aotyUrl));
   store.close();store=new Store(dir);
   expect(store.albums()).toHaveLength(1);
   expect(store.albums()[0]).toMatchObject({excluded:true,decision:{status:'excluded'}});
   expect(store.albums()[0]?.sources).toHaveLength(2);
   expect(store.captures()).toHaveLength(3);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
 });
 it('retains conflicting evidence for review without merging different releases',()=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-conflict-'));const store=new Store(dir);
  try{
   saveCapture(store,parseChart('rym',rymChart,rymUrl));
   const result=saveCapture(store,parseChart('aoty',aotyChart.replace('October 30, 2026','October 31, 2026'),aotyUrl));
   expect(result.warnings.length).toBeGreaterThan(0);expect(result.updated).toBe(0);
   expect(store.albums()[0]?.sources).toHaveLength(1);
   expect(store.captures()[0]?.albums[0]?.sources[0]?.source).toBe('aoty');
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
 });
 it('does not replace a known same-site release URL with another edition sharing its metadata',()=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-edition-'));const store=new Store(dir);
  try{
   saveCapture(store,parseChart('rym',rymChart,rymUrl));
   const saved=store.albums();saved[0]!.sources[0]!.status='blocked';store.saveAlbums(saved);
   const result=saveCapture(store,parseChart('rym',rymChart.replace('/stars/moon/','/stars/moon-2/'),rymUrl));
   expect(result.updated).toBe(0);expect(result.warnings.length).toBeGreaterThan(0);
   expect(store.albums()[0]?.sources[0]?.url).toBe('https://rateyourmusic.com/release/album/stars/moon/');
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
 });
 it('prefers localized primary RYM artist and title spans and corroborates matching Unicode records',()=>{
  const rymLocalized=`<div class="page_charts_section_charts_item object_release"><div class="page_charts_section_charts_item_title"><a class="page_charts_section_charts_item_link" href="/release/album/ichiko-aoba/windswept-adan/"><span class="ui_name_locale"><span class="ui_name_locale_original">アダンの風</span><span class="ui_name_locale_language">Windswept Adan</span></span></a></div><div class="page_charts_section_charts_item_credited_text"><span class="page_charts_section_charts_item_credited_links_primary"><a class="artist"><span class="ui_name_locale"><span class="ui_name_locale_original">青葉市子</span><span class="ui_name_locale_language">Ichiko Aoba</span></span></a></span><span class="page_charts_section_charts_item_credited_links_secondary">feat. <a class="artist">Featured Guest</a></span></div><div class="page_charts_section_charts_item_title_date_compact"><span>30 October 2026</span></div><span class="page_charts_section_charts_item_details_average_num">3.95</span><span class="page_charts_section_charts_item_details_ratings">/ 500</span></div>`;
  const aotyLocalized=`<div class="albumListRow"><h2 class="albumListTitle"><a href="/album/99-ichiko-aoba-windswept-adan.php">青葉市子 - アダンの風</a></h2><div class="albumListDate">October 30, 2026</div><div class="albumListScoreContainer"><div class="scoreHeader">USER SCORE</div><div class="scoreValue">88</div><div class="scoreText">450 ratings</div></div></div>`;
  const rymParsed=parseChart('rym',rymLocalized,rymUrl);
  expect(rymParsed.albums[0]).toMatchObject({artist:'青葉市子',title:'アダンの風'});
  const dir=mkdtempSync(join(tmpdir(),'relay-locale-'));const store=new Store(dir);
  try{
   expect(saveCapture(store,rymParsed)).toMatchObject({added:1,updated:0});
   expect(saveCapture(store,parseChart('aoty',aotyLocalized,aotyUrl))).toMatchObject({added:0,updated:1});
   expect(store.albums()).toHaveLength(1);
   expect(store.albums()[0]?.sources).toHaveLength(2);
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
 });
 it('caps current-page capture at 60 rows with an explicit warning',()=>{
  const many=Array.from({length:65},(_,i)=>rymChart.replace('/stars/moon/',`/stars/moon-${i}/`).replace('Moon',`Moon ${i}`)).join('');
  const result=parseChart('rym',many,rymUrl);
  expect(result.albums).toHaveLength(60);
  expect(result.warnings).toContain('本次只收录当前页面的前 60 个条目');
 });
 it('lists the latest 100 capture receipts while retaining older stored history in SQLite',()=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-history-105-'));const store=new Store(dir);
  try{
   for(let i=1;i<=105;i++){
    saveCapture(store,parseChart('aoty',aotyChart,`${aotyUrl}?p=${i}`));
   }
   const listed=store.captures();
   expect(listed).toHaveLength(100);
   expect(listed[0]?.pageUrl).toBe(`${aotyUrl}?p=105`);
   expect(listed[99]?.pageUrl).toBe(`${aotyUrl}?p=6`);
   const db=new DatabaseSync(join(dir,'listen-better.sqlite'));
   try{
    const row=db.prepare('SELECT COUNT(*) AS count FROM captures').get() as {count:number};
    expect(row.count).toBe(105);
   }finally{db.close();}
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
 });
 it('extracts chart cover URLs when present and ignores data placeholders',()=>{
  const rymWithImg=rymChart.replace('<div class="page_charts_section_charts_item_title">','<div class="page_charts_section_charts_item_image"><img src="data:image/gif;base64,R0lGODlhAQABAIAAAP" data-src="//e.snmc.io/i/300/s/moon.jpg" /></div><div class="page_charts_section_charts_item_title">');
  const aotyWithImg=aotyChart.replace('<h2 class="albumListTitle">','<div class="albumListCover"><img data-src="https://cdn2.albumoftheyear.org/375x0/album/1-moon.jpg" /></div><h2 class="albumListTitle">');
  expect(parseChart('rym',rymWithImg,rymUrl).albums[0]?.coverUrl).toBe('https://e.snmc.io/i/300/s/moon.jpg');
  expect(parseChart('aoty',aotyWithImg,aotyUrl).albums[0]?.coverUrl).toBe('https://cdn2.albumoftheyear.org/375x0/album/1-moon.jpg');
 });
 it('extracts RYM chart genres from primary and secondary genre links',()=>{
  const rymWithGenres=rymChart.replace('<span class="page_charts_section_charts_item_details_average_num">','<div class="page_charts_section_charts_item_genres_primary"><a class="genre">Post-Punk</a><a class="genre">Noise Rock</a></div><div class="page_charts_section_charts_item_genres_secondary"><a class="genre">Noise Rock</a><a class="genre">Sludge Metal</a></div><span class="page_charts_section_charts_item_details_average_num">');
  expect(parseChart('rym',rymWithGenres,rymUrl).albums[0]?.genres).toEqual(['Post-Punk','Noise Rock','Sludge Metal']);
 });
 it('detects localized Chinese and Turnstile-only challenges without false-positiving valid charts',()=>{
  expect(()=>parseChart('aoty','<html><head><title>请稍候…</title></head><body><h1>请验证您是真人</h1></body></html>',aotyUrl)).toThrow(/验证/);
  expect(()=>parseChart('aoty','<div id="turnstile-wrapper"><iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile"></iframe></div>',aotyUrl)).toThrow(/验证/);
  expect(parseChart('aoty',aotyChart+'<div class="cf-turnstile"></div>',aotyUrl).albums).toHaveLength(1);
  expect(()=>parseCapturedPage('rym','<title>请稍候…</title><p>正在验证您是否是真人</p>','https://rateyourmusic.com/release/album/stars/moon/')).toThrow(/验证/);
  expect(()=>parseCapturedPage('rym','<title>Error 1015</title><p>Too Many Requests</p>','https://rateyourmusic.com/release/album/stars/moon/')).toThrow(/验证/);
  const captured=parseCapturedPage('rym','<!doctype html><html><head><title>The Same Place by The Olivia Tremor Control (Album): Rate Your Music</title></head><body><div class="album_title">The Same Place</div><table class="album_info"><tr><th class="info_hdr">Artist</th><td><a class="artist">The Olivia Tremor Control</a></td></tr><tr><th class="info_hdr">Released</th><td>23 October 2026</td></tr><tr><th class="info_hdr">RYM Rating</th><td><span class="avg_rating">3.74</span> / 5.0 from <span class="num_ratings">3,000</span> ratings</td></tr><tr><th class="info_hdr">Descriptors</th><td>psychedelic, warm</td></tr></table></body></html>','https://rateyourmusic.com/release/album/the-olivia-tremor-control/the-same-place/');
  expect(captured.albums[0]).toMatchObject({artist:'The Olivia Tremor Control',title:'The Same Place',descriptors:['psychedelic','warm']});
  expect(captured.albums[0]?.sources[0]).toMatchObject({score:3.74,votes:3000,detailCaptured:true});
  const cf2026Html = `<!doctype html><html><head><title>请稍候…</title></head><body><div class="main-wrapper _3961bdf00ab8f0f0a93fbceb"><div class="main-content"><h2 id="_f508c0b7a1df6913cf00befc">正在进行安全验证</h2><p id="_8fb1c6215bf34da16a0e8dad">本网站使用安全服务防护恶意自动程序。在验证您不是自动程序期间，将显示此页面。</p><div id="_39f7e504bff38c60e7f3fafd"><div></div><input type="hidden" name="cf-turnstile-response" id="cf-chl-widget-w1c7t_response"></div></div><div class="footer"><div class="ray-id">Ray ID: <code>a610f298fe66b728</code></div><a href="https://www.cloudflare.com?utm_source=challenge&utm_campaign=m">Cloudflare</a></div></div></body></html>`;
  expect(()=>parseChart('aoty',cf2026Html,aotyUrl)).toThrow(/验证/);
  expect(()=>parseChart('aoty','<html><body><noscript>Enable JavaScript and cookies to continue</noscript></body></html>',aotyUrl)).toThrow(/验证/);
 });
 it('merges editorial picks with authoritative scored sources within 60 days, matches edition suffixes, and upgrades editorial dates',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-editorial-merge-'));const store=new Store(dir);
  try{
   // 1. Editorial pick arrives with review post date (Nov 13) + Deluxe Edition suffix
   const bcCapture={
    source:'bandcamp_daily',
    pageUrl:'https://daily.bandcamp.com/album-of-the-day',
    observedAt:'2026-11-13T10:00:00Z',
    warnings:[],
    albums:[{
     id:'bc-temp-id',
     artist:'Stars',
     title:'Moon (Deluxe Edition)',
     releaseDate:'2026-11-13',
     format:'LP' as const,
     genres:['Album Of The Day','Indie Pop'],
     excluded:false,
     sources:[{
      source:'bandcamp_daily',
      url:'https://daily.bandcamp.com/album-of-the-day/stars-moon',
      score:null,
      scale:10,
      votes:null,
      editorialPick:true,
      observedAt:'2026-11-13T10:00:00Z',
      status:'ok' as const,
      collectionMethod:'browser-capture' as const
     }]
    }]
   };
   expect(saveCapture(store,bcCapture)).toMatchObject({added:1,updated:0});

   // 2. Authoritative AOTY arrives 14 days earlier (Oct 30) -> merges cleanly & upgrades releaseDate to Oct 30
   const merged=saveCapture(store,parseChart('aoty',aotyChart,aotyUrl));
   expect(merged).toMatchObject({added:0,updated:1});
   expect(store.albums()).toHaveLength(1);
   expect(store.albums()[0]).toMatchObject({releaseDate:'2026-10-30',genres:['Indie Pop']});
   expect(store.albums()[0]?.sources).toHaveLength(2);

   // 3. Standalone editorial-only album is corroborated against official catalog (iTunes)
   saveCapture(store,{
    source:'stereogum',
    pageUrl:'https://stereogum.com/category/reviews/album-of-the-week/',
    observedAt:'2026-11-18T10:00:00Z',
    warnings:[],
    albums:[{
     id:'sg-1',
     artist:'Danz CM',
     title:'The Interdimensional Music',
     releaseDate:'2026-11-17',
     format:'Unknown' as const,
     genres:['Synth-Pop'],
     excluded:false,
     sources:[{
      source:'stereogum',
      url:'https://stereogum.com/2026/11/danz-cm/',
      score:null,
      scale:10,
      votes:null,
      editorialPick:true,
      observedAt:'2026-11-18T10:00:00Z',
      status:'ok' as const,
      collectionMethod:'browser-capture' as const
     }]
    }]
   });

   const stats=await autoCorroborateAlbums(store,{
    catalogDelayMs:0,
    maxWikidataUrls:0,
    now:new Date('2026-11-20T12:00:00Z'),
    fetchImpl:(async()=>new Response(JSON.stringify({
     results:[{
      artistName:'Danz CM',
      collectionName:'The Interdimensional Music',
      collectionType:'Album',
      trackCount:11,
      releaseDate:'2026-11-13T08:00:00Z',
      artworkUrl100:'https://is1-ssl.mzstatic.com/image/thumb/100x100bb.jpg'
     }]
    }),{status:200})) as unknown as typeof fetch
   });
   expect(stats.datesOrFormatsFilled).toBe(1);
   const corroborated=store.albums().find(a=>a.artist==='Danz CM');
   expect(corroborated).toMatchObject({
    releaseDate:'2026-11-13',
    format:'LP',
    coverUrl:'https://is1-ssl.mzstatic.com/image/thumb/300x300bb.jpg'
   });
  }finally{store.close();rmSync(dir,{recursive:true,force:true});}
 });
});


describe('tag provenance on capture', () => {
 const observedAt = '2026-11-26T00:00:00.000Z';
 const observation = (source: string): Observation => ({
  source, observedAt, url: 'https://example.test/chart', score: null, scale: 0, votes: null, status: 'ok'
 });
 const album = (overrides: Partial<Album> = {}): Album => ({
  id: 'record', artist: 'Night Atlas', title: 'Glass Lake', releaseDate: '2026-11-25',
  format: 'LP', excluded: false, genres: [], sources: [], ...overrides
 });
 const capture = (source: string, record: ReturnType<typeof album>) => ({
  source, observedAt, pageUrl: 'https://example.test/chart', warnings: [], albums: [record]
 });

 it('backfills unnormalized source words and keeps them isolated across sparse refreshes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-provenance-'));
  const store = new Store(dir);
  try {
   saveCapture(store, capture('rym', album({
    genres: ['dream pop'], sources: [{ ...observation('rym'), descriptors: ['Sparkling'] }]
   })));
   saveCapture(store, capture('aoty', album({
    genres: ['art pop'], descriptors: ['Introspective'], sources: [observation('aoty')]
   })));
   saveCapture(store, capture('rym', album({ sources: [observation('rym')] })));
   const [record] = store.albums();
   expect(record?.sources).toHaveLength(2);
   expect(record?.sources).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: 'rym', rawGenres: ['dream pop'], rawDescriptors: ['Sparkling'], tagEvidenceLevel: 'album' }),
    expect.objectContaining({ source: 'aoty', rawGenres: ['art pop'], rawDescriptors: ['Introspective'], tagEvidenceLevel: 'album' })
   ]));
   expect(store.database.prepare("SELECT name FROM sqlite_schema WHERE name = 'album_tags'").get()).toBeUndefined();
  } finally {
   store.close();
   rmSync(dir, { recursive: true, force: true });
  }
 });

 it('deduplicates tag evidence by source and level when merging album records', () => {
  const observationWithTags = {
   ...observation('rym'), rawGenres: ['dream pop'], rawDescriptors: ['Sparkling'], tagEvidenceLevel: 'album' as const
  };
  const artistTags = { source: 'artist_metadata', level: 'artist' as const, observedAt, rawGenres: ['art pop'] };
  const albumTags = { source: 'musicbrainz_release_group', level: 'album' as const, observedAt, rawGenres: ['dream pop'] };
  const result = dedupeCollaborativeAlbums([
   album({ sources: [observationWithTags], enrichmentTags: [artistTags, albumTags] }),
   album({
    id: 'duplicate', sources: [{ ...observation('rym'), observedAt: '2026-11-27T00:00:00.000Z' }],
    enrichmentTags: [artistTags, { ...albumTags, rawGenres: ['dream pop', 'shoegaze'] }]
   })
  ]);
  expect(result.mergedCount).toBe(1);
  expect(result.albums[0]?.sources).toEqual([expect.objectContaining({
   rawGenres: ['dream pop'], rawDescriptors: ['Sparkling'], tagEvidenceLevel: 'album'
  })]);
  expect(result.albums[0]?.enrichmentTags).toEqual([
   artistTags, { ...albumTags, rawGenres: ['dream pop', 'shoegaze'] }
  ]);
 });

 it('keeps album-level subgenre evidence when a later specialist refresh only has a weak prior', () => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-weak-prior-'));
  const store = new Store(dir);
  try {
   const source = 'angry_metal_guy';
   saveCapture(store, capture(source, album({
    genres: ['Black Metal'], sources: [{ ...observation(source), rawGenres: ['Black Metal'], tagEvidenceLevel: 'album' }]
   })));
   saveCapture(store, capture(source, album({
    genres: ['Metal'], sources: [{ ...observation(source), rawGenres: ['Metal'], tagEvidenceLevel: 'media-prior' }]
   })));
   expect(store.albums()[0]?.sources[0]).toMatchObject({ rawGenres: ['Black Metal'], tagEvidenceLevel: 'album' });
  } finally {
   store.close();
   rmSync(dir, { recursive: true, force: true });
  }
 });

 it('isolates genre and descriptor evidence channels and downgrades legacy tagEvidenceLevel without over-promoting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'capture-split-evidence-'));
  const store = new Store(dir);
  try {
   const source = 'angry_metal_guy';
   saveCapture(store, capture(source, album({
    genres: ['Metal'],
    sources: [{ ...observation(source), rawGenres: ['Metal'], tagEvidenceLevel: 'media-prior' }]
   })));
   saveCapture(store, capture(source, album({
    descriptors: ['Atmospheric'],
    sources: [{ ...observation(source), observedAt: '2026-11-27T00:00:00.000Z', rawDescriptors: ['Atmospheric'], tagEvidenceLevel: 'album' }]
   })));
   expect(store.albums()[0]?.sources[0]).toMatchObject({
    rawGenres: ['Metal'],
    rawDescriptors: ['Atmospheric'],
    genreEvidenceLevel: 'media-prior',
    descriptorEvidenceLevel: 'album',
    tagEvidenceLevel: 'media-prior'
   });

   store.database.prepare(`
    INSERT INTO artist_metadata (artist_norm, artist_name, genres_json, status, updated_at)
    VALUES (?, ?, ?, 'manual', ?)
   `).run('nightatlas', 'Night Atlas', '["doom metal"]', observedAt);
   await autoCorroborateAlbums(store, {
    maxCatalogLookups: 0,
    maxWikidataUrls: 0,
    maxMusicBrainzLookups: 0,
    now: new Date(observedAt)
   });
   expect(store.albums()[0]?.genres).toEqual(['Metal', 'Doom Metal']);

   const deduped = dedupeCollaborativeAlbums([
    album({ sources: [{ ...observation(source), rawDescriptors: ['Atmospheric'], tagEvidenceLevel: 'album' }] }),
    album({
     id: 'duplicate',
     sources: [{ ...observation(source), observedAt: '2026-11-27T00:00:00.000Z', rawGenres: ['Metal'], tagEvidenceLevel: 'media-prior' }]
    })
   ]);
   expect(deduped.albums[0]?.sources[0]).toMatchObject({
    rawGenres: ['Metal'],
    rawDescriptors: ['Atmospheric'],
    genreEvidenceLevel: 'media-prior',
    descriptorEvidenceLevel: 'album',
    tagEvidenceLevel: 'media-prior'
   });
  } finally {
   store.close();
   rmSync(dir, { recursive: true, force: true });
  }
 });
});
