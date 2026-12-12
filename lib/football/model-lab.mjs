import {settleSpecial} from './special-markets.mjs';
import {gradeLive} from './live-grading.mjs';
import {originalAnalysis,scoreDistribution} from './temporal.mjs';
import {elo} from './model.mjs';
import {dixonColes,fitRho,probabilityMetrics} from './dixon-coles.mjs';
import {matchState} from './match-state.mjs';
import {compareForecast} from './forecast-history.mjs';
import {goalMarkets} from './markets.mjs';
import {digest} from './digest.mjs';
import {activeGoalCalibration,calibrateAnalysis,refreshGoalCalibration,GOAL_CAL} from './goal-calibration.mjs';
import {composeAnalysis,compositeGuard,COMPOSITE} from './composite.mjs';
const probabilities=cells=>cells.reduce((p,c)=>{p[c.home>c.away?0:c.home===c.away?1:2]+=c.probability;return p;},[0,0,0]);
/** Finished-match claims (known by asOf) reduced to the fields the models read; shared by the full memo and late captures. */
function slimFinals(rows,asOf,claims,slim,keys){for(const c of rows){
 const g=JSON.parse(c.value_json);if(!['FT','FINISHED'].includes(g.status)||!(g.startsAt<asOf))continue;
 (claims.get(c.entity_id)??claims.set(c.entity_id,[]).get(c.entity_id)).push({id:c.id,known_at:Number(c.known_at),training_allowed:Number(c.training_allowed)});
 keys.push([Number(c.known_at),String(c.id)]);
 slim.push({id:g.id,provider:g.provider,startsAt:g.startsAt,status:g.status,elapsed:g.elapsed,homeScore:g.homeScore,awayScore:g.awayScore,regulationScore:g.regulationScore,hasConflict:g.hasConflict,kickoffPrecision:g.kickoffPrecision,
  home:{id:g.home?.id,name:g.home?.name},away:{id:g.away?.id,name:g.away?.name},competition:{id:g.competition?.id},corners:g.corners,cards:g.cards});
}}
// Deterministic history selection (2026-12-12). Several providers often report the same finished match with the same
// rank; deduplication keeps the first of equally ranked records, and that used to be whichever row PostgreSQL returned
// first: an unordered scan, which a restore, VACUUM or plan change can reorder. Measured on the production copy: 2,198
// matches had tied finals, and in 594 the record kept had no corners/cards although a tied record had them. Ties are now
// broken by explicit rules, in this order: an exact kick-off time before a date-only one (the rule deduplication already
// applies); complete corners and cards evidence before less; the first-observed claim (known_at); the claim id. The
// history is then ordered by kick-off and canonical id, so every consumer sees one order regardless of storage.
const hasPair=x=>x!=null&&typeof x==='object'&&x.home!=null&&x.away!=null;
export const historyEvidence=f=>(hasPair(f.corners)?1:0)+(hasPair(f.cards)?1:0);
export function historyTieOrder(a,ka,b,kb){return (a.kickoffPrecision==='date')-(b.kickoffPrecision==='date')||historyEvidence(b)-historyEvidence(a)||ka[0]-kb[0]||(ka[1]<kb[1]?-1:ka[1]>kb[1]?1:0);}
export function orderHistory(history){const key=g=>String(g.canonicalId??g.id);return history.sort((a,b)=>a.startsAt-b.startsAt||(key(a)<key(b)?-1:key(a)>key(b)?1:0)||(a.id<b.id?-1:a.id>b.id?1:0));}
export const RATINGS_CACHE='models:ratings';
const GRADE_CHUNK=500;
export class ModelLab{
 constructor(service){this.service=service;this.store=service.store;}
 async trainDependence(competitionId){
  const s=this.store,asOf=s.now(),key=`dc:${competitionId}`,cached=await s.one('SELECT * FROM model_parameters WHERE id=?',key);if(cached&&cached.trained_at>asOf-86400000)return JSON.parse(cached.payload);
  const records=await s.all("SELECT f.payload,c.id evidence_id,c.known_at FROM fixtures f JOIN field_claims c ON c.entity_id=f.id AND c.field='fixture' AND c.valid_to IS NULL AND c.training_allowed=1 WHERE f.competition_id=? AND f.starts_at<? AND f.status IN ('FT','FINISHED') AND c.known_at<=?",competitionId,asOf,asOf);
  // Same explicit tie order as the capture history (historyTieOrder), so the fit and its evidence list do not depend on row order.
  const parsed=records.map(r=>({...JSON.parse(r.payload),knownAt:r.known_at,evidenceId:r.evidence_id})),key2=f=>[Number(f.knownAt),String(f.evidenceId)];
  const history=orderHistory(await this.service.deduplicateFixtures(parsed.sort((a,b)=>historyTieOrder(a,key2(a),b,key2(b))))),valid=history.filter(f=>!f.hasConflict&&f.homeScore!=null&&f.awayScore!=null);
  // Joint parameter fitting on the training corpus is not a historical forecast/backtest.
  const weight=f=>Math.exp(-(asOf-f.startsAt)/(365*86400000)),total=valid.reduce((n,f)=>n+weight(f),0),lambda=total?valid.reduce((n,f)=>n+weight(f)*f.homeScore,0)/total:1,mu=total?valid.reduce((n,f)=>n+weight(f)*f.awayScore,0)/total:1;
  const fit=fitRho(valid.map(f=>({homeScore:f.homeScore,awayScore:f.awayScore,playedAt:f.startsAt,knownAt:f.knownAt,lambda:Math.max(.1,lambda),mu:Math.max(.1,mu),trainingAllowed:true})),asOf);
  const result={...fit,competitionId,modelVersion:'dc-candidate-1',trainingCutoff:asOf,evidenceIds:valid.map(f=>f.evidenceId),evaluation:'No prospective superiority established. Poisson remains the primary baseline.'};const parameterId=await digest([key,asOf,result]);await s.run('INSERT OR IGNORE INTO model_parameter_versions(id,model_version,trained_at,payload) VALUES(?,?,?,?)',parameterId,'dc-candidate-1',asOf,JSON.stringify(result));result.parameterId=parameterId;await s.upsert('model_parameters',{id:key,model_version:'dc-candidate-1',trained_at:asOf,training_cutoff:asOf,payload:JSON.stringify(result)});return result;
 }
 async capture(f){
  const s=this.store,asOf=s.now();if(!matchState(f,asOf).previewAllowed)return{state:'skipped',reason:'Not a future scheduled fixture'};
  // Date-only source timestamps are ordering placeholders, not trustworthy timed forecast cutoffs.
  if(f.kickoffPrecision==='date')return{state:'abstained',reason:'Verified kickoff instant required for graded forecasts; exploratory analysis remains available.'};
  if(f.startsAt<=asOf)return{state:'abstained',reason:'Scheduled time has passed; awaiting verified kickoff update'};
  if(await s.one('SELECT id FROM analysis_forecasts WHERE fixture_id=? AND kickoff_at=? AND as_of>?',f.id,f.startsAt,asOf-1800000))return{state:'cached'};
  // One forecast per match: a 5DollarFootballAPI record linked to another provider's record is not forecast twice.
  // Skipped only when the linked record really holds a forecast for this kickoff; otherwise this record is forecast, so a
  // linked record that is date-only, late or abstaining no longer leaves the match without any forecast.
  if(f.provider==='fivedollar'&&await s.one('SELECT p.id FROM fixture_identities a JOIN fixture_identities b ON b.canonical_id=a.canonical_id AND b.fixture_id<>a.fixture_id JOIN analysis_forecasts p ON p.fixture_id=b.fixture_id AND p.kickoff_at=? AND p.as_of<? WHERE a.fixture_id=? LIMIT 1',f.startsAt,f.startsAt,f.id))return{state:'skipped',reason:'Forecast is recorded on the linked record from another provider'};
  // Only this fixture's own current claim is read per capture; the finished-match history is built once per run (captureMemo).
  const fixtureClaim=await s.one("SELECT c.* FROM field_claims c WHERE c.field='fixture' AND c.entity_id=? AND c.known_at<=? AND (c.published_at IS NULL OR c.published_at<=?) AND (c.valid_to IS NULL OR c.valid_to>?) LIMIT 1",f.id,asOf,asOf,asOf);if(!fixtureClaim)return{state:'abstained',reason:'No eligible current fixture claim'};
  if(await s.one("SELECT c.id FROM evidence_conflicts c JOIN fixture_identities i ON i.canonical_id=c.entity_id WHERE i.fixture_id=? AND c.status='open'",f.id))return{state:'abstained',reason:'Unresolved fixture claims'};
  const knownFixture=JSON.parse(fixtureClaim.value_json);if(knownFixture.startsAt!==f.startsAt)return{state:'abstained',reason:'Kickoff conflict'};
  const memo=await this.captureMemo(asOf),canonical=memo.canonical,representative=id=>{const key=canonical.get(id)??id;return key===(canonical.get(f.home.id)??f.home.id)?f.home.id:key===(canonical.get(f.away.id)??f.away.id)?f.away.id:key;};
  const history=memo.history.filter(g=>g.id!==f.id&&g.startsAt<asOf&&g.startsAt<f.startsAt).map(g=>({...g,home:{...g.home,id:representative(g.home.id)},away:{...g.away,id:representative(g.away.id)}})); const analysis=originalAnalysis(knownFixture,history,{asOf});if(!analysis.probabilities)return{state:'abstained',reason:analysis.reason};
  const used=[fixtureClaim,...history.flatMap(g=>memo.claims.get(g.id)??[])],maxKnownAt=used.reduce((n,c)=>Math.max(n,Number(c.known_at)),0),trainingAllowed=used.every(c=>Number(c.training_allowed)===1);
  const fit=await this.trainDependence(f.competition.id),[lambda,mu]=analysis.expectedGoals,rho=Math.min(Math.min(1/(lambda*mu),1)-1e-8,Math.max(Math.max(-1/lambda,-1/mu)+1e-8,fit.rho)),candidate=dixonColes(scoreDistribution(lambda,mu),lambda,mu,rho);
  const versions=[{...analysis,modelVersion:'poisson-temporal-1'},{...analysis,modelVersion:'dc-candidate-1',probabilities:probabilities(candidate),markets:goalMarkets(candidate),btts:goalMarkets(candidate).btts.yes,over25:goalMarkets(candidate).totals.find(r=>r.line===2.5).over,distribution:candidate.sort((a,b)=>b.probability-a.probability).slice(0,16),rho,parameterId:fit.parameterId,parameterCutoff:fit.trainingCutoff,parameterStatus:fit.status,calibrated:false,note:fit.evaluation}];
  // Public model poisson-temporal-2 (goal-calibration.mjs): the same analysis with fitted goal levels; temporal-1 stays frozen beside it.
  const calibrated=calibrateAnalysis(analysis,await activeGoalCalibration(s,this.service));if(calibrated)versions.push(calibrated);
  // Provenance fingerprint, not the full id list: the full list (every historical claim, ~3.3 MB per forecast,
  // 23.8 GB for 7,157 rows) filled the 32 GB production disk and put PostgreSQL into read-only mode on 2026-11-27.
  // The claim set is reproducible from field_claims at as_of; count + SHA-256 of the sorted ids verifies it.
  const ids=used.map(c=>String(c.id)).sort(),evidence=JSON.stringify({format:'claim-set-sha256-v1',count:ids.length,sha256:await digest(ids.join(String.fromCharCode(10))),fixtureClaim:fixtureClaim.id});
  // Shadow candidate (frozen parameters, never shown to users): same cutoff, evidence and immutability as production.
  let shadowError=null;const shadow=await this.statShadow(memo,f).catch(e=>{shadowError=String(e.message).slice(0,120);return null;});if(shadow)versions.push(shadow);
  // Public composite sf1-pt2-1 (composite.mjs): stat-features-1 home/draw/away beside poisson-temporal-2 goal markets, same capture.
  const composite=composeAnalysis(calibrated,shadow);if(composite)versions.push(composite);
  // Adaptive team-profile shadow (team-profiles.mjs): profiles as learned up to this capture; evaluated, never shown.
  const prof=await import('./team-profiles.mjs').then(m=>m.footballProfileShadow(s,knownFixture,canonical)).catch(()=>null);if(prof)versions.push(prof);
  for(const payload of versions){const id=await digest([f.id,payload.modelVersion,asOf]);await s.run('INSERT OR IGNORE INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)',id,f.id,payload.modelVersion,asOf,f.startsAt,maxKnownAt,Number(trainingAllowed),JSON.stringify({...payload,competitionId:f.competition.id,asOf}),evidence);}
  return{state:'captured',forecasts:versions.length,...(shadow?{}:{shadow:shadowError?`error: ${shadowError}`:'no frozen parameters'})};
 }
 /**
  * Finished-match history for captures, built once per scheduled run and reused for up to 20 minutes: every current
  * fixture claim (as known at build time, so later captures never see later evidence), parsed once, reduced to the
  * fields the models read, de-duplicated once. Previously each capture reloaded ~220k claims (~400 MB, ~10 s) and
  * re-ran de-duplication, which limited an hourly run to about 11 matches.
  */
 async statShadow(memo,f){
  if(memo.statParams===undefined){const row=await this.store.one("SELECT payload FROM model_parameter_versions WHERE id='stat-features-1:frozen'");memo.statParams=row?JSON.parse(row.payload):null;}
  if(!memo.statParams)return null;
  const {buildState,featuresFor,predict,STAT_VERSION}=await import('./stat-features.mjs');
  memo.statState??=buildState(memo.history,{K:memo.statParams.K,H:memo.statParams.H,team:id=>memo.canonical.get(id)??id});
  const x=featuresFor(f,memo.statState),p=predict(memo.statParams,x);
  return {modelVersion:STAT_VERSION,probabilities:p,shadow:true,features:x.map(v=>Math.round(v*1e4)/1e4),parameterId:'stat-features-1:frozen',label:'Shadow candidate (not shown to users)'};
 }
 async captureMemo(asOf){
  const svc=this.service,m=svc._captureMemo;if(m&&asOf>=m.at&&asOf-m.at<20*60000)return m;
  const s=this.store,claims=new Map(),slim=[],keys=[];
  // Streamed (2026-12-12): one unpaged read returned every fixture claim (621 MB of JSON text) and held it all until
  // slimFinals ran, peaking above 1 GB RSS. The query is now read through a cursor one page at a time; only the compact
  // finished-match history is retained. Every claim is still read: nothing is sampled or excluded. Row order no longer
  // matters: tied records are chosen by historyTieOrder (above), not by the order PostgreSQL returns them.
  for await(const page of s.iterate("SELECT c.id,c.entity_id,c.known_at,c.training_allowed,c.value_json FROM field_claims c WHERE c.field='fixture' AND c.known_at<=? AND (c.published_at IS NULL OR c.published_at<=?) AND (c.valid_to IS NULL OR c.valid_to>?)",asOf,asOf,asOf))slimFinals(page,asOf,claims,slim,keys);
  const aliases=await s.all('SELECT provider_id,canonical_id FROM entity_aliases');
  const ordered=slim.map((_,i)=>i).sort((a,b)=>historyTieOrder(slim[a],keys[a],slim[b],keys[b])).map(i=>slim[i]);
  svc._captureMemo={at:asOf,history:orderHistory(await svc.deduplicateFixtures(ordered)),claims,canonical:new Map(aliases.map(a=>[a.provider_id,a.canonical_id]))};
  return svc._captureMemo;
 }
  /** Elo ratings over the full point-in-time history (team ids canonical), saved by the hourly run for late-discovery
  * captures in the live worker, which cannot hold the full history (worker heap 256 MB; history about 400 MB). */
 async saveRatingSnapshot(asOf){
  const memo=await this.captureMemo(asOf),c=id=>memo.canonical.get(id)??id;
  const ratings=elo(memo.history.filter(g=>!g.hasConflict).map(g=>({startsAt:g.startsAt,status:g.status,homeScore:g.homeScore,awayScore:g.awayScore,home:{id:c(g.home.id)},away:{id:c(g.away.id)}})),memo.at);
  const trainingAllowed=![...memo.claims.values()].some(l=>l.some(x=>x.training_allowed!==1));
  await this.store.putCache(RATINGS_CACHE,{asOf:memo.at,teams:ratings.size,trainingAllowed,ratings:Object.fromEntries(ratings)},6*3600000);
  return{asOf:memo.at,teams:ratings.size};
 }
 /**
  * Pre-match forecast for a timed fixture first listed shortly before kickoff (live worker, bounded). The production
  * model (poisson-temporal-1) on the two teams' point-in-time results; Elo ratings from the latest hourly snapshot
  * (strictly earlier evidence, recorded with the forecast). Corners/cards and the frozen shadows need the full history
  * and are not produced on this path. Never after kickoff; one forecast per match and kickoff.
  */
 async captureLate(f,snap){
  const s=this.store,asOf=s.now();if(!matchState(f,asOf).previewAllowed)return{state:'skipped',reason:'Not a future scheduled fixture'};
  if(f.kickoffPrecision==='date')return{state:'abstained',reason:'Verified kickoff instant required for graded forecasts'};
  if(f.startsAt<=asOf+60000)return{state:'skipped',reason:'Less than a minute before kickoff'};
  if(await s.one('SELECT id FROM analysis_forecasts WHERE fixture_id=? AND kickoff_at=? AND as_of<kickoff_at LIMIT 1',f.id,f.startsAt))return{state:'cached'};
  if(await s.one('SELECT p.id FROM fixture_identities a JOIN fixture_identities b ON b.canonical_id=a.canonical_id AND b.fixture_id<>a.fixture_id JOIN analysis_forecasts p ON p.fixture_id=b.fixture_id AND p.kickoff_at=? AND p.as_of<? WHERE a.fixture_id=? LIMIT 1',f.startsAt,f.startsAt,f.id))return{state:'skipped',reason:'Forecast is recorded on the linked record from another provider'};
  const fixtureClaim=await s.one("SELECT c.* FROM field_claims c WHERE c.field='fixture' AND c.entity_id=? AND c.known_at<=? AND (c.published_at IS NULL OR c.published_at<=?) AND (c.valid_to IS NULL OR c.valid_to>?) LIMIT 1",f.id,asOf,asOf,asOf);if(!fixtureClaim)return{state:'abstained',reason:'No eligible current fixture claim'};
  if(await s.one("SELECT c.id FROM evidence_conflicts c JOIN fixture_identities i ON i.canonical_id=c.entity_id WHERE i.fixture_id=? AND c.status='open'",f.id))return{state:'abstained',reason:'Unresolved fixture claims'};
  const knownFixture=JSON.parse(fixtureClaim.value_json);if(knownFixture.startsAt!==f.startsAt)return{state:'abstained',reason:'Kickoff conflict'};
  const team=async id=>{const c=(await s.one('SELECT canonical_id FROM entity_aliases WHERE provider_id=? LIMIT 1',id))?.canonical_id??id;return{c,ids:[...new Set([id,c,...(await s.all('SELECT provider_id FROM entity_aliases WHERE canonical_id=?',c)).map(r=>r.provider_id)])]};};
  const H=await team(f.home.id),A=await team(f.away.id),ids=[...new Set([...H.ids,...A.ids])],q=ids.map(()=>'?').join(',');
  const fx=(await s.all(`SELECT id FROM fixtures WHERE starts_at<? AND (home_team_id IN (${q}) OR away_team_id IN (${q}))`,asOf,...ids,...ids)).map(r=>r.id).filter(id=>id!==f.id);
  const claims=new Map(),slim=[],keys=[];
  for(let i=0;i<fx.length;i+=300){const c=fx.slice(i,i+300);slimFinals(await s.all(`SELECT c.id,c.entity_id,c.known_at,c.training_allowed,c.value_json FROM field_claims c WHERE c.field='fixture' AND c.entity_id IN (${c.map(()=>'?').join(',')}) AND c.known_at<=? AND (c.published_at IS NULL OR c.published_at<=?) AND (c.valid_to IS NULL OR c.valid_to>?)`,...c,asOf,asOf,asOf),asOf,claims,slim,keys);}
  const side=new Map([...H.ids.map(i=>[i,f.home.id]),...A.ids.map(i=>[i,f.away.id])]);
  // Same tie order and history order as captureMemo, so this path and the hourly path agree on identical evidence.
  const ordered=slim.map((_,i)=>i).sort((a,b)=>historyTieOrder(slim[a],keys[a],slim[b],keys[b])).map(i=>slim[i]);
  const history=orderHistory(await this.service.deduplicateFixtures(ordered)).filter(g=>g.startsAt<asOf&&g.startsAt<f.startsAt).map(g=>({...g,home:{...g.home,id:side.get(g.home.id)??g.home.id},away:{...g.away,id:side.get(g.away.id)??g.away.id}}));
  const r=snap.ratings??{},ratings=new Map([[f.home.id,r[H.c]??r[f.home.id]],[f.away.id,r[A.c]??r[f.away.id]]].filter(([,v])=>Number.isFinite(v)));
  const analysis=originalAnalysis(knownFixture,history,{asOf,ratings});if(!analysis.probabilities)return{state:'abstained',reason:analysis.reason};
  for(const k of Object.keys(analysis.special??{}))if(!['model','provisional'].includes(k))analysis.special[k]={withheld:'Corners and cards need the full league history; not estimated for a match first listed shortly before kickoff.'};
  const used=[fixtureClaim,...history.flatMap(g=>claims.get(g.id)??[])],maxKnownAt=used.reduce((n,c)=>Math.max(n,Number(c.known_at)),Number(snap.asOf)),trainingAllowed=snap.trainingAllowed!==false&&used.every(c=>Number(c.training_allowed)===1);
  const claimIds=used.map(c=>String(c.id)).sort(),evidence=JSON.stringify({format:'claim-set-sha256-v1',count:claimIds.length,sha256:await digest(claimIds.join(String.fromCharCode(10))),fixtureClaim:fixtureClaim.id,ratings:{source:'hourly-elo-snapshot',asOf:snap.asOf}});
  const versions=[{...analysis,modelVersion:'poisson-temporal-1',path:'late-discovery',ratingsAsOf:snap.asOf}];
  const calibrated=calibrateAnalysis(analysis,await activeGoalCalibration(s,this.service));if(calibrated)versions.push({...calibrated,path:'late-discovery',ratingsAsOf:snap.asOf});
  const comp=(await s.one('SELECT canonical_id FROM entity_aliases WHERE provider_id=? LIMIT 1',f.competition?.id??''))?.canonical_id,canon=new Map([...H.ids.map(i=>[i,H.c]),...A.ids.map(i=>[i,A.c]),...(comp?[[f.competition.id,comp]]:[])]);
  const prof=await import('./team-profiles.mjs').then(m=>m.footballProfileShadow(s,knownFixture,canon)).catch(()=>null);if(prof)versions.push(prof);
  for(const payload of versions){const id=await digest([f.id,payload.modelVersion,asOf]);await s.run('INSERT OR IGNORE INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)',id,f.id,payload.modelVersion,asOf,f.startsAt,maxKnownAt,Number(trainingAllowed),JSON.stringify({...payload,competitionId:f.competition.id,asOf}),evidence);}
  return{state:'captured',forecasts:versions.length,path:'late-discovery',history:history.length};
 }
 /** Fixtures (next 48 h, timed, not started) whose latest forecast was recorded before a newly learned result of either team. */
 async relearnQueue(now,limit=20){
  const s=this.store,ups=await s.all("SELECT applied_at,payload FROM profile_updates WHERE sport='football' AND family='score' AND state='applied' AND applied_at>? ORDER BY applied_at DESC LIMIT 400",now-12*3600000);
  if(!ups.length)return[];
  const learnedAt=new Map();for(const u of ups){const p=JSON.parse(u.payload);for(const k of [p.home,p.away])if(k&&!learnedAt.has(k))learnedAt.set(k,Number(u.applied_at));}
  const keys=[...learnedAt.keys()],teamOf=new Map(keys.map(k=>[k,k]));
  for(let i=0;i<keys.length;i+=200){const part=keys.slice(i,i+200);for(const r of await s.all(`SELECT provider_id,canonical_id FROM entity_aliases WHERE canonical_id IN (${part.map(()=>'?').join(',')})`,...part))teamOf.set(r.provider_id,r.canonical_id);}
  const out=[];
  for(const f of await s.all("SELECT id,starts_at,payload,home_team_id,away_team_id FROM fixtures WHERE status IN ('NS','TBD','TIMED','SCHEDULED') AND starts_at>? AND starts_at<? ORDER BY starts_at",now+600000,now+2*86400000)){
   const t=Math.max(learnedAt.get(teamOf.get(f.home_team_id))??0,learnedAt.get(teamOf.get(f.away_team_id))??0);if(!t)continue;
   if(JSON.parse(f.payload).kickoffPrecision==='date')continue;
   const last=await s.one('SELECT MAX(as_of) t FROM analysis_forecasts WHERE fixture_id=? AND kickoff_at=?',f.id,f.starts_at);
   if(last?.t==null||Number(last.t)>=t)continue;   // never forecast: the ordinary urgent queue handles it
   out.push({id:f.id,starts_at:f.starts_at,payload:f.payload});if(out.length>=limit)break;
  }
  return out;
 }
 async update({pageSize=50,stopAt}={}){
  const s=this.store,now=s.now();let batch=await s.one("SELECT * FROM analysis_batches WHERE state='running' ORDER BY updated_at LIMIT 1");
  const today=Date.parse(new Date(now).toISOString().slice(0,10));
  if(batch&&batch.window_start<today){batch.state='superseded';await s.upsert('analysis_batches',batch);batch=null;}
  if(!batch){batch={id:await digest(['analysis-batch',now]),window_start:today,window_end:now+8*86400000+1,cursor_time:today-1,cursor_id:'',state:'running',updated_at:now};await s.upsert('analysis_batches',batch);}
  // Approaching kickoffs first: fixtures in the next 48 h with no forecast and no attempt in the last 2 h. They can sit
  // behind the batch cursor when imported or rescheduled after it passed (18 of 131 on 2026-11-25).
  // Starvation fix (2026-12-01: 16 eligible matches in the next 48 h never attempted): fixtures that cannot be forecast
  // yet (date-only, too little history, linked) were retried every 2 h ahead of everything else and filled the urgent
  // slots. Now: never-attempted and rescheduled/updated fixtures first; recoverable errors retry after 2 h; other
  // non-captures retry after 6 h or as soon as the fixture record changes.
  const urgent=await s.all("SELECT f.id,f.starts_at,f.payload FROM fixtures f WHERE f.status IN ('NS','TBD','TIMED','SCHEDULED') AND f.starts_at>? AND f.starts_at<? AND NOT EXISTS (SELECT 1 FROM analysis_forecasts p WHERE p.fixture_id=f.id AND p.kickoff_at=f.starts_at) AND NOT EXISTS (SELECT 1 FROM analysis_processing a WHERE a.fixture_id=f.id AND ((a.state='error' AND a.attempted_at>?) OR (a.state<>'error' AND a.attempted_at>? AND a.attempted_at>=f.updated_at))) ORDER BY CASE WHEN (SELECT MAX(a.attempted_at) FROM analysis_processing a WHERE a.fixture_id=f.id) IS NULL THEN 0 ELSE 1 END,f.starts_at LIMIT ?",now,now+2*86400000,now-2*3600000,now-6*3600000,pageSize);
  const paged=await s.all("SELECT id,starts_at,payload FROM fixtures WHERE status IN ('NS','TBD','TIMED','SCHEDULED') AND starts_at>=? AND starts_at<? AND (starts_at>? OR (starts_at=? AND id>?)) ORDER BY starts_at,id LIMIT ?",batch.window_start,batch.window_end,batch.cursor_time,batch.cursor_time,batch.cursor_id,pageSize);
  // Learning loop: a fixture in the next 48 h whose latest forecast predates a newly learned verified result of either team
  // is re-forecast in this run (previously only the forward batch revisited it, about once a day). Bounded: results
  // learned in the last 12 h, at most 20 fixtures per run; two indexed steps (no OR joins across tables).
  const relearn=await this.relearnQueue(now,20).catch(()=>[]);
  // Public-model refresh: upcoming fixtures (next 24 h) forecast before the CURRENT public model existed get that version
  // from fresh evidence, at most 30 per run (the daily batch covers the rest). Previously only a missing
  // poisson-temporal-2 qualified, so after the sf1-pt2-1 promotion (2026-12-08 15:10 UTC) 48 upcoming matches captured
  // earlier that day kept showing the fallback until the next daily batch, some past kickoff. One attempt per fixture per
  // 6 h since the promotion, so a fixture that cannot produce the public version is not retried every run.
  const runtime=await s.one("SELECT model_version,updated_at FROM model_runtime WHERE id='primary'").catch(()=>null),publicTarget=runtime?.model_version===COMPOSITE.model?COMPOSITE.model:GOAL_CAL.model,since=Math.max(now-6*3600000,Number(runtime?.updated_at??0));
  const modelRefresh=await activeGoalCalibration(s,this.service)?await s.all("SELECT f.id,f.starts_at,f.payload FROM fixtures f WHERE f.status IN ('NS','TBD','TIMED','SCHEDULED') AND f.starts_at>? AND f.starts_at<? AND f.payload NOT LIKE '%\"kickoffPrecision\":\"date\"%' AND EXISTS (SELECT 1 FROM analysis_forecasts p WHERE p.fixture_id=f.id AND p.kickoff_at=f.starts_at AND p.model_version='poisson-temporal-1') AND NOT EXISTS (SELECT 1 FROM analysis_forecasts q WHERE q.fixture_id=f.id AND q.kickoff_at=f.starts_at AND q.model_version=?) AND NOT EXISTS (SELECT 1 FROM analysis_processing a WHERE a.fixture_id=f.id AND a.attempted_at>?) ORDER BY f.starts_at LIMIT 30",now+600000,now+86400000,publicTarget,since).catch(()=>[]):[];
  for(const r of modelRefresh)if(!relearn.some(x=>x.id===r.id))relearn.push(r);
  const urgentIds=new Set(urgent.map(r=>r.id)),relearnRows=relearn.filter(r=>!urgentIds.has(r.id));for(const r of relearnRows)urgentIds.add(r.id);
  const rows=[...urgent.map(r=>({...r,urgent:true})),...relearnRows.map(r=>({...r,urgent:true,relearn:true})),...paged.filter(r=>!urgentIds.has(r.id))];
  const outcomes={captured:0,cached:0,abstained:0,skipped:0,error:0,exploratory:0,deferred:0};
  // Protected budget (2026-12-02 audit: every hourly run spent ~190 s here, 226 attempts in 3 h being exploratory
  // estimates for date-only openfootball fixtures ~200 h ahead, so 5DollarFootballAPI discovery, which ran last, made
  // 0-3 requests and the 2-6-day schedule windows went unrefreshed for days). Urgent rows (next 48 h, never attempted
  // or changed) may use the whole stage; the forward batch gets at most 60 s per scheduled run; exploratory estimates
  // (never graded) are limited to fixtures within 3 days, refreshed at most daily, 10 per run.
  if(!this.service.modelsBudget||now>this.service.modelsBudget.startedAt+600000)this.service.modelsBudget={startedAt:now,pagedUntil:now+60000,exploratory:10};const runBudget=this.service.modelsBudget;
  // Forecasting window (2026-12-05 alert "No forecast captured for 184 min"): on a busy matchday the earlier stages waited
  // on the live worker's lease and used the whole stage window, so this stage started after its own deadline, captured
  // nothing in 8 of 10 hourly runs and never refreshed the late-discovery rating snapshot. Approaching kickoffs now get at
  // least 45 s per run, while settlement keeps 75 s before the run deadline.
  const runEnd=this.service.runDeadline??Infinity;if(stopAt)stopAt=Math.min(Math.max(stopAt,now+45000),runEnd-75000);
  // The late-discovery safety net (live worker) needs a rating snapshot under 3 h old: refresh it FIRST once it is over
  // 2 h old (previously only after the loop when time remained). The history built here is reused by the captures below.
  const snapAt=Number((await s.cache(RATINGS_CACHE))?.data?.asOf??0);let ratingSnapshot=null;
  if(now-snapAt>2*3600000&&s.now()<runEnd-90000)ratingSnapshot=await this.saveRatingSnapshot(s.now()).catch(e=>({error:String(e.message).slice(0,120)}));
  // Stop between fixtures before the scheduler deadline: the cursor is saved per fixture, grading still runs.
  let stoppedEarly=false,processed=0;
  for(const row of rows){if(stopAt&&s.now()>=stopAt){stoppedEarly=true;break;}if(!row.urgent&&s.now()>=runBudget.pagedUntil){stoppedEarly=true;break;}processed++;let result;try{const f=JSON.parse(row.payload);result=await this.capture(f);if(f.kickoffPrecision==='date'){const recent=await s.one("SELECT 1 x FROM analysis_processing WHERE fixture_id=? AND state='exploratory' AND attempted_at>? AND attempted_at>=?",row.id,now-86400000,Number((await s.one('SELECT updated_at FROM fixtures WHERE id=?',row.id))?.updated_at??0));if(recent||runBudget.exploratory<=0||f.startsAt>now+3*86400000){outcomes.deferred++;if(!row.urgent){batch.cursor_time=row.starts_at;batch.cursor_id=row.id;}continue;}runBudget.exploratory--;const {savedEstimate}=await import('./estimates.mjs');const {analysisCutoff}=await import('./match-state.mjs');const estimate=await savedEstimate(this.service,f,await this.service.history(f.home.id,f.away.id,analysisCutoff(f,now),f.id));result={state:estimate.probabilities?'exploratory':'abstained',reason:estimate.reason};}}catch(e){result={state:'error',reason:e.message};}
   outcomes[result.state]=(outcomes[result.state]??0)+1;await s.run('INSERT INTO analysis_processing(batch_id,fixture_id,state,payload,attempted_at) VALUES(?,?,?,?,?) ON CONFLICT(batch_id,fixture_id) DO UPDATE SET state=excluded.state,payload=excluded.payload,attempted_at=excluded.attempted_at',batch.id,row.id,result.state,JSON.stringify(result),s.now());
   if(!row.urgent){batch.cursor_time=row.starts_at;batch.cursor_id=row.id;}batch.updated_at=s.now();await s.upsert('analysis_batches',batch);
  }
  // Paged rows already handled as urgent still advance the cursor (previously the batch re-read the same page forever).
  if(!stoppedEarly&&paged.length){const l=paged.at(-1);batch.cursor_time=l.starts_at;batch.cursor_id=l.id;await s.upsert('analysis_batches',batch);}
  if(!stoppedEarly&&paged.length<pageSize){batch.state='complete';await s.upsert('analysis_batches',batch);}
  // Elo snapshot for the live worker's late-discovery captures (reuses this run's history when it was built).
  ratingSnapshot??=!stopAt||s.now()<stopAt-30000?await this.saveRatingSnapshot(s.now()).catch(e=>({error:String(e.message).slice(0,120)})):{skipped:'deadline'};
  const goalCalibration=!stopAt||s.now()<stopAt-20000?await refreshGoalCalibration(s).catch(e=>({state:'error',error:String(e.message).slice(0,120)})):{state:'skipped',reason:'deadline'};
  const compositeCheck=!stopAt||s.now()<stopAt-15000?await compositeGuard(s).catch(e=>({state:'error',error:String(e.message).slice(0,120)})):{state:'skipped',reason:'deadline'};
  return{...outcomes,relearn:relearnRows.length,ratingSnapshot,goalCalibration,compositeCheck,batchId:batch.id,complete:batch.state==='complete',stoppedEarly,processed,...await this.settle(runEnd),health:await this.health()};
 }
 /** Grading, live settlement and candidate evaluation, once per scheduled run and never cut off by the run deadline.
  * The scheduler calls update() for up to six pages; each page re-graded every stored forecast (20,297 rows, about 83 s
  * on 2026-12-05), which pushed the run past its deadline and failed the forecasting stage. Outside a scheduled run
  * (no runDeadline) it always runs. */
 async settle(runEnd=Infinity){
  const svc=this.service,s=this.store,t0=s.now();
  if(svc.runDeadline!=null&&svc._settledRun===svc.runDeadline)return{graded:'done-this-run'};
  if(t0>runEnd-60000)return{graded:'deferred'};
  if(svc.runDeadline!=null)svc._settledRun=svc.runDeadline;
  const graded=await this.grade(),t1=s.now();
  const liveGraded=s.now()<runEnd-40000?await gradeLive(this.service).catch(e=>({error:String(e.message).slice(0,160)})):{state:'deferred'},t2=s.now();
  const evaluation=s.now()<runEnd-30000?await this.evaluateCandidate():{state:'deferred'};
  return{graded,liveGraded,evaluation,settleMs:{grade:t1-t0,live:t2-t1,evaluation:s.now()-t2}};
 }
 /** Internal health signals recorded with each run (cron_runs): overdue capture, stalled live reconciliation, evaluation. */
 async health(){
  const s=this.store,now=s.now(),n=async(q,...a)=>Number((await s.one(q,...a)).n);
  const overdueCapture=await n("SELECT COUNT(*) n FROM fixtures f WHERE f.status IN ('NS','TBD','TIMED','SCHEDULED') AND f.starts_at>? AND f.starts_at<? AND f.payload NOT LIKE '%\"kickoffPrecision\":\"date\"%' AND NOT EXISTS (SELECT 1 FROM analysis_forecasts p WHERE p.fixture_id=f.id AND p.kickoff_at=f.starts_at) AND NOT EXISTS (SELECT 1 FROM analysis_processing a WHERE a.fixture_id=f.id AND a.state IN ('abstained','skipped','exploratory') AND a.attempted_at>?)",now,now+6*3600000,now-6*3600000);
  const stalledLive=await n("SELECT COUNT(*) n FROM fixtures WHERE status IN ('1H','HT','2H','ET','BT','P','LIVE','IN_PLAY','PAUSED') AND starts_at<? AND starts_at>?",now-4*3600000,now-7*86400000);
  const decision=await s.one('SELECT state,created_at FROM model_release_decisions ORDER BY created_at DESC LIMIT 1');
  const out={overdueCapture,stalledLive,evaluation:decision?{state:decision.state,at:Number(decision.created_at)}:{state:'collecting'}};
  if(overdueCapture||stalledLive)console.log('mnemba_health',JSON.stringify(out));
  return out;
 }
 // Every forecast is re-checked each pass (unchanged rules). Open conflicts and each forecast's latest audit decision are
 // loaded in two queries (2026-12-05: two queries per forecast, about 4 ms each, took about 83 s for 20,297 forecasts).
 // Writes per pass are capped (2026-12-09): a rule change can touch thousands of past grades at once (cards evidence status:
 // about 10,600), and an unbounded write burst inside the hourly run is what pushed it past its deadline on 2026-12-08.
 // Forecasts not yet finally graded go first, so new results are never delayed behind the backlog; the rest continue
 // next pass (rows are re-checked every pass). this.gradeBacklog reports what is left.
 // The small live worker must not load the full forecast/audit archive when one match finishes. Its explicit scope
 // includes linked provider records, so a final still settles forecasts stored under another copy of that match.
 // The scheduled audit omits fixtureIds and continues to check the entire archive, including corrections/backlogs.
 async grade({maxWrites=1500,fixtureIds=null}={}){let count=0,writes=0;this.gradeBacklog=0;const s=this.store;
  let targets=fixtureIds===null?null:[...new Set(fixtureIds)];
  if(targets&&!targets.length)return 0;
  if(targets){const linked=await s.all(`SELECT DISTINCT b.fixture_id FROM fixture_identities a JOIN fixture_identities b ON b.canonical_id=a.canonical_id WHERE a.fixture_id IN (${targets.map(()=>'?').join(',')})`,...targets);targets=[...new Set([...targets,...linked.map(r=>r.fixture_id)])];}
  const scope=column=>targets?` AND ${column} IN (${targets.map(()=>'?').join(',')})`:'',args=targets??[];
  // Chunked (2026-12-12): every forecast with its payload and fixture payload (42,334 rows, ~400 MB of JSON text) and
  // every latest audit payload were loaded at once. Now: ids and latest audit states only (small), then full rows and
  // latest audits per chunk of GRADE_CHUNK, in the same priority order (not yet settled first). Same rules, same cap.
  const ids=(await s.all(`SELECT p.id FROM analysis_forecasts p JOIN fixtures f ON f.id=p.fixture_id WHERE 1=1${scope('p.fixture_id')} ORDER BY p.id`,...args)).map(r=>r.id);
  const conflicted=new Set((await s.all(`SELECT DISTINCT i.fixture_id FROM evidence_conflicts c JOIN fixture_identities i ON i.canonical_id=c.entity_id WHERE c.status='open'${scope('i.fixture_id')}`,...args)).map(r=>r.fixture_id));
  const auditScope=targets?` AND a.forecast_id IN (SELECT p.id FROM analysis_forecasts p WHERE 1=1${scope('p.fixture_id')})`:'';
  const LATEST=`FROM analysis_grade_audit a WHERE NOT EXISTS (SELECT 1 FROM analysis_grade_audit b WHERE b.forecast_id=a.forecast_id AND (b.recorded_at>a.recorded_at OR (b.recorded_at=a.recorded_at AND b.rowid>a.rowid)))`;
  const latestState=new Map();for(const r of await s.all(`SELECT a.forecast_id,a.state ${LATEST}${auditScope}`,...args))latestState.set(r.forecast_id,r.state);
  const settledState=id=>['graded','void'].includes(latestState.get(id))?1:0,order=[...ids.filter(id=>!settledState(id)),...ids.filter(id=>settledState(id))];latestState.clear();
  // Verified final results recorded by another provider for the same canonical fixture (one batched query).
  const siblings=new Map();
  for(const r of await s.all(`SELECT DISTINCT a.fixture_id,f2.id sibling,f2.provider,f2.home_score,f2.away_score,f2.payload FROM analysis_forecasts p JOIN fixture_identities a ON a.fixture_id=p.fixture_id JOIN fixture_identities b ON b.canonical_id=a.canonical_id AND b.fixture_id<>a.fixture_id JOIN fixtures f2 ON f2.id=b.fixture_id WHERE f2.status IN ('FT','FINISHED')${scope('p.fixture_id')}`,...args)){
   if(!Number.isInteger(r.home_score)||!Number.isInteger(r.away_score))continue;
   if(!siblings.has(r.fixture_id))siblings.set(r.fixture_id,[]);siblings.get(r.fixture_id).push({provider:r.provider,home:r.home_score,away:r.away_score,sourceUrl:JSON.parse(r.payload).sourceUrl??null});
  }
  for(let i=0;i<order.length;i+=GRADE_CHUNK){const chunk=order.slice(i,i+GRADE_CHUNK),marks=chunk.map(()=>'?').join(',');
  const byId=new Map((await s.all(`SELECT p.id,p.fixture_id,p.model_version,p.as_of,p.kickoff_at,p.max_known_at,p.training_allowed,p.payload,f.payload fixture,f.updated_at result_known_at FROM analysis_forecasts p JOIN fixtures f ON f.id=p.fixture_id WHERE p.id IN (${marks})${scope('p.fixture_id')}`,...chunk,...args)).map(r=>[r.id,r]));
  const latest=new Map();for(const r of await s.all(`SELECT a.forecast_id,a.id,a.state,a.payload,a.revision ${LATEST} AND a.forecast_id IN (${marks})${auditScope}`,...chunk,...args))latest.set(r.forecast_id,r);
  for(const id of chunk){const row=byId.get(id);if(!row)continue;const f=JSON.parse(row.fixture),lifecycle=matchState(f,s.now());let state='pending',reason='Awaiting a verified regulation-time result',score=null,resultSource=null;
   const conflict=conflicted.has(row.fixture_id);
   if(conflict){state='withheld';reason='Unresolved provider conflict';}
   // Grading rule (2026-12-01): providers later record the ACTUAL kickoff (e.g. 03:30:17 for a 03:00 match). A forecast
   // made before the scheduled kickoff of a match that then started up to 3 h LATER is still a genuine pre-match
   // forecast and is graded; earlier moves or longer delays (reschedules) stay void. Previously every change voided it
   // (78 production forecasts in 7 days to 2026-12-01). Every decision keeps its audit revision.
   else if(f.startsAt!==row.kickoff_at&&!(f.startsAt>row.kickoff_at&&f.startsAt-row.kickoff_at<=3*3600000&&row.as_of<row.kickoff_at)){state='void';reason='Kickoff changed after this forecast; retained outside headline accuracy';}
   else if(lifecycle.state==='cancelled'){state='void';reason='Cancelled or awarded fixture';}
   else if(['postponed','interrupted'].includes(lifecycle.state)){state='withheld';reason=lifecycle.label;}
   else if(lifecycle.state==='completed'){
    score=['FT','FINISHED'].includes(f.status)?{home:f.homeScore,away:f.awayScore}:f.regulationScore;
    if(score&&Number.isInteger(score.home)&&Number.isInteger(score.away)){state='graded';reason='Verified regulation-time result';}else{score=null;state='withheld';reason='Regulation-time score unavailable; extra time and shootouts excluded';}
   }
   else if(['scheduled','live','unknown'].includes(lifecycle.state)&&siblings.has(row.fixture_id)){
    // This provider has not confirmed the result, but another provider recorded a regulation-time final for the
    // same canonical fixture. Use it only when every such source agrees; disagreement is withheld as a conflict.
    const found=siblings.get(row.fixture_id),agree=new Set(found.map(x=>`${x.home}-${x.away}`)).size===1;
    if(agree){score={home:found[0].home,away:found[0].away};resultSource=found.map(x=>x.provider).join(', ');state='graded';reason=`Verified regulation-time result from ${resultSource} (same canonical fixture)`;}
    else{state='withheld';reason='Result sources disagree for this fixture';}
   }
   const payload={reason,status:f.status,homeScore:score?.home??null,awayScore:score?.away??null,sourceUrl:f.sourceUrl,...(resultSource?{resultSource}:{}),...(state==='graded'?compareForecast(JSON.parse(row.payload),score.home,score.away):{}),...(state==='graded'&&JSON.parse(row.payload).special?{special:settleSpecial(JSON.parse(row.payload).special,f)}:{})};
   const previous=latest.get(row.id);if(previous?.state===state&&previous.payload===JSON.stringify(payload))continue;if(writes>=maxWrites){this.gradeBacklog++;continue;}writes++;const revision=await digest([state,payload,previous?.id??null]);
   const auditId=await digest([row.id,revision,s.now()]);await s.run('INSERT OR IGNORE INTO analysis_grade_audit(id,forecast_id,fixture_id,recorded_at,state,revision,payload) VALUES(?,?,?,?,?,?,?)',auditId,row.id,row.fixture_id,s.now(),state,revision,JSON.stringify(payload));
   if(state==='graded'){await s.upsert('analysis_grades',{id:row.id,fixture_id:row.fixture_id,result_known_at:row.result_known_at,outcome:payload.outcome,payload:JSON.stringify(payload)});count++;}else await s.run('DELETE FROM analysis_grades WHERE id=?',row.id);
  }}return count;
 }
 async evaluateCandidate(){
  const s=this.store,version='dc-candidate-1',prior=await s.one("SELECT payload FROM model_release_decisions WHERE model_version=? AND state IN ('promoted','rejected') ORDER BY created_at LIMIT 1",version);if(prior)return JSON.parse(prior.payload);
  const rows=await s.all('SELECT p.id,p.fixture_id,p.model_version,p.as_of,p.kickoff_at,p.max_known_at,p.training_allowed,p.payload,g.outcome,i.canonical_id FROM analysis_forecasts p JOIN analysis_grades g ON g.id=p.id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id ORDER BY p.kickoff_at,p.as_of'),pairs=new Map();
  for(const r of rows){if(r.as_of>=r.kickoff_at||r.max_known_at>r.as_of)continue;const payload=JSON.parse(r.payload);if(r.model_version===version&&!(payload.parameterCutoff<=r.as_of))continue;const key=r.canonical_id??r.fixture_id,item=pairs.get(key)??{};item[r.model_version]={...payload,outcome:r.outcome,id:r.id,kickoff:r.kickoff_at};pairs.set(key,item);}
  const paired=[...pairs.values()].filter(p=>p[version]&&p['poisson-temporal-1']).sort((a,b)=>a[version].kickoff-b[version].kickoff);
  if(paired.length<200)return{state:'collecting',paired:paired.length,required:200,primary:'poisson-temporal-1',reason:'Need 100 chronological validation and 100 later held-out prospective pairs; no improvement established.'};
  const cohort=paired.slice(0,200),measure=list=>({baseline:probabilityMetrics(list.map(p=>p['poisson-temporal-1'])),candidate:probabilityMetrics(list.map(p=>p[version]))}),validation=measure(cohort.slice(0,100)),heldOut=measure(cohort.slice(100)),passes=m=>m.candidate.logLoss<m.baseline.logLoss-.01&&m.candidate.brier<m.baseline.brier;
  const promoted=passes(validation)&&passes(heldOut),result={state:promoted?'promoted':'rejected',version,validation,heldOut,criteria:'Both chronological blocks: log loss improves by >0.01 and Brier improves. One locked evaluation per algorithm version; later tuning requires a new version and untouched later cohort.',forecastIds:cohort.flatMap(p=>[p[version].id,p['poisson-temporal-1'].id])};
  await s.upsert('model_release_decisions',{id:await digest([version,result.forecastIds]),model_version:version,parameter_id:null,created_at:s.now(),state:result.state,payload:JSON.stringify(result)});if(promoted)await s.upsert('model_runtime',{id:'primary',model_version:version,parameter_id:null,updated_at:s.now()});return result;
 }
 async rollback(){await this.store.upsert('model_runtime',{id:'primary',model_version:'poisson-temporal-1',parameter_id:null,updated_at:this.store.now()});await this.store.upsert('model_release_decisions',{id:await digest(['rollback',this.store.now()]),model_version:'poisson-temporal-1',parameter_id:null,created_at:this.store.now(),state:'rollback',payload:JSON.stringify({reason:'Explicit rollback to baseline'})});return{primary:'poisson-temporal-1'};}
 async performance(){const rows=await this.store.all('SELECT p.id,p.fixture_id,p.model_version,p.as_of,p.kickoff_at,p.max_known_at,p.training_allowed,p.payload,g.payload grade_payload,g.outcome,g.result_known_at,i.canonical_id FROM analysis_forecasts p JOIN analysis_grades g ON g.id=p.id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id ORDER BY p.as_of'),versions=[];
  for(const version of ['poisson-temporal-1','dc-candidate-1']){const unique=new Map();for(const r of rows.filter(r=>r.model_version===version)){if(r.as_of<r.kickoff_at&&r.max_known_at<=r.as_of)unique.set(r.canonical_id??r.fixture_id,r);}const data=[...unique.values()].map(r=>({...JSON.parse(r.payload),outcome:r.outcome,grade:JSON.parse(r.grade_payload),fixtureId:r.fixture_id})),groups={};for(const r of data){(groups[r.competitionId]??=[]).push(r);}const exact=data.filter(r=>r.grade.exactScoreCorrect!=null);versions.push({version,...probabilityMetrics(data),exactScoreCount:exact.length,exactScoreAccuracy:exact.length?exact.filter(r=>r.grade.exactScoreCorrect).length/exact.length:null,byCompetition:Object.fromEntries(Object.entries(groups).map(([k,v])=>[k,probabilityMetrics(v)])),uniformBaseline:probabilityMetrics(data.map(r=>({...r,probabilities:[1/3,1/3,1/3]})))});}
  return{versions,period:rows.length?{from:Math.min(...rows.map(r=>r.kickoff_at)),to:Math.max(...rows.map(r=>r.kickoff_at))}:null,forecasts:(await this.store.one('SELECT COUNT(*) n FROM analysis_forecasts')).n,parameters:(await this.store.all('SELECT payload FROM model_parameters')).map(r=>{const {evidenceIds,...summary}=JSON.parse(r.payload);return summary;}),note:'Prospective immutable forecasts only; latest forecast per fixture/version. No reconstructed historical prediction is counted.'};
 }
}

