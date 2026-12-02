// Learning cycle 'learning-cycle-1': verified outcomes -> weakness tests -> a separately versioned candidate ->
// chronological held-out evaluation -> prospective shadow evaluation -> pre-registered promotion decision.
//
// What already "learned" before this (2026-12-02 audit): dc-candidate-1 refits its per-competition low-score
// dependence daily (one locked evaluation); 'temperature-1' calibration is fitted daily but never applied; the frozen
// stat-features-1 collects prospective pairs. Grading and history refreshes are NOT learning: production behaviour
// (poisson-temporal-1) never changed in response to results.
//
// Examples: one per canonical match - the LATEST pre-kickoff production forecast (poisson-temporal-1), graded from a
// verified regulation-time score (analysis_grades), football pre-match only. Nothing is copied: the dataset is a
// reference (forecast ids, digest, cutoff). Old forecasts are never rewritten; a candidate is applied only to forecasts
// made after it was created.
//
// Candidate family 'poisson-recal-1': production's stored expected goals rescaled (home x a, away x b) plus a global
// Dixon-Coles low-score dependence rho, fitted by maximum likelihood on the chronologically earlier 70% of examples.
// Every market is priced from the adjusted score grid, so all goal and result markets stay coherent. Each cycle's
// fit is an immutable version 'poisson-recal-1.cYYYYMMDD' with its own evaluation cohort.
import {scoreDistribution} from './temporal.mjs';
import {dixonColes} from './dixon-coles.mjs';
import {digest} from './digest.mjs';

const DAY = 86400000;
export const LEARNING = Object.freeze({version: 'learning-cycle-1', family: 'poisson-recal-1', baseline: 'poisson-temporal-1', everyDays: 7, minNewExamples: 150, minExamples: 400, trainShare: 0.7, prospectiveMatches: 300,
  rule: 'Held-out (later 30%, chronological): paired combined log loss (1X2 + over/under 2.5 + BTTS) 95% CI entirely < 0 AND 1X2 Brier not worse by > 0.002 AND top-outcome 10-bin calibration error not worse by > 0.02 (its sampling noise at ~450 matches is about +/-0.02; fixed 2026-12-02 before any production use) => "improved" (shadow). Promotion additionally needs >= 300 distinct prospective matches forecast after the candidate was created with the same three conditions; then it is QUALIFIED for a reviewed release (never switched automatically).'});

const lf = n => { let r = 0; for (let i = 2; i <= n; i++) r += Math.log(i); return r; };
const logPois = (k, m) => k * Math.log(m) - m - lf(k);
const tau = (h, a, l, m, r) => h === 0 && a === 0 ? 1 - l * m * r : h === 0 && a === 1 ? 1 + l * r : h === 1 && a === 0 ? 1 + m * r : h === 1 && a === 1 ? 1 - r : 1;

/** One example per canonical match: latest pre-kickoff production forecast with a verified regulation score. */
export async function learningExamples(s, {before = s.now(), since = 0} = {}) {
  const rows = await s.all(`SELECT p.id,p.fixture_id,p.as_of,p.kickoff_at,p.payload,g.payload grade,f.competition_id,COALESCE(i.canonical_id,p.fixture_id) cid
    FROM analysis_forecasts p JOIN analysis_grades g ON g.id=p.id JOIN fixtures f ON f.id=p.fixture_id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id
    WHERE p.model_version=? AND p.as_of<p.kickoff_at AND p.kickoff_at>=? AND p.kickoff_at<? ORDER BY p.as_of`, LEARNING.baseline, since, before);
  const last = new Map(); for (const r of rows) last.set(r.cid, r);
  const out = [];
  for (const r of last.values()) {
    let p, g; try { p = JSON.parse(r.payload); g = JSON.parse(r.grade); } catch { continue; }
    if (!Array.isArray(p.expectedGoals) || !p.expectedGoals.every(x => Number.isFinite(x) && x > 0) || !Array.isArray(p.probabilities)) continue;
    if (!Number.isInteger(g.homeScore) || !Number.isInteger(g.awayScore)) continue;
    const games = Math.min(p.factors?.home?.games ?? 99, p.factors?.away?.games ?? 99);
    out.push({forecastId: r.id, canonicalId: r.cid, competitionId: r.competition_id, kickoff: Number(r.kickoff_at), asOf: Number(r.as_of), xg: p.expectedGoals.map(Number), probs: p.probabilities.map(Number), home: g.homeScore, away: g.awayScore, sparse: games < 8});
  }
  return out.sort((a, b) => a.kickoff - b.kickoff || a.forecastId.localeCompare(b.forecastId));
}
const outcome = e => e.home > e.away ? 0 : e.home === e.away ? 1 : 2;

