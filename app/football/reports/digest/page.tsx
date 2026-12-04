'use client';
import {useEffect,useState} from 'react';
import PublicNav from '@/components/public-nav';
type Tally={correct:number;incorrect:number;push:number;void:number;pending:number;unresolved:number;excluded:number;decisive:number;hitRate:number|null};
type Row={league:string;home:string;away:string;kickoff:number;selection:string;probability:number;publishedAt:number;ruleVersion:string;final:string|null;outcome:string;matchId:string};
type Group=Tally&{key:string;status:string;meanStatedProbability:number|null};
type Digest={date:string;timezone:string;cutoff:number;version:number;latestVersion:number;policy:string;overview:Tally&{distinctMatches:number;matchesWithForecast:number;matchesWithPrimaryPick:number;abstentions:number;missingForecasts:number};rows:Row[];leagues:Group[];markets:Group[];late:{date:string;home:string;away:string;selection:string;outcome:string;final:string|null;sport?:string;kind?:string;previously?:string|null}[];basketball:Tally&{predictions:number};improvement:{verdict:string};notes:string[];test?:boolean;unavailable?:boolean;error?:string};
const pct=(x:number|null)=>x==null?'n/a':`${Math.round(x*100)}%`;
/** Private stored daily digest, opened from the signed link in the report email. */
export default function DigestPage(){
 const [d,setD]=useState<Digest|null>(null),[state,setState]=useState<'loading'|'ok'|'denied'|'failed'>('loading'),[q,setQ]=useState('');
 useEffect(()=>{const p=new URLSearchParams(location.search),query=new URLSearchParams({view:'report-digest',id:p.get('id')??'',exp:p.get('exp')??'',sig:p.get('sig')??''}).toString();const c=new AbortController(),t=setTimeout(()=>c.abort(),10000);
  fetch(`/api/intelligence?${query}`,{signal:c.signal,cache:'no-store'}).then(async r=>{if(r.status===403){setState('denied');return;}const j=await r.json() as Digest;if(!r.ok||j.unavailable)throw Error();setQ(query);setD(j);setState('ok');}).catch(()=>setState('failed')).finally(()=>clearTimeout(t));return()=>{clearTimeout(t);c.abort();};},[]);
 const o=d?.overview;
 return <div className="intel"><main className="match-center"><PublicNav compact/>
  {state==='loading'&&<p className="mt-loading">Loading report…</p>}
  {state==='denied'&&<section className="intel-panel"><h1 className="mt-card-heading">Link expired or invalid</h1><p>Open the link from the most recent report email.</p></section>}
  {state==='failed'&&<section className="intel-panel"><p>The report could not be loaded.</p><button type="button" onClick={()=>location.reload()}>Retry</button></section>}
  {d&&o&&<>
   <section className="intel-panel"><h1 className="mt-card-heading">{d.test?'[TEST] ':''}Daily results · {d.date}</h1>
    <p className="mt-card-meta">{d.timezone} · generated {new Date(d.cutoff).toISOString()} · version {d.version}{d.latestVersion>d.version?` (a corrected version ${d.latestVersion} exists)`:''} · policy {d.policy}</p>
    <p><strong>{o.correct} correct, {o.incorrect} incorrect</strong> · hit rate {pct(o.hitRate)} of {o.decisive} decisive · {o.push} push · {o.void} void · {o.pending} pending · {o.unresolved} unresolved · {o.excluded} excluded</p>
    <p>Distinct matches {o.distinctMatches} · saved forecasts {o.matchesWithForecast} · published primary picks {o.matchesWithPrimaryPick} · abstentions {o.abstentions} · no forecast {o.missingForecasts}</p>
    <p>Basketball winner forecasts: {d.basketball.correct} correct, {d.basketball.incorrect} incorrect, {d.basketball.pending} pending.</p>
    <p>Model check: {d.improvement.verdict}</p>
    <p><a href={`/api/intelligence?${q}&format=csv`}>Download CSV</a></p></section>
   <section className="intel-panel"><h2 className="mt-card-heading">Primary picks ({d.rows.length})</h2><div className="table-scroll"><table><thead><tr>{['Kickoff (UTC)','League','Match','Pick','Chance','Published','Result'].map(h=><th key={h} scope="col">{h}</th>)}</tr></thead><tbody>{d.rows.map(r=><tr key={r.matchId}><td>{new Date(r.kickoff).toISOString().slice(0,16).replace('T',' ')}</td><td>{r.league}</td><td><a href={`/football/match/${encodeURIComponent(r.matchId)}`}>{r.home} v {r.away}</a></td><td>{r.selection}</td><td>{pct(r.probability)}</td><td>{new Date(r.publishedAt).toISOString().slice(11,16)} · {r.ruleVersion}</td><td>{r.outcome}{r.final?` (${r.final})`:''}</td></tr>)}</tbody></table></div></section>
   {d.late.length>0&&<section className="intel-panel"><h2 className="mt-card-heading">Carry-over: settled or corrected since the previous report</h2><p className="mt-card-meta">Earlier days’ matches whose verified result arrived, or was corrected, after that day’s report. Not included in this day’s totals.</p><ul>{d.late.map((l,i)=><li key={i}>{l.date} · {l.sport==='basketball'?'NBA':'Football'} · {l.home} v {l.away}: {l.selection} — {l.outcome}{l.final?` (${l.final})`:''}{l.kind==='correction'?` · corrected (previously ${l.previously})`:''}</li>)}</ul></section>}
   {([['Leagues (30 days)',d.leagues],['Markets (30 days)',d.markets]] as [string,Group[]][]).map(([title,list])=><section key={title} className="intel-panel"><h2 className="mt-card-heading">{title}</h2><div className="table-scroll"><table><thead><tr>{['Name','Decisive','Correct','Hit rate','Mean stated chance','Pending','Assessment'].map(h=><th key={h} scope="col">{h}</th>)}</tr></thead><tbody>{list.slice(0,40).map(g=><tr key={g.key}><td>{g.key}</td><td>{g.decisive}</td><td>{g.correct}</td><td>{pct(g.hitRate)}</td><td>{pct(g.meanStatedProbability)}</td><td>{g.pending}</td><td>{g.status}</td></tr>)}</tbody></table></div></section>)}
   <section className="intel-panel"><ul className="mt-supporting">{d.notes.map(n=><li key={n}>{n}</li>)}</ul></section>
  </>}
 </main></div>;
}
