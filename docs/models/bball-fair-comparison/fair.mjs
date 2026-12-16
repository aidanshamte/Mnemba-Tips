// Fair paired comparison of bball-elo-2 (production) vs bball-hca-1 and bball-drift-1.
// Only games with a latest pre-tip-off forecast from ALL THREE models and a verified final (scores include overtime).
// Usage: node fair.mjs rows.csv
import fs from 'node:fs';
const file = process.argv[2];
const parseCsv = txt => { const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < txt.length; i++) { const c = txt[i];
    if (q) { if (c === '"' && txt[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c; }
    else if (c === '"') q = true; else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (c !== '\r') cell += c; }
  if (cell || row.length) { row.push(cell); rows.push(row); } return rows; };
const [head, ...body] = parseCsv(fs.readFileSync(file, 'utf8')).filter(r => r.length > 1);
const recs = body.map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
const M = ['bball-elo-2', 'bball-hca-1', 'bball-drift-1'];
const games = new Map();
for (const r of recs) { const g = games.get(r.game_id) ?? {id: r.game_id, season: +r.season, post: r.postseason === '1' || r.postseason === 'true', at: +r.starts_at, period: +r.period, h: +r.home_score, a: +r.away_score, m: {}}; g.m[r.model_version] = {p: +r.p_home, mu: +r.mu, tau: +r.tau, created: +r.created_at, markets: r.markets ? JSON.parse(r.markets) : null, selection: r.selection ? JSON.parse(r.selection) : null}; games.set(r.game_id, g); }
const all = [...games.values()].sort((x, y) => x.at - y.at);
const paired = all.filter(g => M.every(k => g.m[k]) && Number.isInteger(g.h) && Number.isInteger(g.a) && g.h !== g.a);
const prodOnly = all.filter(g => g.m['bball-elo-2']).length;

// --- helpers
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
const Phi = z => 0.5 * (1 + Math.tanh(0.7978845608 * (z + 0.044715 * z ** 3)));
function normInv(p) { const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239], b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572], c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783], d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const q = Math.min(1 - 1e-12, Math.max(1e-12, p)), lo = 0.02425; if (q < lo) { const t = Math.sqrt(-2 * Math.log(q)); return (((((c[0] * t + c[1]) * t + c[2]) * t + c[3]) * t + c[4]) * t + c[5]) / ((((d[0] * t + d[1]) * t + d[2]) * t + d[3]) * t + 1); }
  if (q > 1 - lo) return -normInv(1 - q); const t = q - 0.5, r = t * t; return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * t / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1); }
function boot(d, B = 4000, seed = 20261216) { let s = seed; const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647, m = [];
  for (let b = 0; b < B; b++) { let t = 0; for (let i = 0; i < d.length; i++) t += d[Math.floor(rnd() * d.length)]; m.push(t / d.length); }
  m.sort((x, y) => x - y); return [m[Math.floor(0.025 * B)], m[Math.floor(0.975 * B) - 1]]; }
const r4 = x => x == null ? null : Math.round(x * 1e4) / 1e4;
const ll = (p, y) => -Math.log(Math.max(1e-12, y ? p : 1 - p));
const binom = (k, n) => { const p = k / n, se = Math.sqrt(p * (1 - p) / n); return [r4(p - 1.96 * se), r4(p + 1.96 * se)]; };

// --- winner (incl. overtime)
const y = g => g.h > g.a ? 1 : 0;
const winner = k => { const ps = paired.map(g => g.m[k].p), ys = paired.map(y), n = ps.length;
  const hit = ps.filter((p, i) => (p >= 0.5) === (ys[i] === 1)).length;
  const bins = [[0, .35], [.35, .5], [.5, .65], [.65, .8], [.8, 1.01]].map(([lo, hi]) => { const ix = ps.map((p, i) => i).filter(i => ps[i] >= lo && ps[i] < hi); return ix.length ? {range: `${lo}-${Math.min(1, hi)}`, n: ix.length, predicted: r4(mean(ix.map(i => ps[i]))), observed: r4(mean(ix.map(i => ys[i])))} : null; }).filter(Boolean);
  const ece = bins.reduce((s, b) => s + b.n / n * Math.abs(b.predicted - b.observed), 0);
  return {n, accuracy: r4(hit / n), accuracyCi95: binom(hit, n), brier: r4(mean(ps.map((p, i) => (p - ys[i]) ** 2))), logLoss: r4(mean(ps.map((p, i) => ll(p, ys[i])))),
    meanPredictedHome: r4(mean(ps)), observedHomeWinRate: r4(mean(ys)), ece: r4(ece), calibration: bins,
    marginMae: r4(mean(paired.map(g => Math.abs(g.h - g.a - g.m[k].mu)))), marginBias: r4(mean(paired.map(g => g.h - g.a - g.m[k].mu)))}; };
const pairedDiff = (k, fn) => { const d = paired.map(g => fn(g, k) - fn(g, 'bball-elo-2')); return {meanDiff: r4(mean(d)), ci95: boot(d).map(r4)}; };
const mcnemar = k => { let candOnly = 0, prodOnlyRight = 0; for (const g of paired) { const c = (g.m[k].p >= .5) === (y(g) === 1), p = (g.m['bball-elo-2'].p >= .5) === (y(g) === 1); if (c && !p) candOnly++; if (p && !c) prodOnlyRight++; } return {candidateRightProductionWrong: candOnly, productionRightCandidateWrong: prodOnlyRight}; };

