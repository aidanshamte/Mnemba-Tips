// Unattended BALLDONTLIE trial worker (2026-12-09). Until then collection and normalisation were restarted by shell
// loops on the operator's laptop: they stopped whenever the laptop slept, and the normalisation loop slept 5 h after
// each pass, so its schedule slid later every time (17:52 -> 23:18 UTC on 2026-12-08). The worker now runs on the
// existing mnemba-import job's own hourly schedule with the same resources (0.25 vCPU / 0.5 GiB), the same leases
// ("bdl-collect", "bdl-normalize"), the same persistent compute cap and cutoff (restarts never reset or extend them).
//
// Priorities: production (live scores, forecasting, grading, report delivery) first. Collection already yields
// per-minute request slots to production (bdl-collect.mjs). Normalisation is the heavy database step; it runs at the
// end of the hour, never while the hourly forecasting run holds its lock (advisory 714025, scripts/azure/job.mjs) or
// while the database is busy, and stops at its deadline. Every pass is logged in bdl_ops_runs with what it did, what
// it skipped and why, and what failed; an unfinished pass is recorded as unfinished, never as completed.
import {NormalizeDeadline} from './bdl-normalize.mjs';

const MIN = 60000, HOUR = 60 * MIN;
export const bdlWorkerMigration = [
  `CREATE TABLE IF NOT EXISTS bdl_ops_runs (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER, outcome TEXT NOT NULL, payload TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS bdl_ops_runs_started ON bdl_ops_runs(started_at)`,
];
export const WORKER = {budgetMs: 52 * MIN, normalizeEveryMs: 4 * HOUR, normalizeReserveMs: 14 * MIN, minNormalizeMs: 5 * MIN, busyActive: 6};

/** Database pressure: the hourly forecasting run active, or many active queries. Unknown (e.g. SQLite) is not busy. */
export async function dbPressure(s) {
  try {
    const r = await s.one("SELECT (SELECT COUNT(*) FROM pg_locks WHERE locktype='advisory' AND objid=714025 AND granted) hourly, (SELECT COUNT(*) FROM pg_stat_activity WHERE state='active' AND pid<>pg_backend_pid()) active");
    const hourly = Number(r.hourly) > 0, active = Number(r.active);
    return {hourly, active, busy: hourly || active >= WORKER.busyActive};
  } catch { return {unknown: true, busy: false}; }
}

const msg = e => String(e?.message ?? e).replace(/postgres(ql)?:\/\/\S+/gi, '[connection]').slice(0, 200);
const iso = t => t ? new Date(Number(t)).toISOString().slice(0, 16) + 'Z' : 'never';

/** One pass. collectRun({stopAt}) and normalizeRun({stopAt}) are injected (the job script wires the real ones). */
export async function runTrialWorker(s, {collectRun, normalizeRun, startedAt = Date.now(), clock = () => Date.now(), pressure = dbPressure, opts = WORKER}) {
  const id = `bdl-worker:${startedAt}`, out = {collect: null, normalize: null, skipped: [], errors: []};
  await s.run('INSERT INTO bdl_ops_runs(id,started_at,outcome,payload) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING', id, startedAt, 'running', '{}');
  try {
    const st = await s.one("SELECT state, reason, cutoff_at FROM bdl_collect_state WHERE id='trial'");
    const lastNorm = Number((await s.one('SELECT MAX(at) at FROM bdl_normalize_runs'))?.at ?? 0);
    const lastRaw = Number((await s.one('SELECT MAX(fetched_at) at FROM bdl_raw'))?.at ?? 0);
    const collecting = st?.state === 'run' && Number(st.cutoff_at) > clock(), end = startedAt + opts.budgetMs;
    // Due every 4 h while new evidence arrives; once collection has ended, one final pass covers what is left.
    const due = lastRaw > lastNorm && (clock() - lastNorm >= opts.normalizeEveryMs || !collecting);
    if (collecting) {
      try { out.collect = await collectRun({stopAt: due ? end - opts.normalizeReserveMs : end}); if (out.collect?.skipped) out.skipped.push(`collection: ${out.collect.skipped}`); }
      catch (e) { out.errors.push(`collection: ${msg(e)}`); }
    } else out.skipped.push(`collection: ${!st ? 'no collection state' : st.state !== 'run' ? `${st.state}${st.reason ? ` (${st.reason})` : ''}` : 'cutoff reached'}`);
    if (!due) out.skipped.push(lastRaw <= lastNorm ? 'normalisation: no new evidence since the last pass' : `normalisation: next pass due 4 h after ${iso(lastNorm)}`);
    else {
      const p = await pressure(s);
      if (p.busy) out.skipped.push(`normalisation: database busy (${p.hourly ? 'hourly forecasting run active' : `${p.active} active queries`}); retried next hour`);
      else if (end - clock() < opts.minNormalizeMs) out.skipped.push('normalisation: not enough time left in this pass; retried next hour');
      else {
        const owner = await s.lock('bdl-normalize', end - clock() + 5 * MIN);
        if (!owner) out.skipped.push('normalisation: another pass holds the lease');
        else try {
          const r = await normalizeRun({stopAt: end});
          out.normalize = {state: 'complete', version: r.version, at: r.at, validated: Object.fromEntries(Object.entries(r.byLeague ?? {}).map(([k, v]) => [k, v.validatedRecords ?? 0]))};
        } catch (e) {
          if (e instanceof NormalizeDeadline) out.normalize = {state: 'unfinished', reason: e.message};
          else out.errors.push(`normalisation: ${msg(e)}`);
        } finally { await s.unlock('bdl-normalize', owner); }
      }
    }
  } catch (e) { out.errors.push(`worker: ${msg(e)}`); }
  out.outcome = out.errors.length ? 'error' : out.normalize?.state === 'unfinished' ? 'unfinished' : 'success';
  await s.run('UPDATE bdl_ops_runs SET finished_at=?, outcome=?, payload=? WHERE id=?', clock(), out.outcome, JSON.stringify(out), id).catch(() => {});
  return out;
}

