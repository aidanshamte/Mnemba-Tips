// "New data collected → validated data → model changes tested → measured results → production decision", per sport,
// for the daily report. Read-only, from stored records only: provider request ledgers, validation states,
// model_release_decisions and the runtime model. It never claims an improvement that no recorded decision states.
import {MODEL as BASKETBALL_MODEL} from '../basketball/model.mjs';
import {bdlOpsView, opsLines} from '../basketball/bdl-worker.mjs';

const BASKETBALL_MODELS = /^(bball-|profile-basketball)/;
// How each kind of recorded evidence was produced. Historical backtests are reconstructions; prospective records were
// saved before kickoff. Anything not listed is shown as unclassified rather than guessed.
export function evidenceKind(id) {
  if (/^(count-cand-1:evaluation|learning:)/.test(id)) return 'historical backtest';
  if (/:preregistration$/.test(id)) return 'pre-registration (before scoring)';
  if (/^(goal-cal-|stat-features-1|profile-)/.test(id)) return 'prospective (recorded before kickoff)';
  if (/:decision$/.test(id)) return 'decision';
  return 'unclassified';
}

const safe = async (f, fallback = null) => { try { return await f(); } catch { return fallback; } };

// Same-match comparisons: production and each candidate on identical games, the latest forecast each model recorded
// before kickoff, one row per game. 95% intervals from a seeded paired bootstrap; none below 30 games (no verdict).
const BB_CANDIDATES = ['bball-drift-1', 'bball-hca-1', 'profile-basketball-1'], MIN_CI = 30;
const avg = a => a.length ? +(a.reduce((t, x) => t + x, 0) / a.length).toFixed(4) : null;
export function pairedInterval(d, B = 1000) {
  if (d.length < MIN_CI) return null; let seed = 17; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, m = [];
  for (let b = 0; b < B; b++) { let t = 0; for (let i = 0; i < d.length; i++) t += d[Math.floor(rnd() * d.length)]; m.push(t / d.length); }
  m.sort((a, b) => a - b); return [+m[Math.floor(B * 0.025)].toFixed(4), +m[Math.ceil(B * 0.975) - 1].toFixed(4)];
}
const latestOf = a => `NOT EXISTS (SELECT 1 FROM basketball_predictions q WHERE q.game_id=${a}.game_id AND q.model_version=${a}.model_version AND q.created_at>${a}.created_at AND q.created_at<q.starts_at)`;
export async function sameMatchComparisons(s) {
  const finite = g => Number.isFinite(g?.logLoss) && Number.isFinite(g?.brier);
  const prod = (await safe(() => s.all(`SELECT x.payload g FROM basketball_predictions p JOIN basketball_grades x ON x.prediction_id=p.id WHERE p.model_version=? AND p.created_at<p.starts_at AND ${latestOf('p')}`, BASKETBALL_MODEL), [])).map(r => JSON.parse(r.g)).filter(finite);
  const basketball = {production: {model: BASKETBALL_MODEL, games: prod.length, brier: avg(prod.map(g => g.brier)), brierCi95: pairedInterval(prod.map(g => g.brier)), constantHalfBrier: 0.25, logLoss: avg(prod.map(g => g.logLoss))}, candidates: {}};
  for (const cand of BB_CANDIDATES) {
    const rows = await safe(() => s.all(`SELECT xa.payload ga, xb.payload gb FROM basketball_predictions a JOIN basketball_grades xa ON xa.prediction_id=a.id JOIN basketball_predictions b ON b.game_id=a.game_id AND b.model_version=? JOIN basketball_grades xb ON xb.prediction_id=b.id
      WHERE a.model_version=? AND a.created_at<a.starts_at AND b.created_at<b.starts_at AND ${latestOf('a')} AND ${latestOf('b')}`, cand, BASKETBALL_MODEL), []);
    const g = rows.map(r => [JSON.parse(r.ga), JSON.parse(r.gb)]).filter(([x, y]) => finite(x) && finite(y)), m = g.filter(([x, y]) => Number.isFinite(x.marginError) && Number.isFinite(y.marginError));
    const d = g.map(([x, y]) => y.logLoss - x.logLoss);
    basketball.candidates[cand] = {games: g.length, logLossDelta: avg(d), logLossCi95: pairedInterval(d), brierDelta: avg(g.map(([x, y]) => y.brier - x.brier)), marginAbsErrDelta: avg(m.map(([x, y]) => Math.abs(y.marginError) - Math.abs(x.marginError)))};
  }
  // Football: the public 1X2 (sf1-pt2-1 takes home/draw/away from stat-features-1) against poisson-temporal-2, forecasts
  // recorded at the same time after activation; one row per canonical match (latest pre-kickoff pair).
  const runtime = await safe(() => s.one("SELECT model_version, updated_at FROM model_runtime WHERE id='primary'"));
  let football = null;
  if (runtime?.model_version === 'sf1-pt2-1') {
    const since = Number(runtime.updated_at), last = new Map();
    for (const r of await safe(() => s.all(`SELECT p.payload pp, q.payload qp, g.outcome o, COALESCE(i.canonical_id,p.fixture_id) cid FROM analysis_forecasts p JOIN analysis_forecasts q ON q.fixture_id=p.fixture_id AND q.as_of=p.as_of AND q.model_version='poisson-temporal-2'
      JOIN analysis_grades g ON g.id=p.id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id WHERE p.model_version='stat-features-1' AND p.as_of<p.kickoff_at AND p.as_of>=? ORDER BY p.as_of`, since), [])) last.set(r.cid, r);
    const ok = p => Array.isArray(p) && p.length === 3 && Math.abs(p[0] + p[1] + p[2] - 1) < 1e-6, d = [], b = [];
    for (const r of last.values()) { let a, c; try { a = JSON.parse(r.pp).probabilities; c = JSON.parse(r.qp).probabilities; } catch { continue; } const o = Number(r.o); if (!ok(a) || !ok(c) || ![0, 1, 2].includes(o)) continue;
      d.push(Math.log(Math.max(1e-12, c[o])) - Math.log(Math.max(1e-12, a[o]))); b.push([0, 1, 2].reduce((n, k) => n + (a[k] - (k === o ? 1 : 0)) ** 2 - (c[k] - (k === o ? 1 : 0)) ** 2, 0)); }
    football = {production: 'sf1-pt2-1 (1X2)', baseline: 'poisson-temporal-2', since: new Date(since).toISOString(), matches: d.length, logLossDelta: avg(d), logLossCi95: pairedInterval(d), brierDelta: avg(b), guardMatches: 150};
  }
  return {football, basketball, note: `Candidate minus production on the same games; negative favours the candidate. No interval below ${MIN_CI} games.`};
}

