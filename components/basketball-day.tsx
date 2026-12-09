'use client';
// Homepage basketball section: every NBA game in the selected matchday (same date, timezone and search filters as
// football), with score, period/clock, freshness, the selection recorded before tip-off (or the estimate and the
// specific limitation) and a link to the game page. Reads shared server data only; never triggers provider calls.
// Refresh: every 10 s while a game is live, otherwise every 60 s; one request at a time, paused while the page is
// hidden and refreshed immediately on return; 8 s timeout and exponential backoff after errors.
import {useEffect,useState} from 'react';
import {createPoller,liveDelay} from '@/lib/poller.mjs';
import {ChevronRight} from 'lucide-react';
import LocalTime from './local-time';
import {StatusTag,matchStatusKind,StatePanel} from './mt-ui';
import {formatChance,strengthLabels} from '@/lib/chance.mjs';
type Side={id:string;name:string;abbreviation?:string};
type Pick={key:string;selection:string;label:string;probability:number;line?:number};
type Game={id:string;startsAt:number;status:string;phase:'upcoming'|'live'|'finished';period:number|null;clock:string|null;home:Side;away:Side;homeScore:number|null;awayScore:number|null;overtime:number;observedAt:number|null;
 prediction:{home:number;margin:number;total:number;selection:{state:string;pick?:Pick;reason?:string}|null}|null;result:{winnerCorrect:boolean;selection:(Pick&{result:string})|null}|null;limitation:string|null};