// --- spreads: P(home covers line l) = Phi((mu + l) / marginSd). marginSd recovered per game from production's own
// recorded spread probabilities (shadows use the same calibration). Half-point lines cannot push.
const LINES = [-7.5, -3.5, 3.5, 7.5];
const sdOf = g => { const items = g.m['bball-elo-2'].markets?.items ?? []; const s = items.filter(m => m.key?.startsWith('spread') && m.selection === 'home').map(m => (g.m['bball-elo-2'].mu + m.line) / normInv(m.probability)).filter(x => x > 5 && x < 30); return s.length ? mean(s) : null; };
const spreadRows = paired.map(g => ({g, sd: sdOf(g)})).filter(x => x.sd);
const spreads = Object.fromEntries(LINES.map(l => {
  const res = Object.fromEntries(M.map(k => { const ps = spreadRows.map(({g, sd}) => Phi((g.m[k].mu + l) / sd)), ys = spreadRows.map(({g}) => g.h - g.a + l > 0 ? 1 : 0);
    return [k, {brier: r4(mean(ps.map((p, i) => (p - ys[i]) ** 2))), logLoss: r4(mean(ps.map((p, i) => ll(p, ys[i])))), meanPredicted: r4(mean(ps)), observedCoverRate: r4(mean(ys))}]; }));
  const diffs = Object.fromEntries(M.slice(1).map(k => { const d = spreadRows.map(({g, sd}) => { const yy = g.h - g.a + l > 0 ? 1 : 0; return ll(Phi((g.m[k].mu + l) / sd), yy) - ll(Phi((g.m['bball-elo-2'].mu + l) / sd), yy); }); return [k, {logLossDiff: r4(mean(d)), ci95: boot(d).map(r4)}]; }));
  return [`home ${l > 0 ? '+' : ''}${l}`, {n: spreadRows.length, pushes: 0, ...res, pairedVsProduction: diffs}]; }));

// --- totals (shadows carry production's total unchanged: verify), at the recorded league line
const totalsIdentical = paired.every(g => Math.abs(g.m['bball-hca-1'].tau - g.m['bball-elo-2'].tau) < 1e-9 && Math.abs(g.m['bball-drift-1'].tau - g.m['bball-elo-2'].tau) < 1e-9);
const tot = paired.filter(g => g.m['bball-elo-2'].markets?.lines?.total).map(g => { const P = g.m['bball-elo-2'], line = P.markets.lines.total, over = P.markets.items.find(m => m.key === 'total' && m.selection === 'over'); const T = g.h + g.a; return {err: T - P.tau, line, p: over?.probability, yy: T > line ? 1 : T < line ? 0 : null, ot: g.period > 4}; });
const totDec = tot.filter(t => t.yy != null && t.p != null);
const totals = {identicalAcrossModels: totalsIdentical, n: tot.length, mae: r4(mean(tot.map(t => Math.abs(t.err)))), bias: r4(mean(tot.map(t => t.err))), biasCi95: boot(tot.map(t => t.err)).map(r4), overtimeGames: tot.filter(t => t.ot).length,
  overLine: {n: totDec.length, pushes: tot.length - totDec.length, brier: r4(mean(totDec.map(t => (t.p - t.yy) ** 2))), constantHalfBrier: 0.25, meanPOver: r4(mean(totDec.map(t => t.p))), observedOverRate: r4(mean(totDec.map(t => t.yy)))}};

// --- published selections (production only; hit rate vs stated probability; no odds recorded, so no profit claim)
const sel = all.filter(g => g.m['bball-elo-2']?.selection?.pick && Number.isInteger(g.h)).map(g => { const pk = g.m['bball-elo-2'].selection.pick, h = g.h, a = g.a; let res;
  if (pk.key === 'winner') res = (h > a) === (pk.selection === 'home'); else if (pk.key.startsWith('spread')) { const v = (pk.selection === 'home' ? h - a : a - h) + pk.line; res = v === 0 ? null : v > 0; }
  else if (pk.key === 'total') { const T = h + a; res = T === pk.line ? null : (T > pk.line) === (pk.selection === 'over'); } else { const v = pk.key === 'team-home' ? h : a; res = v === pk.line ? null : (v > pk.line) === (pk.selection === 'over'); }
  return {label: `${pk.key}:${pk.selection}:${pk.line ?? ''}`, p: pk.probability, res}; }).filter(x => x.res != null);
const byLabel = {}; for (const s of sel) (byLabel[s.label] ??= []).push(s);
const selections = Object.fromEntries(Object.entries(byLabel).map(([k, l]) => [k, {n: l.length, hits: l.filter(x => x.res).length, hitRate: r4(l.filter(x => x.res).length / l.length), meanStated: r4(mean(l.map(x => x.p)))}]));

const out = {generatedFrom: 'production basketball_predictions (latest row before tip-off per game and model) + basketball_games finals', gamesWithProductionForecast: prodOnly,
  pairedGames: paired.length, range: paired.length ? [new Date(paired[0].at).toISOString().slice(0, 10), new Date(paired.at(-1).at).toISOString().slice(0, 10)] : null, overtimeGamesInPaired: paired.filter(g => g.period > 4).length,
  winner: Object.fromEntries(M.map(k => [k, winner(k)])),
  pairedVsProduction: Object.fromEntries(M.slice(1).map(k => [k, {logLoss: pairedDiff(k, (g, m) => ll(g.m[m].p, y(g))), brier: pairedDiff(k, (g, m) => (g.m[m].p - y(g)) ** 2), marginAbsError: pairedDiff(k, (g, m) => Math.abs(g.h - g.a - g.m[m].mu)), winnerPicks: mcnemar(k)}])),
  promotionCriteria: 'pre-registered: >=150 paired graded games, paired log-loss CI entirely below 0, margin MAE not worse, owner approval',
  spreads, totals, publishedSelections: selections};
console.log(JSON.stringify(out, null, 1));
