// BALLDONTLIE ALL-ACCESS trial collection, run manually on the existing mnemba-import job (no schedule).
//
//   BALLDONTLIE_API_KEY=(secretRef balldontlie-api-key) DATABASE_URL=(secretRef) MNEMBA_DATABASE_SCHEMA=production_snapshot \
//   MNEMBA_BDL_COMMAND=status|seed|plan|reindex|collect|pause|resume|stop  MNEMBA_BDL_CUTOFF=2026-12-14T12:00:00Z \
//   MNEMBA_BDL_COMPUTE_HOURS=150  [MNEMBA_BDL_SEED=breadth|depth] [MNEMBA_BDL_PLAN=1] [MNEMBA_BDL_MINUTES=50] [MNEMBA_BDL_MAX_REQUESTS=n] \
//   node scripts/azure/bdl-collect.mjs
//
// - Compute: every collect run adds its wall time to bdl_collect_state.compute_used_s and refuses to start, or
//   shortens itself, once the persistent cap (approved ~$5 at 0.25 vCPU / 0.5 GiB) is reached. Restarts never reset it.
// - status, seed, plan and reindex never call the provider. Prints counts only, never the key.
// - collect holds its own lease ("bdl-collect"), never the scheduled jobs' lock, and shares production's per-minute
//   counter with headroom for live scores (see lib/basketball/bdl-collect.mjs).
import {createPool, postgresDatabase} from '../../lib/azure/postgres.mjs';
import {Store} from '../../lib/football/store.mjs';
import {BDL_PLANS, BDL_SEEDS, BdlCollector, BdlStop, bdlCollectView, collect, computeAllowance, reindexEntities, recordCompute, enqueue, ensureCollectState, planBatches, setCollectState} from '../../lib/basketball/bdl-collect.mjs';

const started = Date.now(), env = process.env, command = env.MNEMBA_BDL_COMMAND ?? 'status', minutes = Number(env.MNEMBA_BDL_MINUTES ?? 50);

{
  const pool = createPool(), store = new Store(postgresDatabase(pool)), out = {command};
  let owner = null, client = null;
  process.on('SIGTERM', () => { if (client) client.stopRequested = true; });
  try {
    const st = await ensureCollectState(store, {cutoffAt: Date.parse(env.MNEMBA_BDL_CUTOFF ?? ''), computeCapSeconds: Number(env.MNEMBA_BDL_COMPUTE_HOURS) * 3600});
    out.stateBefore = {state: st.state, used: st.used, cutoff: new Date(Number(st.cutoff_at)).toISOString(), computeHours: `${(Number(st.compute_used_s) / 3600).toFixed(2)} of ${Number(st.compute_cap_s) / 3600}`};
    if (command === 'pause' || command === 'stop') await setCollectState(store, command === 'pause' ? 'paused' : 'stopped', env.MNEMBA_BDL_REASON ?? `operator ${command}`);
    else if (command === 'resume') await setCollectState(store, 'run', null);
    else if (command === 'seed') { out.seeded = []; for (const x of BDL_SEEDS[env.MNEMBA_BDL_SEED ?? 'breadth'] ?? []) out.seeded.push(await enqueue(store, x)); }
    else if (command === 'plan') out.plan = await runPlans(store);
    else if (command === 'reindex') out.reindex = await reindexEntities(store);
    else if (command === 'normalize') { const {normalizeBdl} = await import('../../lib/basketball/bdl-normalize.mjs'); out.normalize = await normalizeBdl(store); }  // stored evidence only; no provider requests
    else if (command === 'collect') {
      const allowance = await computeAllowance(store, minutes * 60);
      if (allowance < 120) throw new BdlStop('approved compute is used up');
      owner = await store.lock('bdl-collect', (minutes + 5) * 60000);
      if (!owner) throw new BdlStop('Another collection is running');
      if (env.MNEMBA_BDL_PLAN === '1') out.plan = await runPlans(store);
      client = new BdlCollector(store, {key: env.BALLDONTLIE_API_KEY, maxRequests: Number(env.MNEMBA_BDL_MAX_REQUESTS ?? Infinity)});
      const t0 = Date.now();
      out.run = await collect(store, client, {owner, stopAt: store.now() + (allowance - 60) * 1000});
      out.seconds = Math.round((Date.now() - t0) / 1000);
      if (env.MNEMBA_BDL_PLAN === '1') out.planAfter = await runPlans(store);
    }
    out.view = await bdlCollectView(store);
  } catch (error) { out.error = error instanceof BdlStop ? error.message : `${error.name}: ${error.message}`; process.exitCode = error instanceof BdlStop ? 0 : 1; }
  finally {
    if (command === 'collect' || command === 'normalize') await recordCompute(store, (Date.now() - started) / 1000 + 30).catch(() => {}); // +30 s for container start-up
    if (owner) await store.unlock('bdl-collect', owner); await pool.end();
  }
  console.log('bdl_collect ' + JSON.stringify(out));
}

async function runPlans(store) {
  const res = {};
  for (const p of BDL_PLANS) { const r = await planBatches(store, p); if (r.tasks || r.skippedNotFinal) res[`${p.path}${p.season ? `@${p.season}` : ''}`] = r; }
  return res;
}