export type BasketballDayData={games:Game[];counts:Record<string,number>;liveCheckedAt:number|null;note:string;query?:string;receivedAt?:number};
export function nextDelay(data:BasketballDayData|null,failures:number){return liveDelay(Boolean(data?.games.some(g=>g.phase==='live')),failures);}
const pct=(p:number)=>formatChance(p);
function periodLabel(g:Game){if(g.status==='HT')return 'Half-time';if(g.phase!=='live')return undefined;const p=g.period??0;return `${p>4?`OT${p-4>1?p-4:''}`:`Q${p}`}${g.clock?` ${g.clock}`:''}`;}
function Badge({side}:{side:Side}){return <span className="mt-bb-badge" aria-hidden="true">{(side.abbreviation??side.name).slice(0,3)}</span>;}
/** Same analysis line as football rows: strongest supported option and chance, up to two reasons, one limitation. */
function Analysis({g}:{g:Game}){
 const sel=g.prediction?.selection,res=g.result?.selection,started=g.phase!=='upcoming';
 if(g.prediction){
  const fav=g.prediction.home>=0.5,pick=sel?.pick??null,qualified=sel?.state==='qualifying'&&!!pick,lab=strengthLabels(pick?(sel?.state==='possible'?'most-likely':'preference'):'lean',qualified);
  const label=pick?pick.label:`${fav?g.home.name:g.away.name} to win`,p=pick?pick.probability:fav?g.prediction.home:1-g.prediction.home;
  const outcome=res?(res.result==='correct'?'Correct':res.result==='incorrect'?'Missed':res.result==='push'?'Void':null):started&&g.result&&!pick?(g.result.winnerCorrect?'Correct':'Missed'):null;
  const margin=g.prediction.margin;
  return <span className="mt-fixture-card" data-card="analysed"><span className="mt-card-pick"><span className="mt-card-kicker">{started?'Pre-tip · ':''}{lab.kicker}</span><strong className="mt-card-label">{label}</strong><span className="mt-card-pct">{pct(p)}</span>{outcome&&<span className={`mt-card-result mt-card-${outcome==='Correct'?'won':outcome==='Missed'?'lost':'push'}`}>{outcome}</span>}<span className={`mt-card-badge${qualified?' is-qualified':''}`}>{lab.badge}</span></span>
   <span className="mt-card-reasons">Expected margin {margin>=0?`${g.home.abbreviation??g.home.name} +${margin.toFixed(1)}`:`${g.away.abbreviation??g.away.name} +${(-margin).toFixed(1)}`} · expected total {Math.round(g.prediction.total)} points (incl. overtime)</span>
   <span className="mt-card-limit">{sel?.reason??g.limitation??'Estimate only: no validated market qualifies yet.'}</span></span>;
 }
 return <span className={`mt-fixture-card mt-card-${started?'none':'awaiting'}`} data-card={started?'none':'awaiting'}><span className="mt-card-kicker">{started?'No pre-tip forecast':'Awaiting forecast'}</span><span className="mt-card-limit">{g.limitation??(started?'No forecast was recorded before tip-off.':'The forecast is prepared before tip-off.')}</span></span>;
}
export function BasketballRow({g}:{g:Game}){
 const status=g.status==='LIVE'?'LIVE':g.status,kind=matchStatusKind(status,undefined,g.startsAt),scored=g.homeScore!=null&&g.awayScore!=null&&g.phase!=='upcoming';
 return <a className="mt-fixture-row" href={`/basketball/game/${encodeURIComponent(g.id)}`}>
  <span className="mt-fixture-when"><LocalTime fixture={{startsAt:g.startsAt}}/>{kind!=='scheduled'&&<StatusTag kind={kind} label={g.phase==='finished'&&g.overtime?'Final (OT)':periodLabel(g)}/>}</span>
  <span className="mt-fixture-team mt-fixture-home"><span className="mt-team-name mt-clamp-2">{g.home.name}</span><Badge side={g.home}/></span>
  <span className="mt-fixture-score" aria-label={scored?`Score ${g.homeScore} to ${g.awayScore}`:undefined}>{scored?`${g.homeScore} : ${g.awayScore}`:'vs'}</span>
  <span className="mt-fixture-team mt-fixture-away"><Badge side={g.away}/><span className="mt-team-name mt-clamp-2">{g.away.name}</span></span>
  <ChevronRight className="mt-fixture-go" aria-hidden="true" size={20}/>
  <Analysis g={g}/>
 </a>;
}
export function useBasketballDay(query:string,ready:boolean){
 const [data,setData]=useState<BasketballDayData|null>(null),[error,setError]=useState('');
 // A new poller per query: changing the date aborts the earlier request instead of waiting behind it.
 useEffect(()=>{if(!ready)return;const p=createPoller({
  request:async(signal:AbortSignal)=>{const r=await fetch('/api/intelligence?view=basketball-day&'+query,{signal,cache:'no-store'});if(!r.ok)throw Error('Basketball data is temporarily unavailable.');return {...(await r.json() as BasketballDayData),query,receivedAt:Date.now()};},
  delay:nextDelay,onData:(d:BasketballDayData)=>{setData(d);setError('');},onError:(e:Error)=>setError(String(e?.message||e))});
  return()=>p.stop();},[query,ready]);
 return {data:data?.query===query?data:null,error};
}
export default function BasketballDay({data,error}:{data:BasketballDayData|null;error:string}){
 if(!data)return error?<StatePanel kind="error" title="Basketball is unavailable right now">{error}</StatePanel>:<StatePanel kind="loading" title="Loading basketball…"/>;
 const c=data.counts,checked=data.liveCheckedAt&&data.receivedAt?Math.max(0,Math.round((data.receivedAt-data.liveCheckedAt)/60000)):null;
 if(!data.games.length)return <StatePanel kind="empty" title="No NBA games on this date">Choose another date to see basketball fixtures and results.</StatePanel>;
 return <section className="mt-fixture-group" aria-label="NBA">
  <header className="mt-fixture-group-head"><span className="mt-bb-league">NBA</span><span className="mt-group-tail"><small><span className="mt-sport-tag">Basketball</span> {c.games} {c.games===1?'game':'games'} · {c.forecastBeforeTipoff} forecast · {c.qualifying} qualifying</small></span></header>
  {data.games.map(g=><BasketballRow key={g.id} g={g}/>)}
  <p className="mt-bb-note">{data.note}{checked!=null&&data.games.some(g=>g.phase==='live')?` Live scores checked ${checked} min ago (provider polled every 60 s; this page refreshes every 10 s).`:''}</p>
 </section>;
}
