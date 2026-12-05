'use client';
import LiveScores from './live-scores';
import {useEffect,useMemo,useState} from 'react';
import NewsCard from './news-card';
import SiteNav,{TAB_KEY} from './site-nav';
import {FixtureGroups} from './fixture-row';
import {Skeleton,StatePanel} from './mt-ui';
import CompetitionPicker from './competition-picker';
import LeaguesDirectory from './leagues-directory';
import GlobalSearch from './global-search';
import {useTimeZone} from './local-time';
import {useMatchday,MatchdaySelector} from './use-matchday';
import {routeToken} from '@/lib/football/consumer.mjs';
import {ArrowUpRight,Search,ChevronRight} from 'lucide-react';
import SportBanner from './sport-banner';
import MatchShowcase,{type Slide} from './match-showcase';
import {footballSlides,basketballSlides,orderSlides} from '@/lib/showcase-slides.mjs';
import {useFavouriteLeagues} from './use-favourite-leagues';
import DailyPicks,{type DailyPick} from './daily-picks';
import BasketballDay,{useBasketballDay} from './basketball-day';
const LIVE_ST=new Set(['1H','2H','HT','ET','BT','P','LIVE','IN_PLAY','PAUSED']);
const SPORTS:[string,string][]=[['','All sports'],['football','Football'],['basketball','Basketball']];
type RecordData=Record<string,any>;
const PAGE:Record<string,[string,string]>={Live:['Live scores','Matches in progress and recently finished, from Mnemba’s live feeds. Refreshes automatically.'],Fixtures:['Fixtures','Every covered match, grouped by competition. Kickoff times are shown in your timezone.'],Leagues:['Leagues','Discover competitions worldwide. Each card shows how much recorded data we hold.'],News:['News','Football news from trusted publishers, summarised. Every story links to its original source.'],'Teams & Players':['Teams and players','Find teams, players and competitions with their full names and recorded history.']};
export default function IntelligenceWorkspace(){
 const {filters,change,ready,query}=useMatchday(),{tab,q,status,competition,sport}=filters;
 const dayTab=['Predictions','Fixtures'].includes(tab),showFootball=sport!=='basketball',showBasketball=sport!=='football'&&!competition;
 const bb=useBasketballDay(query,ready&&dayTab&&showBasketball),bbCounts=bb.data?.counts;
 const setTab=(tab:string)=>change({tab}),setQ=(q:string)=>change({q}),setStatus=(status:string)=>change({status}),setCompetition=(competition:string)=>change({competition});
 const [data,setData]=useState<RecordData|null>(null),[detail,setDetail]=useState<RecordData|null>(null),[catalog,setCatalog]=useState<RecordData>({}),[error,setError]=useState(''),[matchError,setMatchError]=useState(''),[attempt,setAttempt]=useState(0),[matchday,setMatchday]=useState<RecordData|null>(null);const {zone}=useTimeZone();
 useEffect(()=>{if(!ready)return;const controller=new AbortController();let fails=0,timer:ReturnType<typeof setTimeout>|undefined;
 // Refresh every 60 s while visible (new forecasts and scores appear without reloading); back off after failures.
 async function load(){try{const r=await fetch('/api/intelligence?view=matchday&'+query,{signal:controller.signal});if(!r.ok)throw Error(`Matches could not be loaded (HTTP ${r.status}).`);const result=await r.json() as RecordData;setMatchday({...result,query,loadedAt:Date.now()});setMatchError('');fails=0;}catch(e){if(controller.signal.aborted)return;fails++;setMatchError(e instanceof Error&&e.message.startsWith('Matches')?e.message:'Matches could not be loaded. Check your connection.');}finally{if(!controller.signal.aborted)timer=setTimeout(()=>{if(document.hidden)timer=setTimeout(tick,60000);else void load();},Math.min(300000,60000*2**fails));}}
 const tick=()=>{if(document.hidden)timer=setTimeout(tick,60000);else void load();};void load();return()=>{controller.abort();if(timer)clearTimeout(timer);};},[query,ready,attempt]);
 useEffect(()=>{let active=true;const controller=new AbortController();async function load(){try{/* The home page shows six stories: the news view with a limit (~1 s) replaces the overview (~0.5 MB, 17-29 s measured). */const [o,c]=await Promise.all(['news&limit=6','catalog'].map(async view=>{const r=await fetch('/api/intelligence?view='+view+'&timezone='+encodeURIComponent(zone??'UTC'),{signal:controller.signal});if(!r.ok)throw Error('Football data is temporarily unavailable. Please retry shortly.');return r.json() as Promise<RecordData>;}));if(active){setData({news:o.articles??[]});setCatalog(c);setError('');}}catch(e){if(active)setError(String(e));}}void load();const timer=setInterval(()=>{if(!document.hidden)void load();},60000);return()=>{active=false;controller.abort();clearInterval(timer);};},[zone]);
 useEffect(()=>{if(tab!=='News')return;void fetch('/api/intelligence?view=news').then(r=>{if(!r.ok)throw Error('News unavailable.');return r.json() as Promise<RecordData>;}).then(setDetail).catch(()=>setError('News unavailable.'));},[tab]);
 const current=matchday?.query===query?matchday:null,insights=current?.picks??[];
 // Live scores at 10 s while a listed football match is in play: the shared live board (stored data from the live
 // worker; visitors never call providers). One request at a time, paused while hidden, immediate on return, backoff
 // after failures. A board record replaces a listed one only when its provider observation is newer.
 const [board,setBoard]=useState<RecordData|null>(null),hasLive=(current?.fixtures??[]).some((f:RecordData)=>LIVE_ST.has(String(f.status)));
 useEffect(()=>{if(!hasLive||!dayTab)return;let alive=true,busy=false,fails=0,timer:ReturnType<typeof setTimeout>|undefined;const ctl=new AbortController();
  const tick=async()=>{if(!alive||busy)return;if(document.hidden){timer=setTimeout(tick,10000);return;}busy=true;try{const r=await fetch('/api/intelligence?view=live',{signal:ctl.signal,cache:'no-store'});if(!r.ok)throw Error(String(r.status));setBoard(await r.json() as RecordData);fails=0;}catch{if(ctl.signal.aborted)return;fails++;}finally{busy=false;if(alive)timer=setTimeout(tick,Math.min(60000,10000*2**fails));}};
  const onVisible=()=>{if(!document.hidden&&!busy){clearTimeout(timer);void tick();}};document.addEventListener('visibilitychange',onVisible);void tick();
  return()=>{alive=false;ctl.abort();clearTimeout(timer);document.removeEventListener('visibilitychange',onVisible);};},[hasLive,dayTab]);
 const fixtures=useMemo(()=>{const index=new Map<string,RecordData>();for(const k of ['live','delayed','finished'])for(const f of (board?.[k]??[]) as RecordData[])index.set(f.canonicalId??f.id,f);
  return ((current?.fixtures??[]) as RecordData[]).map(f=>{const l=index.get(f.canonicalId??f.id);return l&&Number(l.observedAt??0)>=Number(f.observedAt??0)?{...f,status:l.status,homeScore:l.homeScore,awayScore:l.awayScore,elapsed:l.elapsed,liveLabel:l.liveLabel,observedAt:l.observedAt}:f;});},[current,board]);
 // Sport order: the sport with live or upcoming games first (finished overnight NBA games no longer push football down).
 const active=(xs:RecordData[],fin:(x:RecordData)=>boolean)=>xs.some(x=>!fin(x)),footballActive=active(fixtures,(f)=>['FT','FINISHED','AET','PEN','AWD','WO','CANC','PST'].includes(f.status)),basketballActive=active(bb.data?.games??[],(g)=>g.phase==='finished');
 const {favourites}=useFavouriteLeagues(),bbGames=bb.data?.games;
 const slides=useMemo(()=>orderSlides([...(showFootball?footballSlides(fixtures,favourites):[]),...(showBasketball?basketballSlides(bbGames??[]):[])]) as Slide[],[fixtures,bbGames,showFootball,showBasketball,favourites]);
 const showcaseLoading=(showFootball&&!current&&!matchError)||(showBasketball&&!bb.data&&!bb.error);
 const basketballFirst=showBasketball&&(!showFootball||(basketballActive&&!footballActive));
 return <div className="intel"><SiteNav active={TAB_KEY[tab]??'home'} onTab={t=>change({tab:t})}/>
 <main className="intel-main"><div className="mt-utility"><a className="mt-search-entry" href="/football/search"><Search aria-hidden="true" size={18}/><span>Search teams, leagues, news</span></a><a className="mt-btn" href="/football/shortlists">Saved picks</a><a className="mt-btn mt-btn-quiet" href="/football/predictions">Prediction history</a></div>
 {tab!=='Predictions'&&<section className="intel-heading"><div className="intel-eyebrow">{dayTab?(sport==="basketball"?"BASKETBALL":sport==="football"?"FOOTBALL":"FOOTBALL · BASKETBALL"):"FOOTBALL"}</div><h1>{PAGE[tab]?.[0]??'Football'}</h1><p>{PAGE[tab]?.[1]}</p></section>}{['Predictions','Fixtures'].includes(tab)&&<><MatchdaySelector filters={filters} change={change}/><div className="mt-sport-filter" role="group" aria-label="Sport">{SPORTS.map(([k,label])=><button key={k||'all'} type="button" aria-pressed={sport===k} onClick={()=>change({sport:k})}>{label}</button>)}</div><MatchCounts current={current} showFootball={showFootball} showBasketball={showBasketball} bb={bbCounts}/><ActiveFilters filters={filters} change={change} catalog={catalog}/></>}
 {error&&tab!=='Predictions'&&<div className="intel-notice" role="status">{error}</div>}
 {tab==='Predictions'&&showFootball&&insights.length>0&&<DailyPicks picks={insights as DailyPick[]} experimental={[]}/>}
 {tab==='Predictions'&&(slides.length?<><h1 className="mt-visually-hidden">Mnemba Tips matchday</h1><MatchShowcase slides={slides}/></>:<SportBanner sport={sport==='basketball'?'basketball':'football'} text={showcaseLoading?'Loading matches…':'No matches for this date and these filters. Choose another date or clear a filter.'}/>)}
 {tab==='Live'&&<LiveScores/>}
 {tab==='Teams & Players'&&<GlobalSearch/>}
 {['Predictions','Fixtures'].includes(tab)&&<section className="mt-matches" aria-labelledby="matches-title"><div className="intel-section-title"><h2 id="matches-title">Matches &amp; analysis</h2>{tab==='Predictions'?<a href="/football/shortlists">Published picks <ChevronRight size={16}/></a>:null}</div><div className="intel-filters"><label><Search size={17}/><input aria-label="Search fixtures" placeholder="Search teams or competitions" value={q} onChange={e=>setQ(e.target.value)}/></label><CompetitionPicker competitions={catalog.competitions??[]} value={competition} onChange={setCompetition}/><select aria-label="Match status" value={status} onChange={e=>setStatus(e.target.value)}><option value="">All matches</option><option value="live">Live now</option><option value="NS">Not started</option><option value="FT">Finished</option><option value="PST">Postponed</option></select></div>
 {matchError&&<StatePanel kind="error" title={current?'Showing the last loaded matches':'Matches could not be loaded'} action={<button type="button" className="mt-btn" onClick={()=>{setMatchError('');setAttempt(a=>a+1);}}>Retry</button>}>{matchError}{current?.loadedAt?` Last updated ${new Date(current.loadedAt).toLocaleTimeString()}.`:''}</StatePanel>}
 {basketballFirst&&showBasketball&&<div className="mt-sport-block"><div className="mt-sport-head"><h3><span className="mt-sport-tag">Basketball</span> NBA</h3><a href="/basketball">NBA centre <ChevronRight size={16}/></a></div><BasketballDay data={bb.data} error={bb.error}/></div>}
 {showFootball&&<FixtureGroups key={query} fixtures={fixtures as Parameters<typeof FixtureGroups>[0]["fixtures"]}/>}{!basketballFirst&&showBasketball&&<div className="mt-sport-block"><div className="mt-sport-head"><h3><span className="mt-sport-tag">Basketball</span> NBA</h3><a href="/basketball">NBA centre <ChevronRight size={16}/></a></div><BasketballDay data={bb.data} error={bb.error}/></div>}{showFootball&&!fixtures.length&&!matchError&&(!current||current.loading?<StatePanel kind="loading" title={!current?'Loading matches…':'Preparing this matchday…'}/>:<StatePanel kind="empty" title={`No football matches ${current.range.from===current.range.to?`on ${current.range.from}`:`from ${current.range.from} to ${current.range.to}`}`}>No fixtures in available coverage match this date{filters.competition||filters.q||filters.status?' and these filters':''}. Choose another date or clear a filter.</StatePanel>)}</section>}
 {tab==='Predictions'&&<GlobalSearch/>}
 {tab==='Leagues'&&<><p><a href="/football/coverage">View actual fixture and prediction coverage →</a></p><LeaguesDirectory competitions={catalog.competitions??[]} onFixtures={ids=>change({competition:ids.join(','),tab:'Fixtures',q:''})}/></>}
 {['Predictions','News'].includes(tab)&&<><div className="intel-section-title"><h2>{tab==='News'?'Latest':'Beyond the scoreline'}</h2>{tab!=='News'&&<button onClick={()=>setTab('News')}>All stories <ArrowUpRight size={16}/></button>}</div><div className="intel-news">{(tab==='News'?detail?.articles:data?.news)?.slice(0,tab==='News'?100:6).map((n:RecordData)=><NewsCard key={n.id} article={n}/>)}</div>{tab==='News'&&(error&&!detail?<StatePanel kind="error" title="News is unavailable right now">Please try again in a moment.</StatePanel>:!detail?<Skeleton lines={4} label="Loading news"/>:!detail.articles?.length&&<StatePanel kind="empty" title="No stories yet">Publishers have not supplied football stories we can summarise for this period. Check back after the next update.</StatePanel>)}</>}
 <footer className="intel-footer"><span className="intel-symbol">M·</span><p>Football, with perspective.<br/><span>Predictions are estimates, never guarantees. Scores are recorded snapshots, not an official live feed.</span><br/><small>Fixture data: OpenFootball and participating providers. Badge metadata: <a href="https://www.thesportsdb.com" target="_blank" rel="noreferrer">TheSportsDB</a>; club marks remain their owners’ property.</small></p></footer>
 </main></div>;
}

