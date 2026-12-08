// Goal-level calibration 'goal-cal-1' -> public model 'poisson-temporal-2' (2026-12-03).
//
// Measured weakness (learning cycle, 2026-12-02; walk-forward 2026-12-03 on 848 matches): poisson-temporal-1's expected
// TOTALS are about twice as spread out as observed (fitted slope ~0.52 on log scale) and its home share of goals is too
// low (home wins stated 40% vs observed 47%). Both are fitted from verified results only:
//   total'  = exp(a + g * ln(total))                      Poisson regression of total goals on production's total
//   share'  = sigmoid(c + logit(share))                   binomial: home goals given total goals
//   lambda' = (total' * share', total' * (1 - share'))     every market priced from this one grid (coherent)
// Inputs are the frozen poisson-temporal-1 forecasts (latest pre-kickoff per canonical match) and their verified
// regulation-time scores; temporal-1 keeps being saved unchanged, so there is no feedback loop and every public
// forecast can be compared with it on the same match. Parameters are refitted every 6 hours on ALL examples whose
// result was known 3 hours earlier (one result moves them negligibly; no per-loss adjustment), stored as immutable
// versions, and each forecast records the version it used. Bounds reject degenerate fits (previous version kept).
// Guard: once >= 150 graded matches have both versions from the same capture, a paired comparison runs on every refit;
// if temporal-2 is significantly worse (learning.compare 'deteriorated'), the runtime primary returns to temporal-1.
import {scoreDistribution} from './temporal.mjs';
import {goalMarkets} from './markets.mjs';
import {learningExamples, compare, marketsOf} from './learning.mjs';
import {marketOptions, priceMarket, settleMarket} from './market-registry.mjs';
import {digest} from './digest.mjs';

export const GOAL_CAL = Object.freeze({version: 'goal-cal-1', model: 'poisson-temporal-2', base: 'poisson-temporal-1', minExamples: 300, resultLagMs: 3 * 3600000, refitEveryMs: 6 * 3600000, guardMatches: 150,
  bounds: {a: [-1.5, 1.5], g: [0.2, 1.3], c: [-0.8, 0.8]}});
export const GOAL_CAL_CACHE = 'models:goal-cal';
const sig = x => 1 / (1 + Math.exp(-x)), logit = p => Math.log(p / (1 - p));

/** Poisson regression of total goals on ln(production total): Newton, deterministic. */
export function fitTotal(ex) {
  let a = 0, g = 1;
  for (let it = 0; it < 40; it++) { let g0 = 0, g1 = 0, h00 = 0, h01 = 0, h11 = 0;
    for (const e of ex) { const x = Math.log(e.xg[0] + e.xg[1]), m = Math.exp(a + g * x), r = e.home + e.away - m; g0 += r; g1 += r * x; h00 += m; h01 += m * x; h11 += m * x * x; }
    const det = h00 * h11 - h01 * h01; if (!(det > 0)) return null; a += (h11 * g0 - h01 * g1) / det; g += (h00 * g1 - h01 * g0) / det; }
  return {a, g};
}
/** Home-share shift on the logit scale: binomial likelihood of home goals given total goals. */
export function fitShare(ex) {
  let c = 0;
  for (let it = 0; it < 30; it++) { let g0 = 0, h = 0; for (const e of ex) { const n = e.home + e.away; if (!n) continue; const p = sig(logit(e.xg[0] / (e.xg[0] + e.xg[1])) + c); g0 += e.home - n * p; h += n * p * (1 - p); } if (!(h > 0)) return null; c += g0 / h; }
  return {c};
}
export function fitGoalCalibration(ex) {
  if (ex.length < GOAL_CAL.minExamples) return null;
  const t = fitTotal(ex), s = fitShare(ex); if (!t || !s) return null;
  const p = {a: +t.a.toFixed(5), g: +t.g.toFixed(5), c: +s.c.toFixed(5)}, B = GOAL_CAL.bounds;
  return Object.entries(p).every(([k, v]) => Number.isFinite(v) && v >= B[k][0] && v <= B[k][1]) ? {...p, n: ex.length} : null;
}
export function calibratedGoals(xg, p) { const T = xg[0] + xg[1], t = Math.exp(p.a + p.g * Math.log(T)), sh = sig(p.c + logit(xg[0] / T)); return [t * sh, t * (1 - sh)]; }