/** Hypothesis tests on the examples (estimate, 95% CI, supported only when the CI excludes "no bias"). */
export function detectWeaknesses(ex) {
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length, ci = a => { const m = mean(a), sd = Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / Math.max(1, a.length - 1)); return [m - 1.96 * sd / Math.sqrt(a.length), m + 1.96 * sd / Math.sqrt(a.length)]; };
  const test = (hypothesis, diffs, unit) => { if (diffs.length < 100) return {hypothesis, n: diffs.length, supported: false, reason: 'fewer than 100 matches'}; const [lo, hi] = ci(diffs); return {hypothesis, n: diffs.length, estimate: +mean(diffs).toFixed(3), ci95: [+lo.toFixed(3), +hi.toFixed(3)], unit, supported: lo > 0 || hi < 0}; };
  const top = ex.map(e => ({p: Math.max(...e.probs), hit: e.probs.indexOf(Math.max(...e.probs)) === outcome(e) ? 1 : 0}));
  const ll = e => -Math.log(Math.max(1e-12, e.probs[outcome(e)]));
  const sparse = ex.filter(e => e.sparse), dense = ex.filter(e => !e.sparse);
  return [
    test('Expected total goals differ from observed (positive = overestimates goals)', ex.map(e => e.xg[0] + e.xg[1] - (e.home + e.away)), 'goals per match'),
    test('Home-minus-away expected goals differ from observed (positive = overrates home side)', ex.map(e => (e.xg[0] - e.xg[1]) - (e.home - e.away)), 'goal difference'),
    test('Draw probability differs from draw frequency (positive = overestimates draws)', ex.map(e => e.probs[1] - (outcome(e) === 1 ? 1 : 0)), 'probability'),
    test('Confident picks (top >= 60%) overconfident (positive = stated above observed)', top.filter(t => t.p >= 0.6).map(t => t.p - t.hit), 'probability'),
    test('Top-outcome probability overall overconfident (positive = stated above observed)', top.map(t => t.p - t.hit), 'probability'),
    sparse.length >= 100 && dense.length >= 100 ? {...test('Sparse-history matches (< 8 games) score worse than others (positive = worse log loss)', sparse.map(ll).map(x => x - mean(dense.map(ll))), 'log loss'), sparse: sparse.length, dense: dense.length} : {hypothesis: 'Sparse-history matches score worse', n: sparse.length, supported: false, reason: 'fewer than 100 sparse-history matches with graded forecasts (production abstains below 3 results per team)'},
    {hypothesis: 'Overreaction to short streaks', supported: false, reason: 'not testable from stored forecasts: per-match recent-form inputs are not retained (by design, no multi-megabyte histories); needs a stat-features ablation'},
  ];
}

/** Probabilities from adjusted expected goals; all markets come from this one grid (coherent). */
export function candidateGrid(xg, params) {
  const l = xg[0] * params.a, m = xg[1] * params.b, lo = Math.max(-1 / l, -1 / m) + 1e-6, hi = Math.min(1 / (l * m), 1) - 1e-6;
  return dixonColes(scoreDistribution(l, m), l, m, Math.min(hi, Math.max(lo, params.rho)));
}
export function candidateProbabilities(xg, params) { const p = [0, 0, 0]; for (const c of candidateGrid(xg, params)) p[c.home > c.away ? 0 : c.home === c.away ? 1 : 2] += c.probability; return p; }

/** Maximum-likelihood fit of (a, b, rho) on actual scores; coarse-to-fine grid (deterministic). */
export function fitRecalibration(train, {fix = {}} = {}) {
  const nll = (a, b, r) => { let s = 0; for (const e of train) { const l = e.xg[0] * a, m = e.xg[1] * b, t = tau(e.home, e.away, l, m, r); if (t <= 0) return Infinity; s -= logPois(e.home, l) + logPois(e.away, m) + Math.log(t); } return s; };
  let best = {a: fix.a ?? 1, b: fix.b ?? 1, rho: fix.rho ?? 0}, bestV = nll(best.a, best.b, best.rho);
  for (const step of [0.05, 0.01]) {
    const span = step === 0.05 ? 6 : 5, around = (v, free) => free ? Array.from({length: 2 * span + 1}, (_, i) => +(v + (i - span) * step).toFixed(4)) : [v];
    const A = around(best.a, fix.a == null), B = fix.sameScale ? [null] : around(best.b, fix.b == null), R = around(best.rho, fix.rho == null).filter(r => Math.abs(r) <= 0.3);
    for (const a of A) for (const b0 of B) for (const r of R) { const b = fix.sameScale ? a : b0; if (a <= 0.3 || b <= 0.3) continue; const v = nll(a, b, r); if (v < bestV) { bestV = v; best = {a, b, rho: r}; } }
  }
  return {...best, negLogLik: +bestV.toFixed(3), n: train.length};
}

