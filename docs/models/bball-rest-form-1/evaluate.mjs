// bball-rest-form-1 evaluation (see PROTOCOL.md). Research only; reads an export of production basketball_games.
//   node evaluate.mjs games.ndjson dev   -> dev-results.json + dev-choice.json (never touches season 2026)
//   node evaluate.mjs games.ndjson hold  -> hold-results.json (scores only the candidate named in dev-choice.json)
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {replay, features, fitCalibration, predict} from '../../../lib/basketball/model.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const [file, mode] = process.argv.slice(2);
if (!file || !['dev', 'hold'].includes(mode)) { console.error('usage: node evaluate.mjs games.ndjson dev|hold'); process.exit(2); }
const HOLD = 2026, HOUR = 3600e3, DAY = 864e5;
const all = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(g => g.status === 'FT' && Number.isInteger(g.homeScore) && Number.isInteger(g.awayScore))
  .sort((a, b) => a.startsAt - b.startsAt || (a.id < b.id ? -1 : 1));
// Development drops the held-out season before any computation.
const games = mode === 'dev' ? all.filter(g => g.season < HOLD) : all;

const CANDIDATES = {C1: ['b2b', 'rest', 'threeInFour'], C2: ['form'], C3: ['b2b', 'rest', 'threeInFour', 'form']};
const logit = p => Math.log(p / (1 - p)), sig = z => 1 / (1 + Math.exp(-z));
const clamp = p => Math.min(1 - 1e-9, Math.max(1e-9, p));
const ll = (p, y) => -Math.log(clamp(y ? p : 1 - p));
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const r4 = x => Math.round(x * 1e4) / 1e4;
function normInv(p) { const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239], b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572], c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783], d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const q = clamp(p), lo = 0.02425; if (q < lo) { const t = Math.sqrt(-2 * Math.log(q)); return (((((c[0] * t + c[1]) * t + c[2]) * t + c[3]) * t + c[4]) * t + c[5]) / ((((d[0] * t + d[1]) * t + d[2]) * t + d[3]) * t + 1); }
  if (q > 1 - lo) return -normInv(1 - q); const t = q - 0.5, r = t * t; return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * t / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1); }
function boot(d, B = 4000, seed = 20261216) { let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647, m = [];
  for (let k = 0; k < B; k++) { let t = 0; for (let i = 0; i < d.length; i++) t += d[Math.floor(rnd() * d.length)]; m.push(t / d.length); }
  m.sort((x, y) => x - y); return [m[Math.floor(0.025 * B)], m[Math.floor(0.975 * B) - 1]]; }

/** Rows for every game of seasons <= testSeason, with the baseline from a calibration fitted on seasons < testSeason. */
function buildRows(testSeason) {
  const upto = games.filter(g => g.season <= testSeason), calRows = [];
  replay(upto.filter(g => g.season < testSeason), (st, g) => calRows.push({f: features(st, g), game: g}));
  const cal = fitCalibration(calRows); if (!cal) throw new Error('no calibration for ' + testSeason);
  const hist = new Map(), rows = [];
  const feat = (team, g) => {
    const prior = (hist.get(team) ?? []).filter(x => x.start <= g.startsAt - 6 * HOUR), same = prior.filter(x => x.season === g.season), last = same.at(-1);
    const form = same.filter(x => x.resid != null).slice(-10);
    return {b2b: last && g.startsAt - last.start < 36 * HOUR ? 1 : 0, rest: last ? Math.min(3, Math.max(0, Math.floor((g.startsAt - last.start) / DAY))) : 3,
      threeInFour: prior.filter(x => x.start > g.startsAt - 96 * HOUR).length >= 2 ? 1 : 0, form: form.length >= 5 ? mean(form.map(x => x.resid)) : 0};
  };
  replay(upto, (st, g) => {
    const f = features(st, g), p = predict(f, cal, 'probability');
    const fh = feat(g.home.id, g), fa = feat(g.away.id, g), m = g.homeScore - g.awayScore;
    if (p.state === 'ok') rows.push({g, season: g.season, y: m > 0 ? 1 : 0, margin: m, pBase: p.winner.home, muBase: p.margin.expected,
      x: {b2b: fh.b2b - fa.b2b, rest: fh.rest - fa.rest, threeInFour: fh.threeInFour - fa.threeInFour, form: fh.form - fa.form}});
    const resid = p.state === 'ok' ? m - p.margin.expected : null;
    for (const [team, sign] of [[g.home.id, 1], [g.away.id, -1]]) (hist.get(team) ?? hist.set(team, []).get(team)).push({start: g.startsAt, season: g.season, resid: resid == null ? null : sign * resid});
  });
  return {cal, rows};
}

/** Maximum-likelihood beta (logistic with offset logit(pBase), no intercept), Newton-Raphson. */
function fitBeta(rows, keys) {
  let b = keys.map(() => 0);
  for (let it = 0; it < 50; it++) {
    const g = keys.map(() => 0), H = keys.map(() => keys.map(() => 0));
    for (const r of rows) { const x = keys.map(k => r.x[k]), p = sig(logit(clamp(r.pBase)) + x.reduce((s, v, i) => s + v * b[i], 0)), w = p * (1 - p);
      for (let i = 0; i < keys.length; i++) { g[i] += (r.y - p) * x[i]; for (let j = 0; j < keys.length; j++) H[i][j] -= w * x[i] * x[j]; } }
    const step = solve(H, g); b = b.map((v, i) => v - step[i]); if (Math.max(...step.map(Math.abs)) < 1e-9) break;
  }
  return Object.fromEntries(keys.map((k, i) => [k, b[i]]));
}
function solve(A, y) { const n = y.length, M = A.map((r, i) => [...r, y[i]]);
  for (let i = 0; i < n; i++) { let p = i; for (let k = i + 1; k < n; k++) if (Math.abs(M[k][i]) > Math.abs(M[p][i])) p = k; [M[i], M[p]] = [M[p], M[i]];
    for (let k = i + 1; k < n; k++) { const f = M[k][i] / M[i][i]; for (let j = i; j <= n; j++) M[k][j] -= f * M[i][j]; } }
  const x = Array(n).fill(0); for (let i = n - 1; i >= 0; i--) x[i] = (M[i][n] - M[i].slice(i + 1, n).reduce((s, v, j) => s + v * x[i + 1 + j], 0)) / M[i][i]; return x; }