/** temporal-1 analysis -> temporal-2 analysis (same evidence, same cutoff; corners/cards unchanged). */
export function calibrateAnalysis(analysis, cal) {
  if (!cal || !Array.isArray(analysis?.expectedGoals) || !analysis.probabilities) return null;
  const expected = calibratedGoals(analysis.expectedGoals, cal), cells = scoreDistribution(...expected), probabilities = [0, 0, 0];
  for (const c of cells) probabilities[c.home > c.away ? 0 : c.home === c.away ? 1 : 2] += c.probability;
  const markets = goalMarkets(cells);
  return {...analysis, modelVersion: GOAL_CAL.model, expectedGoals: expected, probabilities, markets,
    distribution: [...cells].sort((a, b) => b.probability - a.probability).slice(0, 16),
    btts: cells.filter(c => c.home && c.away).reduce((s, c) => s + c.probability, 0), over25: cells.filter(c => c.home + c.away > 2).reduce((s, c) => s + c.probability, 0),
    goalCalibration: {version: GOAL_CAL.version, paramsId: cal.paramsId, a: cal.a, g: cal.g, c: cal.c, fittedOn: cal.n, trainTo: cal.trainTo, base: {model: GOAL_CAL.base, expectedGoals: analysis.expectedGoals, probabilities: analysis.probabilities}},
    explanations: [...(analysis.explanations ?? []), `Goal levels calibrated on ${cal.n} earlier verified results (expected goals ${analysis.expectedGoals.map(x => x.toFixed(2)).join('-')} before, ${expected.map(x => x.toFixed(2)).join('-')} after).`]};
}

/** Active parameters (cached per process for 10 minutes); null when absent. */
export async function activeGoalCalibration(s, holder = s) {
  const now = s.now(); if (holder._goalCal && now - holder._goalCal.at < 600000) return holder._goalCal.data;
  const data = (await s.cache(GOAL_CAL_CACHE))?.data ?? null; holder._goalCal = {at: now, data}; return data;
}
export async function primaryModel(s) { return (await s.one("SELECT model_version FROM model_runtime WHERE id='primary'"))?.model_version ?? GOAL_CAL.base; }

/** Walk-forward record per selectable option (forecasts stating 60-85%): retrospective evidence, never qualification. */
export function retrospective(ex, warm = 300) {
  const DAY = 86400000, opts = marketOptions().filter(o => ['result', 'double-chance', 'btts'].includes(o.market) || (o.market === 'total' && o.side === 'both' && [1.5, 2.5, 3.5].includes(o.line))), fits = new Map(), out = {};
  for (const e of ex.slice(warm)) {
    const d = Math.floor(e.kickoff / DAY) * DAY; if (!fits.has(d)) fits.set(d, fitGoalCalibration(ex.filter(x => x.kickoff < d - GOAL_CAL.resultLagMs)));
    const p = fits.get(d); if (!p) continue; const cells = scoreDistribution(...calibratedGoals(e.xg, p));
    for (const o of opts) { const w = priceMarket(cells, o).win; if (w < 0.6 || w > 0.85) continue; const st = settleMarket(o, e.home, e.away); if (st === 'push') continue; const k = [o.market, o.selection ?? '', o.line ?? ''].join('|'), r = out[k] ??= {n: 0, hits: 0, stated: 0}; r.n++; r.hits += st === 'win'; r.stated += w; }
  }
  return Object.fromEntries(Object.entries(out).map(([k, r]) => [k, {n: r.n, hitRate: +(r.hits / r.n).toFixed(4), stated: +(r.stated / r.n).toFixed(4)}]));
}

/** Prospective guard: temporal-2 vs temporal-1 from the same capture, graded, distinct canonical matches. */
export async function prospectiveGuard(s, since) {
  const rows = await s.all(`SELECT p.payload pp,q.payload qp,g.payload gp,COALESCE(i.canonical_id,p.fixture_id) cid,p.as_of FROM analysis_forecasts p JOIN analysis_forecasts q ON q.fixture_id=p.fixture_id AND q.as_of=p.as_of AND q.model_version=? JOIN analysis_grades g ON g.id=p.id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id WHERE p.model_version=? AND p.as_of<p.kickoff_at AND p.as_of>=? ORDER BY p.as_of`, GOAL_CAL.model, GOAL_CAL.base, since);
  const last = new Map(); for (const r of rows) last.set(r.cid, r);
  const ex = []; for (const r of last.values()) { try { const b = JSON.parse(r.pp), c = JSON.parse(r.qp), g = JSON.parse(r.gp); if (Number.isInteger(g.homeScore) && Number.isInteger(g.awayScore) && b.expectedGoals && c.expectedGoals) ex.push({home: g.homeScore, away: g.awayScore, xg: b.expectedGoals, probs: b.probabilities, cxg: c.expectedGoals}); } catch { /* skip unreadable */ } }
  if (ex.length < GOAL_CAL.guardMatches) return {state: 'collecting', matches: ex.length, required: GOAL_CAL.guardMatches};
  const r = compare(ex, e => marketsOf(scoreDistribution(...e.cxg)));
  return {state: r.verdict, matches: r.matches, logLossDelta: r.logLossDelta, ci95: r.ci95, production: r.production, candidate: r.candidate};
}

