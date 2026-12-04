// Operational watchdog (scheduled stage). Runs in the hourly AND three-hourly schedules, which are separate Azure
// jobs, so a failed or missing run of one is detected by the other without a visitor or an open chat. Problems are
// emailed to the already-approved report recipients through the existing approved email service, at most once per
// distinct problem set per 6 hours. Limitation: if every job (or the database) is down, nothing here runs; that needs
// platform alerting, which would add Azure cost and therefore needs the owner's approval.
import {emailConfig, sendEmail, recipientHash, optOutKey} from './report-delivery.mjs';
import {digest} from './digest.mjs';
import {digestSchedule, DIGEST_ZONE} from './daily-digest.mjs';

const MIN = 60000, HOUR = 60 * MIN;
// Expected cadence per schedule, with slack for a slow or skipped run.
export const RUN_LIMITS = {'0 * * * *': 2.5 * HOUR, '20 */3 * * *': 7 * HOUR, '40 3 * * *': 30 * HOUR};

export async function watchdogChecks(s, {storageGb} = {}) {
  const now = s.now(), problems = [], info = {};
  for (const [cron, limit] of Object.entries(RUN_LIMITS)) {
    const ok = await s.one("SELECT MAX(started_at) t FROM cron_runs WHERE cron=? AND state IN ('success','partial')", cron);
    const last = Number(ok?.t ?? 0); info[cron] = last ? Math.round((now - last) / MIN) : null;
    if (!last || now - last > limit) problems.push(`No completed '${cron}' run for ${last ? Math.round((now - last) / HOUR) + ' h' : 'ever'}`);
  }
  // Deadline-aware: timed fixtures kicking off within the next 3 h (known for 2 h+) with no pre-kickoff forecast on any
  // linked record and no explained outcome (abstention/skip with a reason) since their record last changed. The hourly
  // cadence means each such match is checked at least twice before kickoff.
  const due = await s.all(`SELECT f.id,f.starts_at FROM fixtures f WHERE f.status IN ('NS','TBD','TIMED','SCHEDULED') AND f.starts_at>? AND f.starts_at<?
    AND (SELECT MIN(c.known_at) FROM field_claims c WHERE c.field='fixture' AND c.entity_id=f.id)<? AND f.payload NOT LIKE '%"kickoffPrecision":"date"%'
    AND NOT EXISTS (SELECT 1 FROM fixture_identities a JOIN fixture_identities b ON b.canonical_id=a.canonical_id JOIN analysis_forecasts p ON p.fixture_id=b.fixture_id WHERE a.fixture_id=f.id AND p.as_of<f.starts_at)
    AND NOT EXISTS (SELECT 1 FROM analysis_forecasts p WHERE p.fixture_id=f.id AND p.as_of<f.starts_at)
    AND NOT EXISTS (SELECT 1 FROM analysis_processing x WHERE x.fixture_id=f.id AND x.state IN ('abstained','skipped','exploratory') AND x.attempted_at>=f.updated_at)`, now, now + 3 * HOUR, now - 2 * HOUR).catch(() => null);
  info.dueWithoutForecast = due ? due.length : null;
  info.dueWithin90Min = due ? due.filter(r => Number(r.starts_at) < now + 90 * MIN).length : null;
  if (due && (due.length >= 3 || info.dueWithin90Min >= 1)) problems.push(`${due.length} eligible fixtures kick off within 3 h without a forecast or recorded reason (${info.dueWithin90Min} within 90 min)`);
  const capture = await s.one('SELECT MAX(as_of) t FROM analysis_forecasts');
  info.lastCaptureMin = capture?.t ? Math.round((now - Number(capture.t)) / MIN) : null;
  if (!capture?.t || now - Number(capture.t) > 3 * HOUR) problems.push(`No forecast captured for ${info.lastCaptureMin ?? '∞'} min`);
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
  return {problems, info};
}

export async function watchdogStage(service, {fetcher = globalThis.fetch} = {}) {
  const s = service.store, {problems, info} = await watchdogChecks(s, {storageGb: service.env?.MNEMBA_DB_STORAGE_GB}), at = s.now();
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
  const sig = await digest(['watchdog', ...problems.map(p => p.replace(/\d+/g, 'N')).sort()]), key = `watchdog:sent:${sig}`;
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