const candP = (r, beta) => sig(logit(clamp(r.pBase)) + Object.entries(beta).reduce((s, [k, v]) => s + v * r.x[k], 0));
function score(test, beta, cal) {
  const base = test.map(r => ({p: r.pBase, mu: r.muBase})), cand = test.map(r => { const p = candP(r, beta); return {p, mu: cal.marginSd * normInv(p)}; });
  const m = list => ({logLoss: r4(mean(list.map((x, i) => ll(x.p, test[i].y)))), brier: r4(mean(list.map((x, i) => (x.p - test[i].y) ** 2))),
    accuracy: r4(mean(list.map((x, i) => (x.p >= 0.5) === (test[i].y === 1) ? 1 : 0))), marginMae: r4(mean(list.map((x, i) => Math.abs(test[i].margin - x.mu))))});
  const dLL = test.map((r, i) => ll(cand[i].p, r.y) - ll(base[i].p, r.y)), dMae = test.map((r, i) => Math.abs(r.margin - cand[i].mu) - Math.abs(r.margin - base[i].mu));
  return {n: test.length, baseline: m(base), candidate: m(cand), pairedLogLossDiff: {mean: r4(mean(dLL)), ci95: boot(dLL).map(r4)}, pairedMarginAbsErrorDiff: {mean: r4(mean(dMae)), ci95: boot(dMae).map(r4)}};
}
const xSummary = rows => Object.fromEntries(['b2b', 'rest', 'threeInFour', 'form'].map(k => [k, {nonZeroShare: r4(mean(rows.map(r => r.x[k] !== 0 ? 1 : 0))), mean: r4(mean(rows.map(r => r.x[k])))}]));

if (mode === 'dev') {
  const out = {study: 'bball-rest-form-1', mode: 'development', seasonsRead: [...new Set(games.map(g => g.season))], folds: {}};
  for (const T of [2024, 2025]) {
    const {cal, rows} = buildRows(T), train = rows.filter(r => r.season < T), test = rows.filter(r => r.season === T);
    out.folds[T] = {trainRows: train.length, testRows: test.length, featureSummary: xSummary(test), candidates: {}};
    for (const [name, keys] of Object.entries(CANDIDATES)) { const beta = fitBeta(train, keys); out.folds[T].candidates[name] = {beta: Object.fromEntries(Object.entries(beta).map(([k, v]) => [k, r4(v)])), ...score(test, beta, cal)}; }
  }
  const devLL = name => mean([2024, 2025].map(T => out.folds[T].candidates[name].candidate.logLoss)), baseLL = mean([2024, 2025].map(T => out.folds[T].candidates.C1.baseline.logLoss));
  out.meanDevLogLoss = {baseline: r4(baseLL), ...Object.fromEntries(Object.keys(CANDIDATES).map(n => [n, r4(devLL(n))]))};
  const best = Object.keys(CANDIDATES).sort((a, b) => devLL(a) - devLL(b))[0];
  out.choice = devLL(best) < baseLL ? best : null;
  fs.writeFileSync(path.join(here, 'dev-results.json'), JSON.stringify(out, null, 1) + '\n');
  fs.writeFileSync(path.join(here, 'dev-choice.json'), JSON.stringify({choice: out.choice, rule: 'lowest mean development log loss; null if none beats the baseline'}, null, 1) + '\n');
  console.log(JSON.stringify({meanDevLogLoss: out.meanDevLogLoss, choice: out.choice}));
} else {
  const {choice} = JSON.parse(fs.readFileSync(path.join(here, 'dev-choice.json'), 'utf8'));
  if (!choice) { console.log('No candidate selected in development: held-out not scored.'); process.exit(0); }
  const {cal, rows} = buildRows(HOLD), train = rows.filter(r => r.season < HOLD), test = rows.filter(r => r.season === HOLD);
  const beta = fitBeta(train, CANDIDATES[choice]), s = score(test, beta, cal);
  const pass = {logLossCiBelowZero: s.pairedLogLossDiff.ci95[1] < 0, marginMaeNotWorse: s.candidate.marginMae <= s.baseline.marginMae};
  const out = {study: 'bball-rest-form-1', mode: 'held-out', candidate: choice, features: CANDIDATES[choice], beta: Object.fromEntries(Object.entries(beta).map(([k, v]) => [k, r4(v)])), trainRows: train.length,
    range: [new Date(test[0].g.startsAt).toISOString().slice(0, 10), new Date(test.at(-1).g.startsAt).toISOString().slice(0, 10)], featureSummary: xSummary(test), ...s, criteria: pass, passed: pass.logLossCiBelowZero && pass.marginMaeNotWorse};
  fs.writeFileSync(path.join(here, 'hold-results.json'), JSON.stringify(out, null, 1) + '\n');
  console.log(JSON.stringify({candidate: choice, n: s.n, baseline: s.baseline, candidate_: s.candidate, pairedLogLossDiff: s.pairedLogLossDiff, pairedMarginAbsErrorDiff: s.pairedMarginAbsErrorDiff, passed: out.passed, criteria: pass}));
}
