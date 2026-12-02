'use client';
// Homepage basketball section: every NBA game in the selected matchday (same date, timezone and search filters as
// football), with score, period/clock, freshness, the selection recorded before tip-off (or the estimate and the
// specific limitation) and a link to the game page. Reads shared server data only; never triggers provider calls.
// Refresh: every 10 s while a game is live, otherwise every 60 s; one request at a time, paused while the page is
// hidden and refreshed immediately on return; 8 s timeout and exponential backoff after errors.
import {useEffect,useRef,useState} from 'react';
import {ChevronRight} from 'lucide-react';
import LocalTime from './local-time';
import {StatusTag,matchStatusKind,StatePanel} from './mt-ui';
type Side={id:string;name:string;abbreviation?:string};
type Pick={key:string;selection:string;label:string;probability:number;line?:number};
type Game={id:string;startsAt:number;status:string;phase:'upcoming'|'live'|'finished';period:number|null;clock:string|null;home:Side;away:Side;homeScore:number|null;awayScore:number|null;overtime:number;observedAt:number|null;
 prediction:{home:number;margin:number;total:number;selection:{state:string;pick?:Pick;reason?:string}|null}|null;result:{winnerCorrect:boolean;selection:(Pick&{result:string})|null}|null;limitation:string|null};
export type BasketballDayData={games:Game[];counts:Record<string,number>;liveCheckedAt:number|null;note:string;query?:string;receivedAt?:number};
export function nextDelay(data:BasketballDayData|null,failures:number){if(failures)return Math.min(300000,10000*2**failures);return data?.games.some(g=>g.phase==='live')?10000:60000;}
const pct=(p:number)=>`${Math.round(p*100)}%`;
function periodLabel(g:Game){if(g.status==='HT')return 'Half-time';if(g.phase!=='live')return undefined;const p=g.period??0;return `${p>4?`OT${p-4>1?p-4:''}`:`Q${p}`}${g.clock?` ${g.clock}`:''}`;}
function Badge({side}:{side:Side}){return <span className="mt-bb-badge" aria-hidden="true">{(side.abbreviation??side.name).slice(0,3)}</span>;}
function Analysis({g}:{g:Game}){
 const sel=g.prediction?.selection,res=g.result?.selection;
 if(sel?.state==='qualifying'&&sel.pick)return <span className="mt-analysis-chip mt-analysis-full" title="Selection recorded before tip-off">{sel.pick.label} · {pct(sel.pick.probability)}{res?` · ${res.result==='correct'?'Correct':res.result==='incorrect'?'Incorrect':res.result==='push'?'Push':'Pending'}`:''}</span>;
 if(g.prediction){const fav=g.prediction.home>=0.5;return <span className="mt-analysis-chip mt-analysis-provisional" title={sel?.reason??'Estimate only: no validated market qualifies'}>Estimate · {fav?g.home.abbreviation??g.home.name:g.away.abbreviation??g.away.name} {pct(fav?g.prediction.home:1-g.prediction.home)} · total {Math.round(g.prediction.total)}</span>;}
 return g.limitation?<span className="mt-analysis-chip mt-analysis-waiting" title={g.limitation}>{g.phase==='upcoming'?'Awaiting forecast':'No forecast'}</span>:null;
}
export function BasketballRow({g}:{g:Game}){
 const status=g.status==='LIVE'?'LIVE':g.status,kind=matchStatusKind(status,undefined,g.startsAt),scored=g.homeScore!=null&&g.awayScore!=null&&g.phase!=='upcoming';
 return <a className="mt-fixture-row" href={`/basketball/game/${encodeURIComponent(g.id)}`}>
  <span className="mt-fixture-when"><LocalTime fixture={{startsAt:g.startsAt}}/>{kind!=='scheduled'&&<StatusTag kind={kind} label={g.phase==='finished'&&g.overtime?'Final (OT)':periodLabel(g)}/>}<Analysis g={g}/></span>
  <span className="mt-fixture-team mt-fixture-home"><span className="mt-team-name mt-clamp-2">{g.home.name}</span><Badge side={g.home}/></span>
  <span className="mt-fixture-score" aria-label={scored?`Score ${g.homeScore} to ${g.awayScore}`:undefined}>{scored?`${g.homeScore} : ${g.awayScore}`:'vs'}</span>
  <span className="mt-fixture-team mt-fixture-away"><Badge side={g.away}/><span className="mt-team-name mt-clamp-2">{g.away.name}</span></span>
  <ChevronRight className="mt-fixture-go" aria-hidden="true" size={20}/>
 </a>;
}
export function useBasketballDay(query:string,ready:boolean){
 const [data,setData]=useState<BasketballDayData|null>(null),[error,setError]=useState('');const busy=useRef(false),fails=useRef(0);
 useEffect(()=>{if(!ready)return;let timer:ReturnType<typeof setTimeout>|undefined,alive=true,last:BasketballDayData|null=null;
  const schedule=()=>{clearTimeout(timer);if(alive&&!document.hidden)timer=setTimeout(load,nextDelay(last,fails.current));};
  async function load(){if(busy.current||document.hidden)return;busy.current=true;try{const r=await fetch('/api/intelligence?view=basketball-day&'+query,{signal:AbortSignal.timeout(8000),cache:'no-store'});if(!r.ok)throw Error('Basketball data is temporarily unavailable.');const d=await r.json() as BasketballDayData;last={...d,query,receivedAt:Date.now()};if(alive){setData(last);setError('');}fails.current=0;}catch(e){fails.current++;if(alive)setError(String((e as Error).message||e));}finally{busy.current=false;schedule();}}
  const onVisible=()=>{if(!document.hidden){clearTimeout(timer);void load();}};
  document.addEventListener('visibilitychange',onVisible);void load();
  return()=>{alive=false;clearTimeout(timer);document.removeEventListener('visibilitychange',onVisible);};},[query,ready]);
 return {data:data?.query===query?data:null,error};
}
export default function BasketballDay({data,error}:{data:BasketballDayData|null;error:string}){
 if(!data)return error?<StatePanel kind="error" title="Basketball is unavailable right now">{error}</StatePanel>:<StatePanel kind="loading" title="Loading basketball…"/>;
 const c=data.counts,checked=data.liveCheckedAt&&data.receivedAt?Math.max(0,Math.round((data.receivedAt-data.liveCheckedAt)/60000)):null;
 if(!data.games.length)return <StatePanel kind="empty" title="No NBA games on this date">Choose another date to see basketball fixtures and results.</StatePanel>;
 return <section className="mt-fixture-group" aria-label="NBA">
  <header className="mt-fixture-group-head"><span className="mt-bb-league">NBA</span><span className="mt-group-tail"><small>{c.games} {c.games===1?'game':'games'} · {c.forecastBeforeTipoff} forecast · {c.qualifying} qualifying</small></span></header>
  {data.games.map(g=><BasketballRow key={g.id} g={g}/>)}
  <p className="mt-bb-note">{data.note}{checked!=null&&data.games.some(g=>g.phase==='live')?` Live scores checked ${checked} min ago (provider polled every 60 s; this page refreshes every 10 s).`:''}</p>
 </section>;
}
