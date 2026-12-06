// TheStatsAPI trial collection, run manually on the existing mnemba-import job (no schedule; visitors never trigger it).
//
//   THESTATSAPI_API_KEY=(secretRef thestatsapi-key) DATABASE_URL=(secretRef) MNEMBA_DATABASE_SCHEMA=production_snapshot \
//   MNEMBA_TSA_COMMAND=status|discover|collect|validate|pause|resume|stop \
//   MNEMBA_TSA_TRIAL_CUTOFF=2026-12-12T12:00:00Z  MNEMBA_TSA_ALREADY_USED=1 \
//   [MNEMBA_TSA_COMPETITIONS=comp_3039,...]  [MNEMBA_TSA_SEASON=comp_3039:sn_6125938]  [MNEMBA_TSA_MAX_REQUESTS=400] \
//   node scripts/azure/thestatsapi-collect.mjs
//
// - Every request is reserved in tsa_budget first: the run stops before the provider-reported remaining quota reaches
//   the 50-request reserve, at the persistent trial cutoff, or when an operator pauses/stops collection.
// - The queue is persistent and leased, so an interrupted run resumes where it stopped and two workers never take the
//   same task. Holds its own lease ("tsa-collect"); never takes the scheduled jobs' advisory lock.
// - status and validate never call the provider. Prints counts only, never the key.
import {createPool, postgresDatabase} from '../../lib/azure/postgres.mjs';
import {Store} from '../../lib/football/store.mjs';
import {TsaClient, TsaStop, collect, crossCheck, enqueue, ensureBudget, seasonCompleteness, setBudgetState, tsaOpsView} from '../../lib/football/thestatsapi.mjs';

const env = process.env, command = env.MNEMBA_TSA_COMMAND ?? 'status', minutes = Number(env.MNEMBA_TSA_MINUTES ?? 50);
const pool = createPool(), store = new Store(postgresDatabase(pool)), out = {command};
let owner = null, client = null;
process.on('SIGTERM', () => { if (client) client.stopRequested = true; });
try {
  const cutoffAt = Date.parse(env.MNEMBA_TSA_TRIAL_CUTOFF ?? '');
  const budget = await ensureBudget(store, {quota: Number(env.MNEMBA_TSA_QUOTA ?? 500), reserve: Number(env.MNEMBA_TSA_RESERVE ?? 50), cutoffAt, used: Number(env.MNEMBA_TSA_ALREADY_USED ?? 0)});
  out.budgetBefore = {used: budget.used, serverRemaining: budget.server_remaining, state: budget.state, cutoff: new Date(Number(budget.cutoff_at)).toISOString()};
  if (command === 'pause' || command === 'stop') await setBudgetState(store, command === 'pause' ? 'paused' : 'stopped', env.MNEMBA_TSA_REASON ?? `operator ${command}`);
  else if (command === 'resume') await setBudgetState(store, 'run', null);
  else if (command === 'validate') {
    const season = (env.MNEMBA_TSA_SEASON ?? '').split(':')[1];
    if (!season) throw new TsaStop('MNEMBA_TSA_SEASON=comp:season required');
    out.crossCheck = await crossCheck(store, season);
    out.completeness = await seasonCompleteness(store, season);
  } else if (command === 'discover' || command === 'collect') {
    owner = await store.lock('tsa-collect', (minutes + 5) * 60000);
    if (!owner) throw new TsaStop('Another collection is running');
    if (command === 'discover') for (const c of (env.MNEMBA_TSA_COMPETITIONS ?? '').split(',').filter(x => /^comp_\w+$/.test(x))) await enqueue(store, {kind: 'coverage', target: c, priority: 10});
    if (command === 'collect' && env.MNEMBA_TSA_SEASON) {
      const [competition_id, season] = env.MNEMBA_TSA_SEASON.split(':');
      if (!/^comp_\w+$/.test(competition_id) || !/^sn_\w+$/.test(season)) throw new TsaStop('MNEMBA_TSA_SEASON must be comp_x:sn_y');
      await enqueue(store, {kind: 'season', target: season, params: {competition_id, page: 1, stats: true}, priority: 20});
    }
    client = new TsaClient(store, {key: env.THESTATSAPI_API_KEY, perMinute: Number(env.MNEMBA_TSA_PER_MINUTE ?? 20), maxRequests: Number(env.MNEMBA_TSA_MAX_REQUESTS ?? Infinity)});
    const started = Date.now();
    out.run = await collect(store, client, {owner, stopAt: store.now() + minutes * 60000, kinds: command === 'discover' ? ['coverage'] : ['season', 'stats']});
    out.seconds = Math.round((Date.now() - started) / 1000);
    if (command === 'discover') out.coverage = (await store.all("SELECT competition_id, name, season_name, id, status, finished, total, team_stats_pct, xg_pct FROM tsa_coverage WHERE status IS NULL OR status<>'not_loaded' ORDER BY competition_id, season_name DESC")).map(r => `${r.competition_id}|${r.name}|${r.season_name}|${r.id.split(':')[1]}|${r.status}|${r.finished}/${r.total}|ts${r.team_stats_pct}|xg${r.xg_pct}`);
  }
  const ops = await tsaOpsView(store);
  out.budgetAfter = ops.budget && {used: ops.budget.used, serverRemaining: ops.budget.server_remaining, state: ops.budget.state, reason: ops.budget.reason};
  out.queue = ops.queue; out.requests = ops.requests; out.raw = ops.raw; out.seasons = ops.seasons;
} catch (error) { out.error = error instanceof TsaStop ? error.message : `${error.name}: ${error.message}`; process.exitCode = error instanceof TsaStop ? 0 : 1; }
finally { if (owner) await store.unlock('tsa-collect', owner); await pool.end(); }
console.log('tsa_collect ' + JSON.stringify(out));