/** Monitoring: last pass, last successful collection and normalisation, queue age, skipped work and failures (24 h). */
export async function bdlOpsView(s, now = Date.now()) {
  const runs = await s.all('SELECT started_at, finished_at, outcome, payload FROM bdl_ops_runs WHERE started_at>=? AND started_at<? ORDER BY started_at DESC', now - 24 * HOUR, now);
  const last = runs[0] ?? (await s.one('SELECT started_at, finished_at, outcome, payload FROM bdl_ops_runs WHERE started_at<? ORDER BY started_at DESC LIMIT 1', now));
  const lastOk = await s.one('SELECT MAX(reserved_at) at FROM bdl_requests WHERE status=200');
  const lastNorm = await s.one('SELECT MAX(at) at FROM bdl_normalize_runs');
  const oldest = await s.one("SELECT MIN(created_at) at, COUNT(*) n FROM bdl_queue WHERE state='pending'");
  const skipped = {}, errors = [];
  for (const r of runs) { const p = JSON.parse(r.payload || '{}'); for (const k of p.skipped ?? []) { const key = k.replace(/\d{4}-\d\d-\d\dT[\d:]+Z?/g, 'T').replace(/\d+ active/, 'n active'); skipped[key] = (skipped[key] ?? 0) + 1; } errors.push(...(p.errors ?? [])); }
  const outcomes = {}; for (const r of runs) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
  const ageH = t => t ? Math.round((now - Number(t)) / HOUR * 10) / 10 : null;
  return {lastRun: last ? {at: iso(last.started_at), outcome: last.outcome} : null, runs24h: runs.length, outcomes, lastCollectedAt: iso(lastOk?.at), lastCollectedHoursAgo: ageH(lastOk?.at),
    lastNormalizedAt: iso(lastNorm?.at), lastNormalizedHoursAgo: ageH(lastNorm?.at), pendingTasks: Number(oldest?.n ?? 0), oldestPendingHours: ageH(oldest?.at), skipped, errors: errors.slice(0, 5)};
}

/** Report line(s). Stale collection or normalisation is stated as such, never hidden behind a successful job count. */
export function opsLines(v) {
  if (!v) return [];
  if (v.error) return [`BALLDONTLIE unattended worker: status unavailable for this report (${v.error}).`];
  const stale = [];
  if (v.lastCollectedHoursAgo != null && v.lastCollectedHoursAgo > 2) stale.push(`no successful collection for ${v.lastCollectedHoursAgo} h`);
  if (v.lastNormalizedHoursAgo != null && v.lastNormalizedHoursAgo > 8) stale.push(`no normalisation for ${v.lastNormalizedHoursAgo} h`);
  const sk = Object.entries(v.skipped).map(([k, n]) => `${k} (${n}x)`).join('; ');
  return [`BALLDONTLIE unattended worker: ${v.runs24h} passes in 24 h (${Object.entries(v.outcomes).map(([k, n]) => `${n} ${k}`).join(', ') || 'none'}); last pass ${v.lastRun ? `${v.lastRun.at} ${v.lastRun.outcome}` : 'never'}; last collected ${v.lastCollectedAt}; last normalised ${v.lastNormalizedAt}; ${v.pendingTasks} tasks pending, oldest queued ${v.oldestPendingHours ?? 0} h ago.${stale.length ? ` ATTENTION: ${stale.join('; ')}.` : ''}${sk ? ` Skipped: ${sk}.` : ''}${v.errors.length ? ` Failures: ${v.errors.join('; ')}.` : ''}`];
}
