// Prospective shadow record for count-cand-1 (corners and goals), next to the two baselines it must beat.
// Research only: never shown, never used for Top picks, never changes a production probability or market.
//
// Every 3 hours (best effort, time-boxed, outside the hourly forecasting run) each 5DollarFootballAPI fixture that kicks
// off 15 minutes to 6 hours later is captured once: base rate, special-nb-1 and the locked candidate configuration, each
// from the same history of results already final at capture time (the fixture's own counts cannot exist yet).
// Rows are insert-once; grading happens later against the same provider's final counts.
import {baseRate, candidate, metrics, specialNb} from './count-models.mjs';

export const SHADOW_VERSION = 'count-cand-1';
// The configuration pre-registered as count-cand-1 (model_release_decisions count-cand-1:preregistration,
// hash 075faecb35c158e7). 5DollarFootballAPI has no xG, so the goals signal uses goal counts, as in dataset B.
export const LOCKED = Object.freeze({corners: {halfLife: Infinity, prior: 10, signal: 'counts'}, goals: {halfLife: 6, prior: 5, signal: 'xg'}});
const MIN_LEAD = 15 * 60000, HORIZON = 6 * 3600000;

export const countShadowMigration = [
  `CREATE TABLE IF NOT EXISTS count_shadow_predictions (id TEXT PRIMARY KEY, fixture_id TEXT NOT NULL, model_version TEXT NOT NULL, captured_at INTEGER NOT NULL, kickoff_at INTEGER NOT NULL, history_through INTEGER NOT NULL, payload TEXT NOT NULL, CHECK(captured_at < kickoff_at), CHECK(history_through <= captured_at))`,
  `CREATE INDEX IF NOT EXISTS idx_count_shadow_kickoff ON count_shadow_predictions(kickoff_at)`,
];

const finalRow = r => { const p = JSON.parse(r.payload), c = p.corners; return {id: r.id, at: Number(r.starts_at), home: r.home_team_id, away: r.away_team_id, c: {goals: [Number(r.home_score), Number(r.away_score)], corners: c && Number.isInteger(c.home) && Number.isInteger(c.away) ? [c.home, c.away] : null}}; };
const FINAL = "status IN ('FT','AET','PEN','FINISHED') AND home_score IS NOT NULL AND away_score IS NOT NULL";

/** Captures due fixtures once. Returns counts; stops at `stopAt`. */
export async function captureCountShadow(s, {stopAt = Infinity, limit = 200} = {}) {
  const now = s.now(), out = {due: 0, captured: 0, withheld: 0, timedOut: false};
  const due = await s.all(`SELECT f.id, f.starts_at, f.home_team_id, f.away_team_id FROM fixtures f LEFT JOIN count_shadow_predictions c ON c.id = f.id || ':' || ?
    WHERE f.provider='fivedollar' AND f.status='NS' AND f.starts_at>? AND f.starts_at<=? AND c.id IS NULL ORDER BY f.starts_at LIMIT ?`, SHADOW_VERSION, now + MIN_LEAD, now + HORIZON, limit);
  out.due = due.length;
  for (const f of due) {
    if (s.now() >= stopAt) { out.timedOut = true; break; }
    const rows = (await s.all(`SELECT id, starts_at, home_team_id, away_team_id, home_score, away_score, payload FROM fixtures
      WHERE provider='fivedollar' AND (home_team_id IN (?,?) OR away_team_id IN (?,?)) AND starts_at<? AND ${FINAL} ORDER BY starts_at, id`, f.home_team_id, f.away_team_id, f.home_team_id, f.away_team_id, now)).map(finalRow);
    const m = {id: f.id, at: Number(f.starts_at), home: f.home_team_id, away: f.away_team_id};
    const payload = {};
    for (const fam of ['corners', 'goals']) {
      const prior = rows.filter(g => Array.isArray(g.c[fam]));
      const base = baseRate(prior, m, fam), special = specialNb(prior, m, fam), cand = candidate(prior, m, fam, LOCKED[fam]);
      if (base && special && cand) payload[fam] = {base, special, cand, history: prior.length};
    }
    if (!Object.keys(payload).length) { out.withheld++; continue; }
    const through = rows.length ? rows.at(-1).at : 0;
    await s.run('INSERT OR IGNORE INTO count_shadow_predictions(id,fixture_id,model_version,captured_at,kickoff_at,history_through,payload) VALUES(?,?,?,?,?,?,?)', `${f.id}:${SHADOW_VERSION}`, f.id, SHADOW_VERSION, now, Number(f.starts_at), Math.min(through, now), JSON.stringify(payload));
    out.captured++;
  }
  return out;
}

/** Grades settled shadow rows: Brier per model on identical fixtures, per family. Reads only. */
export async function gradeCountShadow(s) {
  const rows = await s.all(`SELECT c.payload, f.home_score, f.away_score, f.payload fp, f.status FROM count_shadow_predictions c JOIN fixtures f ON f.id=c.fixture_id WHERE c.model_version=? AND f.status IN ('FT','AET','PEN','FINISHED') AND f.home_score IS NOT NULL AND f.away_score IS NOT NULL`, SHADOW_VERSION);
  const out = {captured: Number((await s.one('SELECT COUNT(*) n FROM count_shadow_predictions WHERE model_version=?', SHADOW_VERSION)).n), settled: rows.length, families: {}};
  for (const fam of ['corners', 'goals']) {
    const graded = [];
    for (const r of rows) {
      const p = JSON.parse(r.payload)[fam]; if (!p) continue;
      const fc = JSON.parse(r.fp).corners, counts = fam === 'goals' ? [Number(r.home_score), Number(r.away_score)] : fc && Number.isInteger(fc.home) && Number.isInteger(fc.away) ? [fc.home, fc.away] : null;
      if (!counts) continue;
      const ys = Object.fromEntries(Object.keys(p.cand).map(k => { const [kind, line] = k.split('>'); const n = kind === 'total' ? counts[0] + counts[1] : kind === 'home' ? counts[0] : counts[1]; return [k, n > Number(line) ? 1 : 0]; }));
      graded.push({ys, preds: {base: p.base, special: p.special, cand: p.cand}});
    }
    out.families[fam] = Object.fromEntries(['base', 'special', 'cand'].map(n => { const m = metrics(graded, n); return [n, {n: m.n, brier: m.brier, calMaxError: m.calibration.maxError}]; }));
  }
  return out;
}

export async function countShadowStage(service) {
  const s = service.store, stopAt = Math.min(s.now() + 25000, (service.runDeadline ?? Infinity) - 60000);
  if (s.now() >= stopAt) return {outcome: 'success', state: 'deferred', reason: 'no time left before the run deadline'};
  return {outcome: 'success', ...await captureCountShadow(s, {stopAt})};
}