/** Refit (every 6 h), store an immutable parameter version, run the guard. Never throws into the caller's stage. */
export async function refreshGoalCalibration(s, {force = false} = {}) {
  const now = s.now(), prev = (await s.cache(GOAL_CAL_CACHE))?.data ?? null;
  if (!force && prev && now - prev.fittedAt < GOAL_CAL.refitEveryMs) return {state: 'not-due', paramsId: prev.paramsId};
  // Guard first, independent of whether a refit succeeds.
  const runtime = await s.one("SELECT model_version,updated_at FROM model_runtime WHERE id='primary'");
  // The composite (composite.mjs) uses temporal-2 goal markets, so the temporal-2 guard keeps running while it is public.
  const guard = [GOAL_CAL.model, 'sf1-pt2-1'].includes(runtime?.model_version) ? await prospectiveGuard(s, Number(runtime.updated_at)) : {state: 'not-primary'};
  if (guard.state === 'deteriorated') {
    await s.upsert('model_runtime', {id: 'primary', model_version: GOAL_CAL.base, parameter_id: null, updated_at: now});
    await s.run('INSERT OR IGNORE INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES(?,?,?,?,?,?)', `goal-cal-guard:${now}`, GOAL_CAL.model, prev?.paramsId ?? null, now, 'rolled-back', JSON.stringify({reason: 'Prospective paired comparison: temporal-2 significantly worse than temporal-1', guard}));
  }
  const ex = await learningExamples(s, {before: now - GOAL_CAL.resultLagMs}), fit = fitGoalCalibration(ex);
  if (!fit) { if (prev) await s.putCache(GOAL_CAL_CACHE, {...prev, guard, fittedAt: now}, 14 * 86400000); return {state: ex.length < GOAL_CAL.minExamples ? 'insufficient-data' : 'rejected-fit', examples: ex.length, kept: prev?.paramsId ?? null, guard: guard.state}; }
  const trainTo = ex.at(-1).kickoff, datasetRef = await digest(['goal-cal-dataset', ex.map(e => e.forecastId)]), paramsId = `${GOAL_CAL.version}:${(await digest([fit, datasetRef])).slice(0, 16)}`;
  const data = {...fit, paramsId, trainTo, datasetRef, fittedAt: now, retrospective: retrospective(ex), guard};
  await s.run('INSERT OR IGNORE INTO model_parameter_versions(id,model_version,trained_at,payload) VALUES(?,?,?,?)', paramsId, GOAL_CAL.model, now, JSON.stringify({version: GOAL_CAL.version, params: {a: fit.a, g: fit.g, c: fit.c}, n: fit.n, trainTo, datasetRef}));
  await s.putCache(GOAL_CAL_CACHE, data, 14 * 86400000);
  return {state: 'fitted', paramsId, a: fit.a, g: fit.g, c: fit.c, n: fit.n, guard: guard.state};
}

/** Reviewed release step: make temporal-2 the public primary, recording the evidence. Rollback: ModelLab.rollback(). */
export async function promoteGoalCalibration(s, evidence) {
  const cal = (await s.cache(GOAL_CAL_CACHE))?.data; if (!cal) return {state: 'no-parameters'};
  const now = s.now();
  await s.run('INSERT OR IGNORE INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES(?,?,?,?,?,?)', `goal-cal-promote:${now}`, GOAL_CAL.model, cal.paramsId, now, 'promoted', JSON.stringify({evidence, rule: 'learning-cycle-1 compare rule on a walk-forward evaluation (daily refits on results known before each day); prospective guard thereafter'}));
  await s.upsert('model_runtime', {id: 'primary', model_version: GOAL_CAL.model, parameter_id: cal.paramsId, updated_at: now});
  return {state: 'promoted', paramsId: cal.paramsId};
}
