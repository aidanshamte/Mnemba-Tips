// Operational watchdog (scheduled stage). Runs in the hourly AND three-hourly schedules, which are separate Azure
// jobs, so a failed or missing run of one is detected by the other without a visitor or an open chat. Problems are
// emailed to the already-approved report recipients through the existing approved email service, at most once per
// distinct problem set per 6 hours. Limitation: if every job (or the database) is down, nothing here runs; that needs
// platform alerting, which would add Azure cost and therefore needs the owner's approval.
import {emailConfig, sendEmail, recipientHash, optOutKey} from './report-delivery.mjs';
import {digest} from './digest.mjs';
import {digestSchedule, DIGEST_ZONE} from './daily-digest.mjs';
import {MODEL as BB_MODEL} from '../basketball/model.mjs';

const MIN = 60000, HOUR = 60 * MIN;
// Expected cadence per schedule, with slack for a slow or skipped run.
export const RUN_LIMITS = {'0 * * * *': 2.5 * HOUR, '20 */3 * * *': 7 * HOUR, '40 3 * * *': 30 * HOUR};

export async function watchdogChecks(s, {storageGb} = {}) {
  // keys: stable identity of each problem (alert de-duplication), so changing counts or names do not re-alert.
  const now = s.now(), problems = [], info = {}, keys = [];
  for (const [cron, limit] of Object.entries(RUN_LIMITS)) {
    const ok = await s.one("SELECT MAX(started_at) t FROM cron_runs WHERE cron=? AND state IN ('success','partial')", cron);
    const last = Number(ok?.t ?? 0); info[cron] = last ? Math.round((now - last) / MIN) : null;
    if (!last || now - last > limit) { problems.push(`No completed '${cron}' run for ${last ? Math.round((now - last) / HOUR) + ' h' : 'ever'}`); keys.push(`run:${cron}`); }
  }
  // Forecasting health per sport: overdue eligible work and forecasting-stage health, not elapsed time since the last
  // insertion (2026-12-05: "No forecast captured for 184 min" fired while every eligible match in the next 48 h had a
  // forecast, and said nothing of the real fault: the stage had failed in 8 of 10 hourly runs and the late-discovery
  // rating snapshot had expired).
  const fh = await forecastHealth(s, now);
  Object.assign(info, fh.info);
  for (const p of fh.problems) { problems.push(p.text); keys.push(p.key); }
  const feed = await s.one('SELECT MAX(updated_at) t FROM fixtures');
  info.lastFixtureUpdateMin = feed?.t ? Math.round((now - Number(feed.t)) / MIN) : null;
  if (!feed?.t || now - Number(feed.t) > 2 * HOUR) problems.push(`Fixture data not refreshed for ${info.lastFixtureUpdateMin ?? '∞'} min (stale feeds)`);
  // Grading: finished matches (final for 8 h+) whose pre-kickoff forecasts the grader never decided on (no audit
  // record). Deliberate voids and withheld results have an audit record and are not a stall.
  const ungraded = await s.one("SELECT COUNT(DISTINCT p.fixture_id) n FROM analysis_forecasts p JOIN fixtures f ON f.id=p.fixture_id WHERE f.status IN ('FT','FINISHED') AND f.starts_at<? AND f.starts_at>? AND p.as_of<p.kickoff_at AND NOT EXISTS (SELECT 1 FROM analysis_grades g WHERE g.id=p.id) AND NOT EXISTS (SELECT 1 FROM analysis_grade_audit a WHERE a.forecast_id=p.id)", now - 8 * HOUR, now - 7 * 24 * HOUR);
  info.ungradedFinals = Number(ungraded?.n ?? 0);
  if (info.ungradedFinals > 25) problems.push(`${info.ungradedFinals} finished matches have ungraded forecasts (grading stalled)`);
  const unresolved = await s.one("SELECT COUNT(*) n FROM fixtures WHERE status IN ('NS','TBD','1H','2H','HT','LIVE','IN_PLAY') AND starts_at<? AND starts_at>?", now - 6 * HOUR, now - 3 * 24 * HOUR);
  info.unresolvedFinals = Number(unresolved?.n ?? 0);
  // Live data: the live worker (inside the web revision) records a heartbeat; with live matches it must be recent.
  const worker = await s.one("SELECT updated_at t FROM football_cache WHERE id='live:worker'");
  const liveNow = Number((await s.one("SELECT COUNT(*) n FROM fixtures WHERE status IN ('1H','2H','HT','ET','LIVE','IN_PLAY','P','BT') AND starts_at>? AND starts_at<?", now - 3 * HOUR, now))?.n ?? 0);
  info.liveMatches = liveNow; info.liveWorkerMin = worker?.t ? Math.round((now - Number(worker.t)) / MIN) : null;
  if (liveNow > 0 && (!worker?.t || now - Number(worker.t) > 15 * MIN)) problems.push(`Live worker silent for ${info.liveWorkerMin ?? '∞'} min with ${liveNow} matches in progress (stale live observations)`);
  // Database pressure (PostgreSQL only; skipped elsewhere). Storage limit from MNEMBA_DB_STORAGE_GB, default 32.
  try {
    const size = Number((await s.one('SELECT pg_database_size(current_database()) b')).b), conns = Number((await s.one('SELECT COUNT(*) n FROM pg_stat_activity')).n), max = Number((await s.one("SELECT setting::int m FROM pg_settings WHERE name='max_connections'")).m);
    const limit = (Number(storageGb) || 32) * 1024 ** 3; info.dbSizeGb = +(size / 1024 ** 3).toFixed(2); info.dbConnections = `${conns}/${max}`;
    if (size > 0.8 * limit) problems.push(`Database storage at ${Math.round(100 * size / limit)}% of ${Math.round(limit / 1024 ** 3)} GB`);
    if (max && conns > 0.8 * max) problems.push(`Database connections at ${conns} of ${max}`);
  } catch { info.dbSizeGb = null; }
  // Daily report (sent from 00:00 New York): by 02:00 New York the previous day's report must exist and no delivery may
  // have failed (two hourly runs, so one missed run is caught up before alerting).
  const sched = digestSchedule(now, DIGEST_ZONE, 2);
  if (sched.due) {
    const rep = await s.one('SELECT id FROM daily_reports WHERE report_date=? AND timezone=? ORDER BY version LIMIT 1', sched.reportDate, DIGEST_ZONE);
    if (!rep) problems.push(`Daily report for ${sched.reportDate} was not generated`);
    else { const bad = await s.one("SELECT COUNT(*) n FROM report_deliveries WHERE report_id=? AND state IN ('failed','unconfirmed')", rep.id); if (Number(bad?.n ?? 0) > 0) problems.push(`Daily report ${sched.reportDate}: ${bad.n} delivery failure(s)`); }
  }
  // Keyed problems (runs, forecasting) are all pushed before any unkeyed one, so indices align; the rest use their text.
  return {problems, info, keys: problems.map((p, i) => keys[i] ?? p.replace(/\d+/g, 'N'))};
}