/** Market probabilities from one score grid: 1X2, over 2.5 goals, both teams score (coherent by construction). */
export function marketsOf(cells, p1x2 = null) { const p = [0, 0, 0]; let o = 0, bt = 0; for (const c of cells) { p[c.home > c.away ? 0 : c.home === c.away ? 1 : 2] += c.probability; if (c.home + c.away > 2.5) o += c.probability; if (c.home > 0 && c.away > 0) bt += c.probability; } return {p1x2: p1x2 ?? p, over25: o, btts: bt}; }
export const productionMarkets = e => marketsOf(scoreDistribution(...e.xg), e.probs);
export const candidateMarkets = params => e => marketsOf(candidateGrid(e.xg, params));

/** Paired comparison on the same matches. Primary (pre-registered): combined log loss of 1X2 + over/under 2.5 + BTTS
 * (a goal-rate bias barely moves 1X2, so a 1X2-only score cannot see it); bootstrap CI by match. Also 1X2 log loss,
 * Brier, top-outcome calibration error, hit rate. `baseFn` defaults to stored production. */
export function compare(test, candFn, {seed = 17, baseFn = productionMarkets} = {}) {
  const ll = (p, y) => -Math.log(Math.max(1e-12, y ? p : 1 - p)), ll3 = (p, o) => -Math.log(Math.max(1e-12, p[o])), br = (p, o) => p.reduce((n, x, i) => n + (x - (i === o ? 1 : 0)) ** 2, 0);
  const score = (m, e) => { const o = outcome(e), t = e.home + e.away > 2.5, b = e.home > 0 && e.away > 0; return {o, combined: ll3(m.p1x2, o) + ll(m.over25, t) + ll(m.btts, b), ll1x2: ll3(m.p1x2, o), brier: br(m.p1x2, o), over: ll(m.over25, t), btts: ll(m.btts, b), p: m.p1x2}; };
  const base = test.map(e => score(baseFn(e), e)), cand = test.map(e => score(candFn(e), e));
  const ece = list => { const bins = {}; for (const {p, o} of list) { const t = Math.max(...p), k = Math.min(9, Math.floor(t * 10)), x = bins[k] ??= {n: 0, c: 0, h: 0}; x.n++; x.c += t; x.h += p.indexOf(t) === o; } return Object.values(bins).reduce((n, x) => n + Math.abs(x.h - x.c), 0) / list.length; };
  const avg = (list, k) => +(list.reduce((n, r) => n + r[k], 0) / list.length).toFixed(4);
  const m = list => ({combinedLogLoss: avg(list, 'combined'), logLoss1x2: avg(list, 'll1x2'), brier1x2: avg(list, 'brier'), logLossOver25: avg(list, 'over'), logLossBtts: avg(list, 'btts'), calibrationError: +ece(list).toFixed(4), hitRate: +(list.filter(r => r.p.indexOf(Math.max(...r.p)) === r.o).length / list.length).toFixed(4)});
  const d = test.map((_, i) => cand[i].combined - base[i].combined);
  let st = seed; const rnd = () => (st = (st * 16807) % 2147483647) / 2147483647, boots = [];
  for (let k = 0; k < 1000; k++) { let x = 0; for (let i = 0; i < d.length; i++) x += d[Math.floor(rnd() * d.length)]; boots.push(x / d.length); } boots.sort((x, y) => x - y);
  const production = m(base), candidate = m(cand), delta = +(d.reduce((x, y) => x + y, 0) / d.length).toFixed(4), ci95 = [+boots[25].toFixed(4), +boots[974].toFixed(4)];
  const verdict = ci95[1] < 0 && candidate.brier1x2 <= production.brier1x2 + 0.002 && candidate.calibrationError <= production.calibrationError + 0.02 ? 'improved' : ci95[0] > 0 ? 'deteriorated' : 'inconclusive';
  return {matches: test.length, production, candidate, logLossDelta: delta, ci95, verdict};
}

