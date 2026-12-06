// Offline, leakage-safe evaluation of count markets (goals, corners, shots, shots on target, fouls).
// Protocol: docs/models/count-candidates.md (fixed before the held-out block is scored).
//
// - Every prediction for a match uses only matches that kicked off strictly before it. A match's own final xG, shots,
//   corners or cards are never inputs to its prediction. Results are historical reconstructions, labelled as such.
// - Baselines: the pool base rate for each line (the documented promotion baseline) and the production corners/cards
//   method special-nb-1, reused by calling specialMarkets() itself.
// - Candidate count-cand-1: time-weighted, venue-aware team rates with shrinkage; negative-binomial counts. Its two
//   hyperparameters (and, for goals, the rate signal) are chosen on the tuning block only, then the held-out block is
//   scored once.
import {overProbability, specialMarkets} from './special-markets.mjs';

export const COUNT_CANDIDATE = 'count-cand-1';
// Lines fixed in the protocol. Over 0.5 lines are included where they are not degenerate.
export const FAMILY_LINES = Object.freeze({
  goals: {total: [0.5, 1.5, 2.5, 3.5, 4.5], team: [0.5, 1.5, 2.5]},
  corners: {total: [7.5, 8.5, 9.5, 10.5, 11.5, 12.5], team: [2.5, 3.5, 4.5, 5.5, 6.5]},
  shots: {total: [20.5, 22.5, 24.5, 26.5, 28.5], team: [9.5, 11.5, 13.5]},
  sot: {total: [6.5, 7.5, 8.5, 9.5, 10.5], team: [2.5, 3.5, 4.5]},
  fouls: {total: [18.5, 20.5, 22.5, 24.5], team: [9.5, 11.5]},
});
export const GRID = Object.freeze({halfLife: [6, 12, 24, Infinity], prior: [2, 5, 10], signal: ['counts', 'xg', 'blend']});
const POOL = 400, MIN_TEAM = 10;

/** The markets of one family for a match: [{key, kind: total|home|away, line}]. */
export function familyMarkets(fam) {
  const L = FAMILY_LINES[fam];
  return [...L.total.map(line => ({key: `total>${line}`, kind: 'total', line})), ...L.team.flatMap(line => [{key: `home>${line}`, kind: 'home', line}, {key: `away>${line}`, kind: 'away', line}])];
}
const outcome = (m, fam, mk) => { const [h, a] = m.c[fam]; const n = mk.kind === 'total' ? h + a : mk.kind === 'home' ? h : a; return n > mk.line ? 1 : 0; };
const has = (m, fam) => Array.isArray(m.c?.[fam]) && m.c[fam].every(x => Number.isInteger(x) && x >= 0);

/** Prior matches of either team with counts for the family, oldest first (the production history shape). */
export function priorFor(matches, m, fam) {
  return matches.filter(g => g.at < m.at && has(g, fam) && (g.home === m.home || g.home === m.away || g.away === m.home || g.away === m.away));
}
const teamN = (prior, team) => prior.reduce((n, g) => n + (g.home === team || g.away === team ? 1 : 0), 0);

/** Probabilities for every market from side means and negative-binomial size r (r = Infinity is Poisson). */
export function probsFromMeans(fam, muH, muA, r) {
  return Object.fromEntries(familyMarkets(fam).map(mk => [mk.key, mk.kind === 'total' ? overProbability(muH + muA, r, mk.line) : overProbability(mk.kind === 'home' ? muH : muA, Number.isFinite(r) ? r / 2 : r, mk.line)]));
}

/** Baseline: the pool's base rate for each line (smoothed), pool = last 400 prior matches of the two teams. */
export function baseRate(prior, m, fam) {
  const pool = prior.slice(-POOL); if (pool.length < 2 * MIN_TEAM) return null;
  return Object.fromEntries(familyMarkets(fam).map(mk => [mk.key, (pool.reduce((n, g) => n + outcome(g, fam, mk), 0) + 0.5) / (pool.length + 1)]));
}

/** Baseline: the production special-nb-1 method, called through specialMarkets() with the family's counts. */
export function specialNb(prior, m, fam) {
  const g = x => ({id: x.id, startsAt: x.at, status: 'FT', home: {id: x.home}, away: {id: x.away}, corners: {home: x.c[fam][0], away: x.c[fam][1]}});
  const out = specialMarkets({home: {id: m.home, name: m.home}, away: {id: m.away, name: m.away}, startsAt: m.at}, prior.map(g), m.at).corners;
  if (!out || out.withheld) return null;
  return probsFromMeans(fam, out.expected[0], out.expected[1], out.dispersion ?? Infinity);
}

/**
 * Candidate: exponentially time-weighted (half-life in team matches) attack/defence factors relative to the pool's
 * venue means, shrunk with `prior` pseudo-matches; mu_home = homeMean * att_home * def_away. For goals the rate signal
 * can be the counts, prior xG, or their average (xG enters only from earlier matches).
 */