export async function watchdogStage(service, {fetcher = globalThis.fetch} = {}) {
  const s = service.store, {problems, info, keys} = await watchdogChecks(s, {storageGb: service.env?.MNEMBA_DB_STORAGE_GB}), at = s.now();
  await s.putCache('watchdog:last', {at, problems, info}, 7 * 24 * HOUR);
  // Experiments: parameters are written by the first scheduled run after the freeze time and stamped with their actual
  // creation time and hash; evaluation counts only forecasts made after that creation time.
  try { const {shadowPolicyParameters} = await import('./market-evidence.mjs'), {firstGoalShape} = await import('./first-goal.mjs'); await shadowPolicyParameters(s); await firstGoalShape(s); } catch (e) { info.freezeError = String(e.message).slice(0, 120); }
  const cfg = emailConfig(service.env), open = await s.cache('watchdog:open');
  if (!problems.length) {
    // Recovery notice once the previously alerted problems are gone.
    if (open && cfg.ready) { const sent = await mail(service, cfg, fetcher, `Mnemba recovered: previous operational alert resolved`, `Resolved at ${new Date(at).toISOString()}:\n\n${(open.data?.problems ?? []).map(p => `- ${p}`).join('\n')}`, ['recovered', open.data?.sig ?? '', Math.floor(at / HOUR)]); if (sent.some(x => x !== 'failed')) await s.run("DELETE FROM football_cache WHERE id='watchdog:open'"); return {outcome: 'success', state: 'recovered', info, email: sent}; }
    return {outcome: 'success', state: 'healthy', info};
  }
  const sig = await digest(['watchdog', ...keys.slice().sort()]), key = `watchdog:sent:${sig}`;
  if (!cfg.ready) return {outcome: 'success', state: 'problems', problems, email: 'not-configured'};
  if (await s.cache(key)) return {outcome: 'success', state: 'problems', problems, email: 'already-alerted'};
  const text = `Mnemba operational alert (${new Date(at).toISOString()}):\n\n${problems.map(p => `- ${p}`).join('\n')}\n\nDetected by the scheduled watchdog. No action was taken automatically.`;
  const sent = await mail(service, cfg, fetcher, `Mnemba alert: ${problems.length} operational problem${problems.length > 1 ? 's' : ''}`, text, ['watchdog-mail', sig, Math.floor(at / (6 * HOUR))]);
  if (sent.some(x => x !== 'failed')) { await s.putCache(key, {at, problems}, 6 * HOUR); await s.putCache('watchdog:open', {at, problems, sig}, 30 * 24 * HOUR); }
  return {outcome: 'success', state: 'problems', problems, email: sent};
}

