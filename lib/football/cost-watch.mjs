// Heroku cost watch (owner-approved budget, 2026-12-12: at most $19.35/month; the GitHub Student credit covers $13 of it).
// Once a day, from the hourly job (which holds the email transport), the month's cost is projected from what this app
// actually ran: the fixed plans for the whole month plus one-off dyno time measured from the run records (cron_runs for
// the scheduled jobs, bdl_ops_runs for the basketball collector) and a boot allowance per scheduler start, extrapolated
// to the end of the month. The owner is emailed once per month and level when the projection reaches 95% of the budget
// ('near') and again if it exceeds it ('over'), so there is time to act before money is spent. Read-only apart from
// its own status cache; no provider calls. Heroku bills dynos per second, so this projection is an upper estimate.
import {digest} from './digest.mjs';
import {emailConfig, sendEmail} from './report-delivery.mjs';

export const HEROKU_PLAN = {
  // Monthly list prices (heroku.com/pricing, checked 2026-12-12). Counted for the full month (conservative).
  fixed: [{item: 'Web dyno (Basic)', cents: 700}, {item: 'Heroku Postgres Essential-1', cents: 900}],
  oneOffCentsPerHour: 700 / 720, // Basic one-off dynos: the Basic rate, per second
  bootSeconds: 15, // container start and exit per scheduler invocation, not in the run records
  // Scheduler invocations per day: update-0 hourly, update-1 hourly (exits at once unless the hour is a multiple of 3),
  // update-2 daily. The basketball collector's starts are counted from its own run records.
  schedulerStartsPerDay: 24 + 24 + 1,
};
const DAY = 86400000;
const usd = c => `$${(c / 100).toFixed(2)}`;

export function projectCost({now, monthStart, monthEnd, jobMs, collectorMs, collectorStarts, budgetCents, plan = HEROKU_PLAN}) {
  const elapsed = Math.max(now - monthStart, 0), fraction = Math.max(elapsed / (monthEnd - monthStart), 1 / 30);
  const bootS = (elapsed / DAY * plan.schedulerStartsPerDay + collectorStarts) * plan.bootSeconds;
  const oneOffHours = (jobMs + collectorMs) / 3600000 + bootS / 3600;
  const fixedCents = plan.fixed.reduce((n, f) => n + f.cents, 0), oneOffToDateCents = oneOffHours * plan.oneOffCentsPerHour;
  const projectedCents = Math.round(fixedCents + oneOffToDateCents / fraction);
  const level = projectedCents > budgetCents ? 'over' : projectedCents >= budgetCents * 0.95 ? 'near' : 'ok';
  return {level, projectedCents, budgetCents, fixedCents, oneOffHoursToDate: Math.round(oneOffHours * 100) / 100, oneOffToDateCents: Math.round(oneOffToDateCents), projectedOneOffCents: Math.round(oneOffToDateCents / fraction), monthFraction: Math.round(fraction * 1000) / 1000};
}

export async function costWatchStage(service, {fetcher = globalThis.fetch} = {}) {
  const s = service.store, env = service.env ?? {}, now = s.now(), d = new Date(now), day = d.toISOString().slice(0, 10);
  const last = await s.cache('cost-watch:last');
  if (last?.data?.day === day) return {outcome: 'success', state: 'not-due'};
  const monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1), monthEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  const jobs = await s.one('SELECT COUNT(*) n, COALESCE(SUM(COALESCE(finished_at,started_at)-started_at),0) ms FROM cron_runs WHERE started_at>=? AND started_at<?', monthStart, now);
  const bdl = await s.one('SELECT COUNT(*) n, COALESCE(SUM(COALESCE(finished_at,started_at)-started_at),0) ms FROM bdl_ops_runs WHERE started_at>=? AND started_at<?', monthStart, now).catch(() => ({n: 0, ms: 0}));
  const budgetCents = Number(env.MNEMBA_BUDGET_CENTS) > 0 ? Number(env.MNEMBA_BUDGET_CENTS) : 1935;
  const p = projectCost({now, monthStart, monthEnd, jobMs: Number(jobs?.ms ?? 0), collectorMs: Number(bdl?.ms ?? 0), collectorStarts: Number(bdl?.n ?? 0), budgetCents});
  const month = day.slice(0, 7), out = {outcome: 'success', state: p.level, month, ...p, scheduledRuns: Number(jobs?.n ?? 0), collectorRuns: Number(bdl?.n ?? 0)};
  if (p.level !== 'ok') {
    const key = `cost-alert:${month}:${p.level}`, to = String(env.MNEMBA_COST_ALERT_RECIPIENT ?? '').trim(), cfg = emailConfig(env);
    if (await s.cache(key)) out.alert = 'already-sent';
    else if (!cfg.ready || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { out.alert = 'not-configured'; out.outcome = 'partial'; out.errors = ['Cost alert email not configured (MNEMBA_COST_ALERT_RECIPIENT and the email transport)']; }
    else {
      const id = await digest(['cost-alert', month, p.level, to]), operationId = id.slice(0, 8) + '-' + id.slice(8, 12) + '-4' + id.slice(13, 16) + '-8' + id.slice(17, 20) + '-' + id.slice(20, 32);
      const subject = p.level === 'over' ? `Mnemba Tips: projected Heroku cost ${usd(p.projectedCents)} is over the approved ${usd(budgetCents)}` : `Mnemba Tips: projected Heroku cost ${usd(p.projectedCents)} is near the approved ${usd(budgetCents)}`;
      const lines = [subject + '.', '', `Month: ${month} (${Math.round(p.monthFraction * 100)}% elapsed)`, ...HEROKU_PLAN.fixed.map(f => `${f.item}: ${usd(f.cents)}`), `Scheduled and collector dyno time so far: ${p.oneOffHoursToDate} h (${usd(p.oneOffToDateCents)}), projected ${usd(p.projectedOneOffCents)} for the month`, `Projected total: ${usd(p.projectedCents)} (estimate from run records; Heroku's invoice is authoritative)`, '', 'Nothing has been changed or stopped. Review the Heroku dashboard and decide whether to reduce usage or approve more.'];
      const r = await sendEmail(env, fetcher, {to, subject, text: lines.join('\n'), html: `<pre style="font:14px/1.5 system-ui,sans-serif;white-space:pre-wrap">${lines.join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre>`, operationId}).catch(e => ({state: 'failed', error: String(e.message).slice(0, 160)}));
      out.alert = r.state;
      if (['provider-accepted', 'provider-sent', 'unconfirmed'].includes(r.state)) await s.putCache(key, {at: now, projectedCents: p.projectedCents}, 62 * DAY);
      else { out.outcome = 'partial'; out.errors = [`Cost alert not sent: ${r.error ?? r.state}`]; }
    }
  }
  await s.putCache('cost-watch:status', out, 40 * DAY);
  // Once a day either way: a failed alert is retried tomorrow rather than every hour.
  await s.putCache('cost-watch:last', {day}, 2 * DAY);
  return out;
}
