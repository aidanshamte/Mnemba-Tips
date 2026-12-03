import {createPool,postgresDatabase} from '../../lib/azure/postgres.mjs';
import {Store} from '../../lib/football/store.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {liveTick,publishLive} from '../../lib/football/live.mjs';
import {fdfaLiveTick} from '../../lib/football/fivedollar.mjs';
import {sweepInplay} from '../../lib/football/inplay.mjs';
import {basketballLiveTick} from '../../lib/basketball/balldontlie.mjs';
import {gradeBasketballFinals} from '../../lib/basketball/service.mjs';
import {profileTick} from '../../lib/football/team-profiles.mjs';
import {lateForecastTick} from '../../lib/football/model-lab.mjs';
import {workerLeadership} from '../../lib/football/worker-leader.mjs';
const pool=createPool(),store=new Store(postgresDatabase(pool));let stopping=false,timer,wake,fdfaLive=0;
const stop=()=>{stopping=true;clearTimeout(timer);wake?.();};process.on('SIGTERM',stop);process.on('SIGINT',stop);
const pause=ms=>new Promise(resolve=>{wake=resolve;timer=setTimeout(resolve,ms);});
try{
 const service=new IntelligenceService(store,process.env);await service.initialize();
 while(!stopping){
  const client=await pool.connect();let result;
  // Only the newest revision's worker does background work; the warm rollback revision idles (see worker-leader).
  const lead=await workerLeadership(store).catch(()=>({isLeader:true}));
  if(!lead.isLeader){client.release();console.log('mnemba_live',JSON.stringify({state:'standby',leader:lead.leader}));if(!stopping)await pause(60000);continue;}
  try{const {rows}=await client.query('SELECT pg_try_advisory_lock(714026) AS locked');if(rows[0].locked){
   // Batched paid-provider live tick first (own cadence, shared limiter), then the per-fixture LiveScore task.
   const fdfa=await fdfaLiveTick(service,{publish:id=>publishLive(service,id)}).catch(e=>({state:'error',error:String(e.message).slice(0,200)}));
   if(fdfa.state!=='not-due')console.log('mnemba_live_fdfa',JSON.stringify(fdfa));
   if(Number.isFinite(fdfa.live))fdfaLive=fdfa.live;
   result=await liveTick(service);
   const bb=await basketballLiveTick(service).catch(e=>({state:'error',error:String(e.message).slice(0,160)}));/* Settle as soon as a verified final is stored (idempotent; previously waited for the hourly stage, ~19 min). */if(bb.changed>0)bb.graded=await gradeBasketballFinals(service.store).catch(e=>`error: ${String(e.message).slice(0,80)}`);if(!['idle','not-due','disabled'].includes(bb.state))console.log('mnemba_live_basketball',JSON.stringify(bb));
   const sweep=await sweepInplay(service).catch(e=>({error:String(e.message).slice(0,160)}));if(sweep.refreshed||sweep.error)console.log('mnemba_inplay_sweep',JSON.stringify(sweep));
   // Learn from newly verified finals within minutes (bounded: 25 matches, 20 s, every 2 min; last 3 days only).
   const prof=await profileTick(service).catch(e=>({state:'error',error:String(e.message).slice(0,160)}));if(!['not-due','backlog'].includes(prof.state)&&(prof.football?.applied||prof.basketball?.applied||prof.error))console.log('mnemba_profiles',JSON.stringify(prof));
   // Forecast fixtures first listed shortly before kickoff (bounded: 8 fixtures, 20 s, every 2 min; never after kickoff).
   const late=await lateForecastTick(service).catch(e=>({state:'error',error:String(e.message).slice(0,160)}));if(!['not-due','idle'].includes(late.state))console.log('mnemba_late_forecast',JSON.stringify(late));
  }}
  catch{result={state:'database-unavailable'};}
  finally{await client.query('SELECT pg_advisory_unlock(714026)').catch(()=>{});client.release();}
  if(result)console.log('mnemba_live',JSON.stringify(result));
  // While matches are live, wake every 10 s so the 20 s provider cadence is met; providers enforce their own cadence.
  if(!stopping)await pause(result?.state==='not-configured'&&!(fdfaLive>0)?300000:fdfaLive>0?10000:Math.max(15000,Number(process.env.MNEMBA_LIVE_TICK_MS)||30000));
 }
}finally{await pool.end();}
