// BALLDONTLIE ALL-ACCESS trial collection, run manually on the existing mnemba-import job (no schedule).
//
//   BALLDONTLIE_API_KEY=(secretRef balldontlie-api-key) DATABASE_URL=(secretRef) MNEMBA_DATABASE_SCHEMA=production_snapshot \
//   MNEMBA_BDL_COMMAND=status|seed|plan|collect|pause|resume|stop  MNEMBA_BDL_CUTOFF=2026-12-14T12:00:00Z \
//   [MNEMBA_BDL_SEED=core|older] [MNEMBA_BDL_PLAN=1] [MNEMBA_BDL_MINUTES=50] [MNEMBA_BDL_MAX_REQUESTS=n] \
//   node scripts/azure/bdl-collect.mjs
//
// - status, seed and plan never call the provider. Prints counts only, never the key.
// - collect holds its own lease ("bdl-collect"), never the scheduled jobs' lock, and shares production's per-minute
//   counter with headroom for live scores (see lib/basketball/bdl-collect.mjs).
import {createPool, postgresDatabase} from '../../lib/azure/postgres.mjs';
import {Store} from '../../lib/football/store.mjs';
import {BDL_PLANS, BDL_SEEDS, BdlCollector, BdlStop, bdlCollectView, collect, enqueue, ensureCollectState, planBatches, setCollectState} from '../../lib/basketball/bdl-collect.mjs';

const env = process.env, command = env.MNEMBA_BDL_COMMAND ?? 'status', minutes = Number(env.MNEMBA_BDL_MINUTES ?? 50);

{
  const pool = createPool(), store = new Store(postgresDatabase(pool)), out = {command};
  let owner = null, client = null;
  process.on('SIGTERM', () => { if (client) client.stopRequested = true; });
  try {
    const st = await ensureCollectState(store, {cutoffAt: Date.parse(env.MNEMBA_BDL_CUTOFF ?? '')});
    out.stateBefore = {state: st.state, used: st.used, cutoff: new Date(Number(st.cutoff_at)).toISOString()};
    if (command === 'pause' || command === 'stop') await setCollectState(store, command === 'pause' ? 'paused' : 'stopped', env.MNEMBA_BDL_REASON ?? `operator ${command}`);
    else if (command === 'resume') await setCollectState(store, 'run', null);
    else if (command === 'seed') { out.seeded = []; for (const x of BDL_SEEDS[env.MNEMBA_BDL_SEED ?? 'core'] ?? []) out.seeded.push(await enqueue(store, x)); }
    else if (command === 'plan') out.plan = await runPlans(store);
    else if (command === 'collect') {
      owner = await store.lock('bdl-collect', (minutes + 5) * 60000);
      if (!owner) throw new BdlStop('Another collection is running');
      if (env.MNEMBA_BDL_PLAN === '1') out.plan = await runPlans(store);
      client = new BdlCollector(store, {key: env.BALLDONTLIE_API_KEY, maxRequests: Number(env.MNEMBA_BDL_MAX_REQUESTS ?? Infinity)});
      const t0 = Date.now();
      out.run = await collect(store, client, {owner, stopAt: store.now() + minutes * 60000});
      out.seconds = Math.round((Date.now() - t0) / 1000);
      if (env.MNEMBA_BDL_PLAN === '1') out.planAfter = await runPlans(store);
    }
    out.view = await bdlCollectView(store);
  } catch (error) { out.error = error instanceof BdlStop ? error.message : `${error.name}: ${error.message}`; process.exitCode = error instanceof BdlStop ? 0 : 1; }
  finally { if (owner) await store.unlock('bdl-collect', owner); await pool.end(); }
  console.log('bdl_collect ' + JSON.stringify(out));
}

async function runPlans(store) {
  const res = {};
  for (const p of BDL_PLANS) { const r = await planBatches(store, p); if (r.tasks || r.skippedNotFinal) res[`${p.path}${p.season ? `@${p.season}` : ''}`] = r; }
  return res;
}
