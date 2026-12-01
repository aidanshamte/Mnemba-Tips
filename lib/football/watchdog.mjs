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

export async function watchdogChecks(s) {
  const now = s.now(), problems = [], info = {};
  for (const [cron, limit] of Object.entries(RUN_LIMITS)) {
    const ok = await s.one("SELECT MAX(started_at) t FROM cron_runs WHERE cron=? AND state IN ('success','partial')", cron);
    const last = Number(ok?.t ?? 0); info[cron] = last ? Math.round((now - last) / MIN) : null;
    if (!last || now - last > limit) problems.push(`No completed '${cron}' run for ${last ? Math.round((now - last) / HOUR) + ' h' : 'ever'}`);
  }
  // Missed forecast deadline: timed, scheduled fixtures kicking off within the next hour, known for 3 h or more, with no
  // pre-kickoff forecast on any linked record and no attempt in the last 3 h.
  const due = await s.one(`SELECT COUNT(*) n FROM fixtures f WHERE f.status IN ('NS','TBD','TIMED','SCHEDULED') AND f.starts_at>? AND f.starts_at<?
    AND (SELECT MIN(c.known_at) FROM field_claims c WHERE c.field='fixture' AND c.entity_id=f.id)<? AND f.payload NOT LIKE '%"kickoffPrecision":"date"%'
    AND NOT EXISTS (SELECT 1 FROM fixture_identities a JOIN fixture_identities b ON b.canonical_id=a.canonical_id JOIN analysis_forecasts p ON p.fixture_id=b.fixture_id WHERE a.fixture_id=f.id AND p.as_of<f.starts_at)
    AND NOT EXISTS (SELECT 1 FROM analysis_processing x WHERE x.fixture_id=f.id AND x.attempted_at>?)`, now, now + HOUR, now - 3 * HOUR, now - 3 * HOUR).catch(() => null);
  info.dueUnattempted = due ? Number(due.n) : null;
  if (due && Number(due.n) > 5) problems.push(`${due.n} fixtures kick off within an hour with no forecast and no attempt in 3 h (capture stalled)`);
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
  // Daily report: by 10:00 New York the previous day's report must exist and no delivery may have failed.
  const sched = digestSchedule(now, DIGEST_ZONE, 10);
  if (sched.due) {
    const rep = await s.one('SELECT id FROM daily_reports WHERE report_date=? AND timezone=? ORDER BY version LIMIT 1', sched.reportDate, DIGEST_ZONE);
    if (!rep) problems.push(`Daily report for ${sched.reportDate} was not generated`);
    else { const bad = await s.one("SELECT COUNT(*) n FROM report_deliveries WHERE report_id=? AND state IN ('failed','unconfirmed')", rep.id); if (Number(bad?.n ?? 0) > 0) problems.push(`Daily report ${sched.reportDate}: ${bad.n} delivery failure(s)`); }
  }
  return {problems, info};
}

export async function watchdogStage(service, {fetcher = globalThis.fetch} = {}) {
  const s = service.store, {problems, info} = await watchdogChecks(s), at = s.now();
  await s.putCache('watchdog:last', {at, problems, info}, 7 * 24 * HOUR);
  if (!problems.length) return {outcome: 'success', state: 'healthy', info};
  const sig = await digest(['watchdog', ...problems.map(p => p.replace(/\d+/g, 'N')).sort()]), key = `watchdog:sent:${sig}`;
  const cfg = emailConfig(service.env);
  if (!cfg.ready) return {outcome: 'success', state: 'problems', problems, email: 'not-configured'};
  if (await s.cache(key)) return {outcome: 'success', state: 'problems', problems, email: 'already-alerted'};
  const text = `Mnemba operational alert (${new Date(at).toISOString()}):\n\n${problems.map(p => `- ${p}`).join('\n')}\n\nDetected by the scheduled watchdog. No action was taken automatically.`;
  const sent = [];
  for (const to of cfg.recipients) {
    if (await s.cache(optOutKey(recipientHash(to)))) continue;
    const id = await digest(['watchdog-mail', sig, recipientHash(to), Math.floor(at / (6 * HOUR))]);
    try { const r = await sendEmail(service.env, fetcher, {to, subject: `Mnemba alert: ${problems.length} operational problem${problems.length > 1 ? 's' : ''}`, text, html: `<p>Mnemba operational alert</p><ul>${problems.map(p => `<li>${p.replace(/[<>&]/g, '')}</li>`).join('')}</ul><p>Detected by the scheduled watchdog.</p>`, operationId: `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`}); sent.push(r.state); }
    catch { sent.push('failed'); }
  }
  if (sent.some(x => x !== 'failed')) await s.putCache(key, {at, problems}, 6 * HOUR);
  return {outcome: 'success', state: 'problems', problems, email: sent};
}