export async function improvementPipeline(s, {start, end}) {
  const decisions = await safe(() => s.all('SELECT id, model_version, state, created_at FROM model_release_decisions WHERE created_at>=? AND created_at<? ORDER BY created_at', start, end), []);
  const runtime = await safe(() => s.one('SELECT model_version, parameter_id FROM model_runtime ORDER BY updated_at DESC LIMIT 1'));
  const bdl = await safe(() => s.all('SELECT path, COUNT(*) n, SUM(CASE WHEN status>=200 AND status<300 THEN 1 ELSE 0 END) ok FROM bdl_requests WHERE reserved_at>=? AND reserved_at<? GROUP BY path', start, end), []);
  const bdlTotal = await safe(() => s.one('SELECT COUNT(*) n FROM bdl_requests'));
  const bdlState = await safe(() => s.one("SELECT state, reason, cutoff_at, compute_used_s, compute_cap_s FROM bdl_collect_state WHERE id='trial'"));
  const tsa = await safe(() => s.one("SELECT SUM(CASE WHEN state='ok' THEN 1 ELSE 0 END) ok, SUM(CASE WHEN state='quarantined' THEN 1 ELSE 0 END) quarantined, COUNT(*) n FROM tsa_match_stats"));
  const norm = await safe(async () => { const r = await s.one('SELECT payload FROM bdl_normalize_runs ORDER BY at DESC LIMIT 1'); return r ? JSON.parse(r.payload) : null; });
  // Validated BALLDONTLIE records per competition (bdl-normalize.mjs): verified finals + team-statistics rows passing every check.
  const bdlValidated = sport => { if (!norm) return null; const by = {};
    for (const [lg, o] of Object.entries(norm.byLeague ?? {})) { if ((lg === 'nba') !== (sport === 'basketball')) continue; const q = Object.entries(o).filter(([k]) => /:(quarantined|incomplete)$/.test(k)).reduce((n, [, v]) => n + v, 0);
      by[lg] = {validated: o.validatedRecords ?? 0, quarantinedOrIncomplete: q, requests: o.requests ?? 0, perRequest: o.validatedPerRequest ?? null}; }
    return {version: norm.version, at: new Date(Number(norm.at)).toISOString(), byCompetition: by}; };
  const lane = p => /^\/(v1|v2|nba|wnba|euroleague|ncaab|ncaaw)\//.test(p) ? 'basketball' : 'football';
  const league = p => p.split('/')[1];
  const collected = sport => {
    const rows = bdl.filter(r => lane(r.path) === sport), by = {};
    for (const r of rows) { const k = sport === 'basketball' && /^(v1|v2|nba)$/.test(league(r.path)) ? 'nba' : league(r.path); by[k] = (by[k] ?? 0) + Number(r.n); }
    return {requests: rows.reduce((a, r) => a + Number(r.n), 0), ok: rows.reduce((a, r) => a + Number(r.ok), 0), byCompetition: by};
  };
  const tested = sport => decisions.filter(d => (sport === 'basketball') === BASKETBALL_MODELS.test(d.model_version)).map(d => ({id: d.id, model: d.model_version, state: d.state, kind: evidenceKind(d.id)}));
  const promoted = sport => tested(sport).filter(d => d.state === 'promoted');
  // Worker status must never vanish silently: the 2026-12-08 report (generated 05:00 UTC) stored null here although the
  // view worked when re-run, and safe() had discarded the reason. The error is now kept and printed in the report.
  const ops = await bdlOpsView(s, end).catch(e => ({error: String(e?.message ?? e).replace(/postgres(ql)?:\/\/\S+/g, '[database]').slice(0, 200)}));
  const trial = bdlState ? {state: bdlState.state, reason: bdlState.reason ?? null, cutoff: new Date(Number(bdlState.cutoff_at)).toISOString(), requestsToDate: Number(bdlTotal?.n ?? 0), computeUsedSeconds: bdlState.compute_used_s == null ? null : Number(bdlState.compute_used_s), computeCapSeconds: bdlState.compute_cap_s == null ? null : Number(bdlState.compute_cap_s)} : null;
  const out = {};
  for (const sport of ['football', 'basketball']) {
    const t = tested(sport), p = promoted(sport);
    out[sport] = {
      collected: collected(sport),
      validated: {...(sport === 'football' && tsa?.n ? {statsRecords: Number(tsa.n), ok: Number(tsa.ok), quarantined: Number(tsa.quarantined)} : {}), bdl: bdlValidated(sport),
        note: `${sport === 'football' && tsa?.n ? 'TheStatsAPI team statistics. ' : ''}${norm ? 'BALLDONTLIE: validated records by competition (verified finals and checked team statistics).' : 'BALLDONTLIE responses are stored raw and not yet normalised or validated.'}`},
      tested: t,
      decision: p.length ? `Promoted: ${p.map(x => x.model).join(', ')}` : `No promotion. Production: ${sport === 'football' ? runtime?.model_version ?? 'unchanged' : BASKETBALL_MODEL}.`,
    };
  }
  const sameMatch = await safe(() => sameMatchComparisons(s));
  return {range: {start, end}, trial, trialOps: ops, sameMatch, ...out, note: 'More data or a successful job is not an accuracy improvement; only a recorded evaluation on the same matches can show one.'};
}