/** Counts from one canonical cohort (the listed matches): exclusive categories, qualifying picks reported separately. */
function MatchCounts({current,showFootball,showBasketball,bb}:{current:RecordData|null;showFootball:boolean;showBasketball:boolean;bb?:RecordData}){
 if(!current)return <p role="status" className="mt-summary">Loading matches…</p>;
 const c=current.summary?.cards,day=current.range.from===current.range.to?current.range.from:`${current.range.from} → ${current.range.to}`;
 return <div className="mt-counts" role="status"><p className="mt-summary"><strong>{day}</strong> · {current.range.zone}</p><ul>
  {showFootball&&c&&<li><span className="mt-sport-tag">Football</span> <strong>{c.matches}</strong> matches · <strong>{c.analysed}</strong> with analysis · {c.awaiting} awaiting analysis · {c.missing} not enough data{c.unconfirmed?` · ${c.unconfirmed} time unconfirmed`:''}{c.none?` · ${c.none} without a pre-match forecast`:''}{c.duplicate?` · ${c.duplicate} possible duplicate ${c.duplicate===1?'listing':'listings'} (not counted)`:''} · <strong>{current.picksTotal??0}</strong> qualifying {current.picksTotal===1?'pick':'picks'}</li>}
  {showBasketball&&bb&&<li><span className="mt-sport-tag">Basketball</span> <strong>{bb.games}</strong> games · <strong>{bb.forecastBeforeTipoff}</strong> with analysis{bb.awaitingForecast?` · ${bb.awaitingForecast} awaiting analysis`:''}{bb.insufficientEvidence?` · ${bb.insufficientEvidence} not enough data`:''}{bb.notForecast?` · ${bb.notForecast} without a pre-tip forecast`:''} · <strong>{bb.qualifying}</strong> qualifying {bb.qualifying===1?'pick':'picks'}</li>}
 </ul></div>;
}
/** Every active filter, each removable, plus one reset to Today · All sports · All leagues. */
function ActiveFilters({filters,change,catalog}:{filters:RecordData;change:(p:RecordData)=>void;catalog:RecordData}){
 const chips:[string,string,RecordData][]=[];
 if(filters.day&&filters.day!=='today')chips.push(['day',`Date: ${filters.day==='custom'||filters.day==='date'?`${filters.from}${filters.to?` → ${filters.to}`:''}`:filters.day}`,{day:'today',from:'',to:''}]);
 if(filters.sport)chips.push(['sport',`Sport: ${filters.sport}`,{sport:''}]);
 if(filters.competition)chips.push(['competition',`League: ${(catalog.competitions??[]).find((c:RecordData)=>(c.providerIds??[c.id]).join(',')===filters.competition)?.name??'selected league'}`,{competition:''}]);
 if(filters.status)chips.push(['status',`Status: ${({live:'Live now',NS:'Not started',FT:'Finished',PST:'Postponed'} as RecordData)[filters.status]??filters.status}`,{status:''}]);
 if(filters.q)chips.push(['q',`Search: “${filters.q}”`,{q:''}]);
 if(!chips.length)return null;
 return <p className="mt-active-filters" aria-label="Active filters">{chips.map(([k,label,patch])=><button key={k} type="button" className="mt-chip" onClick={()=>change(patch)} aria-label={`Remove ${label}`}>{label} ×</button>)}<button type="button" className="mt-chip mt-chip-reset" onClick={()=>change({day:'today',from:'',to:'',sport:'',competition:'',status:'',q:''})}>Reset to Today · All sports · All leagues</button></p>;
}