async function mail(service, cfg, fetcher, subject, text, idParts) {
  const s = service.store, sent = [];
  for (const to of cfg.recipients) {
    if (await s.cache(optOutKey(recipientHash(to)))) continue;
    const id = await digest([...idParts, recipientHash(to)]);
    try { const r = await sendEmail(service.env, fetcher, {to, subject, text, html: `<p>${text.replace(/[<>&]/g, '').replace(/\n/g, '<br>')}</p>`, operationId: `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`}); sent.push(r.state); }
    catch { sent.push('failed'); }
  }
  return sent;
}

const hhmm = t => new Date(Number(t)).toISOString().slice(5, 16).replace('T', ' ') + ' UTC';
const jobsOf = r => { let j; try { j = JSON.parse(r.payload); } catch { j = []; } return Array.isArray(j) ? j : j?.results ?? []; };
/** One hourly run's verdict for a stage: ok, skipped (not due) or failed with an actionable reason. */
export function stageVerdict(run, stage) {
  const jobs = jobsOf(run), i = jobs.findIndex(x => x.job === stage), m = jobs[i];
  if (!m) { const last = jobs.at(-1); return {ok: false, reason: `not reached before the run deadline (last stage '${last?.job ?? 'none'}' ended at ${last?.endS ?? '?'} s)`}; }
  if (m.state === 'not-due') return {skip: true};
  if (m.state === 'deferred') return {ok: false, reason: 'deferred: the shared sync lease was held by another process'};
  if (m.state === 'error') return {ok: false, reason: `error: ${String(m.error ?? m.result?.error ?? 'unknown').slice(0, 100)}`};
  if (stage === 'models' && m.result?.stoppedEarly && !m.result?.processed) return {ok: false, reason: `no time left: earlier stages ended at ${jobs[i - 1]?.endS ?? '?'} s, after the forecasting window`};
  return {ok: true};
}
async function stageHistory(s, now, stage) {
  const runs = await s.all("SELECT started_at,payload FROM cron_runs WHERE cron='0 * * * *' AND finished_at IS NOT NULL AND started_at>? ORDER BY started_at DESC LIMIT 24", now - 24 * HOUR);
  let failed = 0, reason = null, lastOk = null;
  for (const r of runs) { const v = stageVerdict(r, stage); if (v.skip) continue; if (v.ok) { lastOk = Number(r.started_at); break; } if (!failed++) reason = v.reason; }
  return {failed, reason, lastOk, runs: runs.length};
}

/** Football and basketball forecasting health. Overdue = eligible work past its deadline (football: timed, known 2 h+,
 * kicking off within 3 h, no pre-kickoff forecast on any linked record and no recorded reason since the record last
 * changed; basketball: tip-off within 24 h, no production prediction and no recorded abstention). Stage health = the
 * forecasting stage failed in 3+ consecutive hourly runs, or (football) the late-discovery rating snapshot is over 4 h
 * old. Shadow experiments are not counted as forecasts. */
