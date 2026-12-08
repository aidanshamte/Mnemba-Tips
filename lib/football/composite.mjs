// Public composite 'sf1-pt2-1' (approved 2026-12-08). Home/draw/away, double chance and draw no bet come from the frozen
// statistical model stat-features-1; expected goals and every goal market (totals, BTTS, team totals, correct scores,
// handicaps) stay on poisson-temporal-2. Evidence for the promotion (prospective, same captures, graded, distinct matches):
// - vs poisson-temporal-1, its pre-registered comparator: 613 matches, log loss -0.041 [-0.058, -0.022], Brier 0.617 vs 0.647;
// - vs poisson-temporal-2, the public model at the time: 544 matches (2026-12-03..07), log loss -0.031 [-0.046, -0.015],
//   Brier -0.023 [-0.033, -0.013], better in both halves, largest calibration error 0.070 vs 0.142.
// Known limits: five days of prospective data; the two parts are not one joint distribution, so the 1X2 shown can
// differ from the result implied by the correct-score grid. Rollback: compositeGuard() below, or ModelLab.rollback().
import {GOAL_CAL} from './goal-calibration.mjs';

export const COMPOSITE = Object.freeze({model: 'sf1-pt2-1', oneXTwo: 'stat-features-1', goals: GOAL_CAL.model, guardMatches: 150});
/** Public model versions, best first, that a card may show when the runtime primary has no forecast for a match. */
export const PUBLIC_FALLBACK = Object.freeze({[COMPOSITE.model]: [COMPOSITE.model, GOAL_CAL.model, GOAL_CAL.base], [GOAL_CAL.model]: [GOAL_CAL.model, GOAL_CAL.base]});
export const publicModels = primary => PUBLIC_FALLBACK[primary] ?? [...new Set([primary, GOAL_CAL.base])];
/** Versions whose goal markets are poisson-temporal-2's (same prices, so the same qualification record applies). */
export const usesCalibratedGoals = m => m === GOAL_CAL.model || m === COMPOSITE.model;
export const RESULT_FAMILY = new Set(['result', 'double-chance', 'draw-no-bet']);

const ok = p => Array.isArray(p) && p.length === 3 && p.every(x => Number.isFinite(x) && x >= 0 && x <= 1) && Math.abs(p[0] + p[1] + p[2] - 1) < 1e-6;

/** The composite forecast from the two forecasts of the same capture; null unless both are usable. */
export function composeAnalysis(calibrated, statShadow) {
  if (!calibrated || calibrated.modelVersion !== GOAL_CAL.model || !ok(statShadow?.probabilities)) return null;
  const [home, draw, away] = statShadow.probabilities;
  const markets = calibrated.markets ? {...calibrated.markets, result: {home, draw, away}, doubleChance: {homeOrDraw: home + draw, awayOrDraw: away + draw, homeOrAway: home + away},
    drawNoBet: {home: {win: home, push: draw, loss: away}, away: {win: away, push: draw, loss: home}}} : calibrated.markets;
  return {...calibrated, modelVersion: COMPOSITE.model, probabilities: [home, draw, away], markets,
    composite: {version: COMPOSITE.model, oneXTwo: {model: COMPOSITE.oneXTwo, parameterId: statShadow.parameterId ?? null, probabilities: [home, draw, away]}, goals: {model: COMPOSITE.goals, paramsId: calibrated.goalCalibration?.paramsId ?? null, probabilities: calibrated.probabilities},
      note: 'Home/draw/away, double chance and draw no bet from stat-features-1; goal markets and correct scores from poisson-temporal-2. The two are not one joint distribution.'},
    explanations: [...(calibrated.explanations ?? []), 'Home/draw/away chances from the statistical model (team ratings and recent results); goal markets from the calibrated goal model.']};
}

/** Price a result-family option from 1X2 probabilities (settlement identical to market-registry). */
export function priceResultFamily(p, o) {
  const [h, d, a] = p, by = {home: h, draw: d, away: a};
  if (o.market === 'result') { const win = by[o.selection] ?? 0; return {win, loss: 1 - win, push: 0, 'half-win': 0, 'half-loss': 0}; }
  if (o.market === 'double-chance') { const win = {'1X': h + d, X2: a + d, '12': h + a}[o.selection] ?? 0; return {win, loss: 1 - win, push: 0, 'half-win': 0, 'half-loss': 0}; }
  if (o.market === 'draw-no-bet') { const win = o.selection === 'home' ? h : a; return {win, loss: 1 - win - d, push: d, 'half-win': 0, 'half-loss': 0}; }
  throw Error('Not a result-family market');
}