/** Compact lines for the email and plain-text report. */
export function pipelineLines(pl) {
  if (!pl) return [];
  const lines = [];
  for (const sport of ['football', 'basketball']) {
    const x = pl[sport]; if (!x) continue;
    const by = Object.entries(x.collected.byCompetition).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
    const tested = x.tested.length ? x.tested.map(t => `${t.model} ${t.state} (${t.kind})`).join('; ') : 'none recorded';
    lines.push(`${sport === 'football' ? 'Football' : 'Basketball'}: collected ${x.collected.requests} provider responses${by ? ` (${by})` : ''} → validated: ${x.validated.statsRecords ? `${x.validated.ok} of ${x.validated.statsRecords} statistics records pass checks, ${x.validated.quarantined} quarantined; ` : ''}${x.validated.note}${x.validated.bdl ? ` ${Object.entries(x.validated.bdl.byCompetition).sort((a, b) => b[1].validated - a[1].validated).map(([k, v]) => `${k} ${v.validated} valid/${v.quarantinedOrIncomplete} held back (${v.perRequest ?? '—'} per request)`).join(', ')}.` : ''} → tested: ${tested} → decision: ${x.decision}`);
  }
  if (pl.trial) lines.push(`BALLDONTLIE trial collection: ${pl.trial.state}${pl.trial.reason ? ` (${pl.trial.reason})` : ''}, ${pl.trial.requestsToDate} requests to date, stops by ${pl.trial.cutoff.slice(0, 16).replace('T', ' ')} UTC${pl.trial.computeUsedSeconds != null ? `; collection compute ${Math.round(pl.trial.computeUsedSeconds / 60)} of ${Math.round(pl.trial.computeCapSeconds / 60)} approved minutes` : ''}.`);
  lines.push(...opsLines(pl.trialOps));
  lines.push(...sameMatchLines(pl.sameMatch));
  return lines;
}

const iv = c => c ? ` [${c[0]}, ${c[1]}]` : ' (no interval below 30 games)';
/** Same-match comparison lines (candidate minus production on identical games). */
export function sameMatchLines(sm) {
  if (!sm) return [];
  const lines = [], f = sm.football, b = sm.basketball;
  if (f) lines.push(`Same-match comparison, football 1X2: ${f.production} against ${f.baseline} on ${f.matches} graded matches forecast since ${f.since.slice(0, 16).replace('T', ' ')} UTC: log loss difference ${f.logLossDelta ?? 'n/a'}${iv(f.logLossCi95)} (negative favours ${f.production.split(' ')[0]}); rollback guard reviews at ${f.guardMatches} matches.`);
  if (b?.production) lines.push(`Same-match comparison, basketball winner: ${b.production.model} on ${b.production.games} graded games: Brier ${b.production.brier ?? 'n/a'}${iv(b.production.brierCi95)} (a constant 50% scores 0.25).`);
  for (const [k, v] of Object.entries(b?.candidates ?? {})) lines.push(`Shadow ${k} against ${b.production.model}: ${v.games} paired games; log loss difference ${v.logLossDelta ?? 'n/a'}${v.games ? iv(v.logLossCi95) : ''}${v.marginAbsErrDelta != null ? `; margin absolute error difference ${v.marginAbsErrDelta}` : ''}. Promotion needs 150 paired games.`);
  if (lines.length) lines.push(sm.note);
  return lines;
}