export async function forecastHealth(s, now = s.now()) {
  const problems = [], info = {};
  const due = await s.all(`SELECT f.id,f.starts_at,f.payload,(SELECT MIN(c.known_at) FROM field_claims c WHERE c.field='fixture' AND c.entity_id=f.id) known FROM fixtures f WHERE f.status IN ('NS','TBD','TIMED','SCHEDULED') AND f.starts_at>? AND f.starts_at<?
    AND (SELECT MIN(c.known_at) FROM field_claims c WHERE c.field='fixture' AND c.entity_id=f.id)<? AND f.payload NOT LIKE '%"kickoffPrecision":"date"%'
    AND NOT EXISTS (SELECT 1 FROM fixture_identities a JOIN fixture_identities b ON b.canonical_id=a.canonical_id JOIN analysis_forecasts p ON p.fixture_id=b.fixture_id WHERE a.fixture_id=f.id AND p.as_of<f.starts_at)
    AND NOT EXISTS (SELECT 1 FROM analysis_forecasts p WHERE p.fixture_id=f.id AND p.as_of<f.starts_at)
    AND NOT EXISTS (SELECT 1 FROM analysis_processing x WHERE x.fixture_id=f.id AND x.state IN ('abstained','skipped','exploratory') AND x.attempted_at>=f.updated_at) ORDER BY f.starts_at`, now, now + 3 * HOUR, now - 2 * HOUR).catch(() => null);
  info.dueWithoutForecast = due ? due.length : null;
  info.dueWithin90Min = due ? due.filter(r => Number(r.starts_at) < now + 90 * MIN).length : null;
  const capture = await s.one('SELECT MAX(as_of) t FROM analysis_forecasts');
  info.lastCaptureMin = capture?.t ? Math.round((now - Number(capture.t)) / MIN) : null;   // informational only
  const fb = await stageHistory(s, now, 'models'), snap = (await s.cache('models:ratings'))?.data;   // RATINGS_CACHE (model-lab.mjs)
  info.footballStage = {consecutiveFailedRuns: fb.failed, lastSuccessfulRun: fb.lastOk, latestFailure: fb.reason};
  info.ratingSnapshotMin = snap?.asOf ? Math.round((now - Number(snap.asOf)) / MIN) : null;
  const overdue = due && (due.length >= 3 || info.dueWithin90Min >= 1), failing = fb.failed >= 3, snapStale = info.ratingSnapshotMin != null && info.ratingSnapshotMin > 240;
  if (overdue || failing || snapStale) {
    const first = due?.[0], p = first ? JSON.parse(first.payload) : null;
    problems.push({key: `forecast:football:${overdue ? 'overdue' : ''}:${failing ? 'stage' : ''}:${snapStale ? 'snapshot' : ''}`, text: [
      `Football forecasting: ${due?.length ?? '?'} overdue match(es) kick off within 3 h without a forecast or recorded reason (${info.dueWithin90Min ?? '?'} within 90 min)`,
      ...(p ? [`oldest waiting: ${p.home?.name} v ${p.away?.name}, kickoff ${hhmm(first.starts_at)}, listed ${first.known ? hhmm(first.known) : 'unknown'}`] : []),
      `forecasting stage failed in ${fb.failed} consecutive hourly run(s)${fb.reason ? ` (latest: ${fb.reason})` : ''}`,
      `last successful forecasting stage: ${fb.lastOk ? hhmm(fb.lastOk) : 'none in 24 h'}`,
      ...(snapStale ? [`late-discovery rating snapshot ${Math.round(info.ratingSnapshotMin / 60)} h old (needs under 3 h, so matches listed shortly before kickoff are not forecast)`] : [])].join('; ')});
  }
  // Basketball (only when the stage has ever run and games exist).
  const job = await s.one("SELECT last_success,state,error FROM update_jobs WHERE id='basketball'").catch(() => null);
  if (job && job.state !== 'disabled') {
    const games = await s.all("SELECT id,starts_at,payload FROM basketball_games WHERE status='NS' AND starts_at>? AND starts_at<? ORDER BY starts_at", now, now + 48 * HOUR).catch(() => []);
    const waiting = [];
    for (const g of games.filter(g => Number(g.starts_at) < now + 24 * HOUR)) {
      if (await s.one('SELECT 1 x FROM basketball_predictions WHERE game_id=? AND model_version=? AND created_at<starts_at LIMIT 1', g.id, BB_MODEL)) continue;
      if (await s.cache(`bball:abstain:${g.id}`)) continue;
      waiting.push(g);
    }
    const bb = await stageHistory(s, now, 'basketball'), lastSuccess = Number(job.last_success ?? 0), stale = games.length > 0 && (!lastSuccess || now - lastSuccess > 6 * HOUR);
    info.basketball = {upcoming48h: games.length, overdue: waiting.length, lastSuccess: lastSuccess || null, consecutiveFailedRuns: bb.failed};
    if (waiting.length || stale) {
      const g = waiting[0] && JSON.parse(waiting[0].payload);
      problems.push({key: `forecast:basketball:${waiting.length ? 'overdue' : ''}:${stale ? 'stage' : ''}`, text: [
        `Basketball forecasting: ${waiting.length} overdue game(s) tip off within 24 h without a prediction or recorded reason`,
        ...(g ? [`oldest waiting: ${g.away?.name} at ${g.home?.name}, tip-off ${hhmm(waiting[0].starts_at)}`] : []),
        `last successful basketball stage: ${lastSuccess ? hhmm(lastSuccess) : 'never'}`,
        `reason: ${bb.reason ?? job.error ?? 'stage not due'}`].join('; ')});
    }
  }
  return {problems, info};
}