/** One bounded cycle: fit on the earlier 70%, evaluate on the later 30%, ablations, immutable records. */
export async function runLearningCycle(s, {force = false} = {}) {
  const now = s.now(), last = await s.one("SELECT payload,created_at FROM model_release_decisions WHERE id LIKE 'learning:%' ORDER BY created_at DESC LIMIT 1");
  const prev = last ? JSON.parse(last.payload) : null;
  const ex = await learningExamples(s, {before: now});
  const fresh = prev ? ex.filter(e => e.kickoff >= prev.datasetCutoff).length : ex.length;
  if (!force && prev && now - Number(last.created_at) < LEARNING.everyDays * DAY && fresh < LEARNING.minNewExamples) return {state: 'not-due', newExamples: fresh, lastCycle: prev.candidate};
  if (ex.length < LEARNING.minExamples) return {state: 'insufficient-data', examples: ex.length, required: LEARNING.minExamples};
  const cut = Math.floor(ex.length * LEARNING.trainShare), train = ex.slice(0, cut), test = ex.slice(cut);
  const params = fitRecalibration(train), base = {a: 1, b: 1, rho: 0};
  const ablations = {
    goalScaleOnly: fitRecalibration(train, {fix: {rho: 0, sameScale: true}}),
    homeAwayScale: fitRecalibration(train, {fix: {rho: 0}}),
    lowScoreDependenceOnly: fitRecalibration(train, {fix: {a: 1, b: 1}}),
  };
  const evalOf = p => compare(test, candidateMarkets(p));
  const rates = [0, 1, 2].map(o => train.filter(e => outcome(e) === o).length / train.length), overRate = train.filter(e => e.home + e.away > 2.5).length / train.length, bttsRate = train.filter(e => e.home > 0 && e.away > 0).length / train.length;
  const day = new Date(now).toISOString().slice(0, 10).replaceAll('-', ''), candidate = `${LEARNING.family}.c${day}`;
  const datasetRef = await digest(['learning-dataset', ex.map(e => e.forecastId)]);
  const record = {cycle: LEARNING.version, candidate, createdAt: now, datasetRef, datasetCutoff: ex.at(-1).kickoff + 1, examples: ex.length, newExamples: fresh,
    split: {trainFrom: train[0].kickoff, trainTo: train.at(-1).kickoff, testFrom: test[0].kickoff, testTo: test.at(-1).kickoff, train: train.length, test: test.length},
    weaknesses: detectWeaknesses(ex), params: {a: params.a, b: params.b, rho: params.rho}, heldOut: evalOf(params),
    ablations: Object.fromEntries(Object.entries(ablations).map(([k, p]) => [k, {params: {a: p.a, b: p.b, rho: p.rho}, ...(({logLossDelta, ci95, verdict}) => ({logLossDelta, ci95, verdict}))(evalOf(p))}])),
    baselines: {constantBaseRates: compare(test, () => ({p1x2: rates, over25: overRate, btts: bttsRate})).candidate, identityCheck: compare(test, candidateMarkets(base)).logLossDelta},
    rule: LEARNING.rule};
  record.paramHash = await digest([candidate, record.params, datasetRef]);
  await s.run('INSERT OR IGNORE INTO model_parameter_versions(id,model_version,trained_at,payload) VALUES(?,?,?,?)', `${candidate}:params`, candidate, now, JSON.stringify({params: record.params, paramHash: record.paramHash, datasetRef, trainTo: record.split.trainTo, rule: LEARNING.rule}));
  await s.run('INSERT OR IGNORE INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES(?,?,?,?,?,?)', `learning:${candidate}`, candidate, `${candidate}:params`, now, `held-out-${record.heldOut.verdict}`, JSON.stringify(record));
  return {state: 'trained', ...record};
}

/** Prospective shadow evaluation of the latest candidate on forecasts made after its creation; pre-registered gate. */
export async function prospectiveLearning(s) {
  const row = await s.one("SELECT payload FROM model_release_decisions WHERE id LIKE 'learning:%' ORDER BY created_at DESC LIMIT 1"); if (!row) return {state: 'no-candidate'};
  const rec = JSON.parse(row.payload), ex = (await learningExamples(s)).filter(e => e.asOf >= rec.createdAt);
  const out = {candidate: rec.candidate, createdAt: rec.createdAt, heldOutVerdict: rec.heldOut.verdict, prospectiveMatches: ex.length, required: LEARNING.prospectiveMatches};
  if (ex.length < 30) return {...out, state: 'collecting'};
  const c = compare(ex, candidateMarkets(rec.params));
  const qualified = rec.heldOut.verdict === 'improved' && ex.length >= LEARNING.prospectiveMatches && c.verdict === 'improved';
  return {...out, state: qualified ? 'qualified-for-reviewed-release' : ex.length < LEARNING.prospectiveMatches ? 'collecting' : 'not-qualified', prospective: c};
}

/** Scheduled stage: bounded (one fit on <= a few thousand examples), never touches production forecasts. */
export async function learningStage(service) {
  const s = service.store, r = await runLearningCycle(s), p = await prospectiveLearning(s).catch(e => ({state: 'error', error: String(e.message).slice(0, 120)}));
  await s.putCache('learning:last', {at: s.now(), cycle: r.state === 'trained' ? {candidate: r.candidate, verdict: r.heldOut.verdict, weaknesses: r.weaknesses.filter(w => w.supported).length} : r, prospective: p}, 30 * DAY);
  return {outcome: 'success', cycle: r.state === 'trained' ? {candidate: r.candidate, heldOut: r.heldOut.verdict, logLossDelta: r.heldOut.logLossDelta, ci95: r.heldOut.ci95, params: r.params} : r, prospective: p};
}
