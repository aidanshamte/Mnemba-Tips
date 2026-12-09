// Hourly unattended BALLDONTLIE trial worker: the scheduled command of the existing mnemba-import job (2026-12-09),
// replacing operator-run loops. Same resources (0.25 vCPU / 0.5 GiB), lease, compute cap and cutoff as
// scripts/azure/bdl-collect.mjs, which stays available for manual status/pause/stop commands.
//   BALLDONTLIE_API_KEY=(secretRef) DATABASE_URL=(secretRef) MNEMBA_DATABASE_SCHEMA MNEMBA_BDL_CUTOFF MNEMBA_BDL_COMPUTE_HOURS
// Prints one summary line; never prints the key. Exit code 1 only for a failed pass (alerts), not for skipped work.
import {createPool, postgresDatabase} from '../../lib/azure/postgres.mjs';
import {Store} from '../../lib/football/store.mjs';
import {BdlCollector, BdlStop, collect, computeAllowance, ensureCollectState, recordCompute} from '../../lib/basketball/bdl-collect.mjs';
import {normalizeBdl} from '../../lib/basketball/bdl-normalize.mjs';
import {runTrialWorker, bdlOpsView, bdlWorkerMigration} from '../../lib/basketball/bdl-worker.mjs';

const started = Date.now(), env = process.env, pool = createPool(), store = new Store(postgresDatabase(pool));
let client = null;
process.on('SIGTERM', () => { if (client) client.stopRequested = true; });
try {
  for (const sql of bdlWorkerMigration) await store.run(sql);  // additive table only (not the full Store.init)
  await ensureCollectState(store, {cutoffAt: Date.parse(env.MNEMBA_BDL_CUTOFF ?? ''), computeCapSeconds: Number(env.MNEMBA_BDL_COMPUTE_HOURS) * 3600});
  const out = await runTrialWorker(store, {startedAt: started,
    collectRun: async ({stopAt}) => {
      const allowance = await computeAllowance(store, Math.floor((stopAt - Date.now()) / 1000));
      if (allowance < 120) return {skipped: 'approved compute is used up'};
      const owner = await store.lock('bdl-collect', allowance * 1000 + 5 * 60000);
      if (!owner) return {skipped: 'another collection holds the lease'};
      try {
        client = new BdlCollector(store, {key: env.BALLDONTLIE_API_KEY});
        const r = await collect(store, client, {owner, stopAt: Math.min(stopAt, Date.now() + (allowance - 60) * 1000)});
        return {tasks: r.tasks, requests: r.requests, rows: r.rows, failed: r.failed, byStatus: r.byStatus, stoppedBecause: r.stoppedBecause ?? null};
      } finally { await store.unlock('bdl-collect', owner); }
    },
    normalizeRun: ({stopAt}) => normalizeBdl(store, {stopAt})});
  out.ops = await bdlOpsView(store);
  console.log('bdl_worker ' + JSON.stringify(out));
  if (out.outcome === 'error') process.exitCode = 1;
} catch (error) { console.log('bdl_worker ' + JSON.stringify({error: error instanceof BdlStop ? error.message : `${error.name}: ${String(error.message).replace(/postgres(ql)?:\/\/\S+/gi, '[connection]').slice(0, 200)}`})); process.exitCode = error instanceof BdlStop ? 0 : 1; }
finally { await recordCompute(store, (Date.now() - started) / 1000 + 30).catch(() => {}); await pool.end(); }