/**
 * Live-worker step (every 2 min, at most 24 fixtures, 20 s): forecasts timed fixtures that are not started, kick off within
 * 6 h and have no forecast or recent attempt. On 2026-12-02, 88 of 152 matches were LiveScore records first listed 0-10
 * minutes before kickoff, after the last hourly run, so none had a pre-match forecast. Retrospective capture is
 * impossible: captureLate refuses anything within a minute of, or after, kickoff.
 * Limit 24 (was 8, 2026-12-09): LiveScore's live feed lists matches about 3 minutes before kickoff (2026-12-08: 54 at
 * 19:42 UTC for 19:45 kickoffs). One tick took 8 (1.1 s); the next fell inside the final minute, so the rest were never
 * attempted. Measured ~140 ms per capture, so 24 stays well inside the 20 s budget, which still bounds the tick.
 */
export async function lateForecastTick(service,{limit=24,budgetMs=20000}={}){
 const s=service.store,now=s.now(),last=(await s.cache('models:late:tick'))?.data;if(last&&now-last.at<115000)return{state:'not-due'};
 await s.putCache('models:late:tick',{at:now},86400000);
 const rows=await s.all("SELECT f.id,f.payload FROM fixtures f WHERE f.status IN ('NS','TBD','TIMED','SCHEDULED') AND f.starts_at>? AND f.starts_at<? AND NOT EXISTS (SELECT 1 FROM analysis_forecasts p WHERE p.fixture_id=f.id AND p.kickoff_at=f.starts_at) AND NOT EXISTS (SELECT 1 FROM analysis_processing a WHERE a.fixture_id=f.id AND a.attempted_at>=f.updated_at AND a.attempted_at>?) ORDER BY f.starts_at LIMIT ?",now+90000,now+6*3600000,now-6*3600000,limit*3);
 const due=rows.map(r=>JSON.parse(r.payload)).filter(f=>f.kickoffPrecision!=='date').slice(0,limit);if(!due.length)return{state:'idle'};
 let snap=service._ratingSnap;if(!snap||now-snap.loadedAt>600000){const c=(await s.cache(RATINGS_CACHE))?.data;snap=service._ratingSnap=c?{...c,loadedAt:now}:null;}
 if(!snap||now-snap.asOf>3*3600000)return{state:'no-snapshot',due:due.length};
 const lab=new ModelLab(service),out={state:'success',due:due.length,captured:0,cached:0,abstained:0,skipped:0,error:0};
 for(const f of due){if(s.now()-now>budgetMs)break;let r;try{r=await lab.captureLate(f,snap);}catch(e){r={state:'error',reason:String(e.message).slice(0,160)};}out[r.state]=(out[r.state]??0)+1;
  await s.run('INSERT INTO analysis_processing(batch_id,fixture_id,state,payload,attempted_at) VALUES(?,?,?,?,?) ON CONFLICT(batch_id,fixture_id) DO UPDATE SET state=excluded.state,payload=excluded.payload,attempted_at=excluded.attempted_at','late-discovery',f.id,r.state,JSON.stringify({...r,path:'late-discovery'}),s.now());}
 out.ms=s.now()-now;
 // Daily counters for monitoring (runs, outcomes, slowest step), kept 14 days.
 const key='models:late:'+new Date(now).toISOString().slice(0,10),t=(await s.cache(key))?.data??{runs:0,captured:0,abstained:0,skipped:0,error:0,maxMs:0};t.runs++;for(const x of ['captured','abstained','skipped','error'])t[x]+=out[x];t.maxMs=Math.max(t.maxMs,out.ms);await s.putCache(key,t,14*86400000);
 return out;
}