export function candidate(prior, m, fam, {halfLife = 12, prior: k = 5, signal = 'counts'} = {}) {
  if (teamN(prior, m.home) < MIN_TEAM || teamN(prior, m.away) < MIN_TEAM) return null;
  const pool = prior.slice(-POOL), val = (g, i) => {
    if (signal === 'counts' || fam !== 'goals') return g.c[fam][i];
    const xg = g.c.xg?.[i]; if (xg == null) return g.c[fam][i];
    return signal === 'xg' ? xg : (xg + g.c[fam][i]) / 2;
  };
  const mh = pool.reduce((n, g) => n + val(g, 0), 0) / pool.length, ma = pool.reduce((n, g) => n + val(g, 1), 0) / pool.length;
  const factors = team => {
    const games = prior.filter(g => g.home === team || g.away === team);
    let fx = 0, fe = 0, ax = 0, ae = 0;
    games.forEach((g, j) => {
      const w = Number.isFinite(halfLife) ? 0.5 ** ((games.length - 1 - j) / halfLife) : 1, home = g.home === team;
      fx += w * val(g, home ? 0 : 1); fe += w * (home ? mh : ma); ax += w * val(g, home ? 1 : 0); ae += w * (home ? ma : mh);
    });
    return {att: (fx + k) / (fe + k), def: (ax + k) / (ae + k)};
  };
  const h = factors(m.home), a = factors(m.away);
  // Means stay on the count scale (xG only shapes the team factors); dispersion from the pool's match totals.
  const ch = pool.reduce((n, g) => n + g.c[fam][0], 0) / pool.length, ca = pool.reduce((n, g) => n + g.c[fam][1], 0) / pool.length;
  const totals = pool.map(g => g.c[fam][0] + g.c[fam][1]), mean = ch + ca, variance = totals.reduce((n, x) => n + (x - mean) ** 2, 0) / Math.max(1, totals.length - 1);
  const r = variance > mean ? mean * mean / (variance - mean) : Infinity;
  return probsFromMeans(fam, ch * h.att * a.def, ca * a.att * h.def, r);
}

// --------------------------------------------------------------------------------------------------------- scoring
const clip = p => Math.min(1 - 1e-6, Math.max(1e-6, p));
/** Scores each model on exactly the same matches: those where every model produced a prediction. */
export function scoreModels(matches, fam, models, {from = 0, to = matches.length} = {}) {
  const rows = [];
  for (let i = from; i < to; i++) {
    const m = matches[i]; if (!has(m, fam)) continue;
    const prior = priorFor(matches, m, fam), preds = {};
    for (const [name, fn] of Object.entries(models)) { const p = fn(prior, m, fam); if (!p) { preds.skip = true; break; } preds[name] = p; }
    if (preds.skip) continue;
    const ys = Object.fromEntries(familyMarkets(fam).map(mk => [mk.key, outcome(m, fam, mk)]));
    rows.push({id: m.id, at: m.at, ys, preds});
  }
  return rows;
}
export function metrics(rows, name) {
  const keys = rows.length ? Object.keys(rows[0].ys) : [];
  const per = rows.map(r => { let b = 0, l = 0; for (const k of keys) { const p = clip(r.preds[name][k]), y = r.ys[k]; b += (p - y) ** 2; l -= y ? Math.log(p) : Math.log(1 - p); } return {brier: b / keys.length, logloss: l / keys.length}; });
  const byLine = Object.fromEntries(keys.map(k => [k, rows.reduce((n, r) => n + (clip(r.preds[name][k]) - r.ys[k]) ** 2, 0) / Math.max(1, rows.length)]));
  return {n: rows.length, brier: avg(per.map(x => x.brier)), logloss: avg(per.map(x => x.logloss)), perMatch: per, byLine, calibration: calibration(rows, name, keys)};
}
const avg = xs => xs.length ? xs.reduce((n, x) => n + x, 0) / xs.length : null;
/** Largest |mean forecast - observed rate| over probability deciles holding at least 30 forecasts. */
export function calibration(rows, name, keys) {
  const bins = Array.from({length: 10}, () => ({p: 0, y: 0, n: 0}));
  for (const r of rows) for (const k of keys) { const p = r.preds[name][k], b = bins[Math.min(9, Math.floor(p * 10))]; b.p += p; b.y += r.ys[k]; b.n++; }
  const used = bins.filter(b => b.n >= 30);
  return {maxError: used.length ? Math.max(...used.map(b => Math.abs(b.p / b.n - b.y / b.n))) : null, deciles: used.length};
}
/** Paired difference (a - b) in per-match Brier, with a seeded bootstrap 95% interval over matches. */
export function pairedDifference(a, b, {draws = 2000, seed = 7} = {}) {
  const d = a.perMatch.map((x, i) => x.brier - b.perMatch[i].brier), n = d.length;
  let s = seed >>> 0; const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const means = Array.from({length: draws}, () => { let t = 0; for (let i = 0; i < n; i++) t += d[Math.floor(rnd() * n)]; return t / n; }).sort((x, y) => x - y);
  return {n, mean: avg(d), lo: means[Math.floor(0.025 * draws)], hi: means[Math.floor(0.975 * draws)]};
}
export function gridConfigs(fam) {
  const out = [];
  for (const halfLife of GRID.halfLife) for (const prior of GRID.prior) for (const signal of fam === 'goals' ? GRID.signal : ['counts']) out.push({halfLife, prior, signal});
  return out;
}
/** Chooses the candidate configuration on the tuning block only (lowest mean log loss). */
export function tune(matches, fam, block, {hasXg = true} = {}) {
  let best = null;
  for (const cfg of gridConfigs(fam).filter(c => hasXg || c.signal === 'counts')) {
    const rows = scoreModels(matches, fam, {cand: (p, m, f) => candidate(p, m, f, cfg), special: specialNb}, block);
    const ll = metrics(rows, 'cand').logloss;
    if (ll != null && (!best || ll < best.logloss)) best = {cfg, logloss: ll, n: rows.length};
  }
  return best;
}