/**
 * Prospective guard: composite vs poisson-temporal-2 from the same capture, graded, latest pre-kickoff capture per
 * canonical match, since the promotion. With at least 150 matches, a 1X2 log-loss difference whose 95% interval lies
 * entirely above zero (composite worse) returns the public model to poisson-temporal-2 and records the decision.
 */
export async function compositeGuard(s) {
  const runtime = await s.one("SELECT model_version,updated_at FROM model_runtime WHERE id='primary'");
  if (runtime?.model_version !== COMPOSITE.model) return {state: 'not-primary'};
  const rows = await s.all(`SELECT p.payload pp,q.payload qp,g.outcome o,COALESCE(i.canonical_id,p.fixture_id) cid FROM analysis_forecasts p JOIN analysis_forecasts q ON q.fixture_id=p.fixture_id AND q.as_of=p.as_of AND q.model_version=? JOIN analysis_grades g ON g.id=p.id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id WHERE p.model_version=? AND p.as_of<p.kickoff_at AND p.as_of>=? ORDER BY p.as_of`,
    GOAL_CAL.model, COMPOSITE.model, Number(runtime.updated_at));
  const last = new Map(); for (const r of rows) last.set(r.cid, r);
  const d = [];
  for (const r of last.values()) { try { const a = JSON.parse(r.pp).probabilities, b = JSON.parse(r.qp).probabilities, o = Number(r.o); if (ok(a) && ok(b) && [0, 1, 2].includes(o)) d.push(-Math.log(Math.max(1e-12, a[o])) + Math.log(Math.max(1e-12, b[o]))); } catch { /* unreadable row */ } }
  if (d.length < COMPOSITE.guardMatches) return {state: 'collecting', matches: d.length, required: COMPOSITE.guardMatches};
  let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, means = [];
  for (let b = 0; b < 1000; b++) { let t = 0; for (let i = 0; i < d.length; i++) t += d[Math.floor(rnd() * d.length)]; means.push(t / d.length); }
  means.sort((x, y) => x - y);
  const mean = d.reduce((x, y) => x + y, 0) / d.length, ci95 = [means[25], means[974]];
  const state = ci95[0] > 0 ? 'deteriorated' : ci95[1] < 0 ? 'improved' : 'inconclusive';
  if (state === 'deteriorated') {
    const now = s.now();
    await s.upsert('model_runtime', {id: 'primary', model_version: GOAL_CAL.model, parameter_id: null, updated_at: now});
    await s.run('INSERT OR IGNORE INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES(?,?,?,?,?,?)', `${COMPOSITE.model}:guard:${now}`, COMPOSITE.model, null, now, 'rolled-back',
      JSON.stringify({reason: 'Prospective paired comparison: composite 1X2 significantly worse than poisson-temporal-2', matches: d.length, logLossDelta: mean, ci95}));
  }
  return {state, matches: d.length, logLossDelta: mean, ci95};
}

/** Reviewed release step: make the composite the public model, recording the evidence. */
export async function promoteComposite(s, evidence) {
  const now = s.now();
  await s.run('INSERT OR IGNORE INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES(?,?,?,?,?,?)', `${COMPOSITE.model}:promote:${now}`, COMPOSITE.model, 'stat-features-1:frozen', now, 'promoted', JSON.stringify({evidence, approvedBy: 'owner (2026-12-08)', scope: 'home/draw/away, double chance, draw no bet; goal markets unchanged', guard: `compositeGuard: >= ${COMPOSITE.guardMatches} matches, 95% CI above 0 -> poisson-temporal-2`}));
  await s.upsert('model_runtime', {id: 'primary', model_version: COMPOSITE.model, parameter_id: 'stat-features-1:frozen', updated_at: now});
  return {state: 'promoted', model: COMPOSITE.model};
}
