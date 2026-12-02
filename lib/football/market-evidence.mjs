// Per-market evidence from STORED pre-kickoff production forecasts, independent of what the selector chose.
//
// Every market below is priced from the same stored score grid (expected goals -> independent Poisson grid), so
// related lines are coherent by construction: P(over 0.5) >= P(over 1.5) >= ..., complements sum to one, team and
// match totals share one distribution. Scope: 90 minutes plus stoppage (regulation); extra time never counts.
// Each market is compared with ITS OWN baseline (its base rate frozen from earlier matches), so a low goal line is
// not credited for being frequent.
//
// Audit 2026-12-01 (1,044 distinct matches, 2026-10-04..11-30; later half scored against the earlier half's base
// rates): the totals 1.5 and BTTS forecasts had ~zero Brier skill over their base rates (0.001, -0.003) while 1X2
// home (0.097), double chance X2 (0.097), draw-no-bet (0.131) and team totals (0.02-0.08) carried information.
// Selector 'matchday-preference-2' scores "support" against a fixed neutral grid (1.4/1.1 expected goals), which is
// lower-scoring than the matches it is applied to (Over 2.5 base rate 0.56 vs neutral 0.46), so over lines looked
// "supported" by base rate alone. That is why Over 1.5 / Over 2.5 dominated. Production is NOT changed by this file:
// the corrected policy below runs in SHADOW and is judged prospectively on forecasts made after its freeze.
import {scoreDistribution} from './temporal.mjs';
import {priceMarket, settleMarket} from './market-registry.mjs';
import {digest} from './digest.mjs';

const DAY = 86400000;
export const EVIDENCE_MARKETS = [
  ...['home', 'draw', 'away'].map(selection => ({market: 'result', selection})),
  ...['1X', 'X2', '12'].map(selection => ({market: 'double-chance', selection})),
  ...['home', 'away'].map(selection => ({market: 'draw-no-bet', selection})),
  ...['yes', 'no'].map(selection => ({market: 'btts', selection})),
  ...[0.5, 1.5, 2.5, 3.5, 4.5].flatMap(line => ['over', 'under'].map(selection => ({market: 'total', side: 'both', line, selection}))),
  ...['home', 'away'].flatMap(side => [0.5, 1.5, 2.5].flatMap(line => ['over', 'under'].map(selection => ({market: 'total', side, line, selection})))),
];
export const marketId = o => [o.market, o.side ?? '', o.selection ?? '', o.line ?? ''].join('|');

/** Coherent probabilities for every evidence market from one expected-goals pair. Draw no bet: win/loss/push. */
export function marketProbabilities(expectedGoals) {
  const cells = scoreDistribution(...expectedGoals);
  return EVIDENCE_MARKETS.map(o => ({...o, id: marketId(o), probabilities: priceMarket(cells, o)}));
}
/** Probability of a win among decisive outcomes (draw no bet excludes the push). */
const decisiveWin = p => p.win / Math.max(1e-12, p.win + p.loss);

/** Latest pre-kickoff production forecast per canonical match kicking off in [from, to), with its final score. */
export async function storedForecasts(s, from, to, {model = 'poisson-temporal-1', asOfFrom = 0} = {}) {
  const rows = await s.all("SELECT p.id,p.fixture_id,p.as_of,p.payload,f.home_score hs,f.away_score aw,f.status,f.starts_at,COALESCE(i.canonical_id,p.fixture_id) cid FROM analysis_forecasts p JOIN fixtures f ON f.id=p.fixture_id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id WHERE p.model_version=? AND p.as_of<p.kickoff_at AND p.kickoff_at=f.starts_at AND f.starts_at>=? AND f.starts_at<? AND p.as_of>=? ORDER BY p.as_of", model, from, to, asOfFrom);
  const last = new Map(); for (const r of rows) last.set(r.cid, r);
  return [...last.values()].map(r => { let p = {}; try { p = JSON.parse(r.payload); } catch {} return {forecastId: r.id, fixtureId: r.fixture_id, canonicalId: r.cid, asOf: Number(r.as_of), kickoff: Number(r.starts_at), status: r.status, home: r.hs == null ? null : Number(r.hs), away: r.aw == null ? null : Number(r.aw), expectedGoals: p.expectedGoals}; })
    .filter(x => Array.isArray(x.expectedGoals) && x.expectedGoals.every(Number.isFinite)).sort((a, b) => a.kickoff - b.kickoff);
}
const settled = x => ['FT', 'FINISHED'].includes(x.status) && Number.isInteger(x.home) && Number.isInteger(x.away);

/** Base rates (decisive win share) per market from settled matches; used only as a frozen, earlier-data baseline. */
export function baseRates(items) {
  const out = {};
  for (const x of items.filter(settled)) for (const o of EVIDENCE_MARKETS) { const st = settleMarket(o, x.home, x.away); if (st !== 'win' && st !== 'loss') continue; const a = out[marketId(o)] ??= {n: 0, k: 0}; a.n++; a.k += st === 'win'; }
  return Object.fromEntries(Object.entries(out).map(([k, a]) => [k, {n: a.n, rate: a.k / a.n}]));
}
const wilson = (k, n, sign, z = 1.96) => { if (!n) return null; const p = k / n, d = 1 + z * z / n; return (p + z * z / (2 * n) + sign * z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d; };

/** Per-market scores on settled matches: hit rate, mean stated chance, Brier vs the frozen base rate, 60-85% band. */
export function scoreMarkets(items, rates) {
  const out = {};
  for (const x of items.filter(settled)) for (const m of marketProbabilities(x.expectedGoals)) {
    const st = settleMarket(m, x.home, x.away); if (st !== 'win' && st !== 'loss') continue;
    const p = decisiveWin(m.probabilities), y = st === 'win' ? 1 : 0, b = rates?.[m.id]?.rate;
    const a = out[m.id] ??= {n: 0, k: 0, p: 0, brier: 0, base: 0, baseN: 0, band: {n: 0, k: 0, p: 0}};
    a.n++; a.k += y; a.p += p; a.brier += (p - y) ** 2; if (Number.isFinite(b)) { a.base += (b - y) ** 2; a.baseN++; }
    if (p >= 0.6 && p <= 0.85) { a.band.n++; a.band.k += y; a.band.p += p; }
  }
  return Object.fromEntries(Object.entries(out).map(([k, a]) => [k, {n: a.n, hitRate: +(a.k / a.n).toFixed(3), meanStated: +(a.p / a.n).toFixed(3), brier: +(a.brier / a.n).toFixed(4),
    brierSkill: a.baseN === a.n ? +(1 - a.brier / Math.max(1e-12, a.base)).toFixed(3) : null,
    band60to85: a.band.n ? {n: a.band.n, hitRate: +(a.band.k / a.band.n).toFixed(3), meanStated: +(a.band.p / a.band.n).toFixed(3), low95: +wilson(a.band.k, a.band.n, -1).toFixed(3), high95: +wilson(a.band.k, a.band.n, 1).toFixed(3)} : null}]));
}

// ---- Shadow selection policy (prospective only) ------------------------------------------------------------------
// 'selection-policy-3-shadow', fixed 2026-12-02 00:00 UTC before any of its picks can be graded:
//   frozen parameters = per-market base rates and Brier skill from settled matches kicking off before the freeze
//   (forecasts made before kickoff; skill scored on the later half against the earlier half's base rates);
//   candidate markets = the same families production considers (1X2, double chance, BTTS, match totals 1.5/2.5/3.5)
//   whose frozen skill is > 0.01; eligible = stated chance 60-85% and at least 0.05 above the market's own base rate;
//   pick = largest (stated - base rate). One pick or none per match. No result after the freeze is ever used to tune it.
export const SHADOW_POLICY = Object.freeze({version: 'selection-policy-3-shadow', freezeAt: Date.parse('2026-12-02T00:00:00Z'), minSkill: 0.01, band: [0.6, 0.85], margin: 0.05,
  families: o => ['result', 'double-chance', 'btts'].includes(o.market) || (o.market === 'total' && o.side === 'both' && [1.5, 2.5, 3.5].includes(o.line))});
const PARAM_ID = `${SHADOW_POLICY.version}:frozen`;

/** Frozen policy parameters; computed once from pre-freeze data and stored immutably (never refitted). */
export async function shadowPolicyParameters(s) {
  const row = await s.one('SELECT payload,trained_at FROM model_parameter_versions WHERE id=?', PARAM_ID);
  if (row) return {...JSON.parse(row.payload), createdAt: Number(row.trained_at)};
  if (s.readOnly || s.now() < SHADOW_POLICY.freezeAt) return null;
  const items = (await storedForecasts(s, SHADOW_POLICY.freezeAt - 120 * DAY, SHADOW_POLICY.freezeAt)).filter(settled);
  if (items.length < 200) return null;
  const half = Math.floor(items.length / 2), dev = baseRates(items.slice(0, half)), skill = scoreMarkets(items.slice(half), dev);
  const params = {version: SHADOW_POLICY.version, freezeAt: SHADOW_POLICY.freezeAt, matches: items.length, window: [items[0].kickoff, items.at(-1).kickoff], baseRates: baseRates(items), skill: Object.fromEntries(Object.entries(skill).map(([k, v]) => [k, v.brierSkill]))};
  params.paramHash = await digest([PARAM_ID, params]); params.dataCutoff = params.freezeAt;
  await s.run('INSERT OR IGNORE INTO model_parameter_versions(id,model_version,trained_at,payload) VALUES(?,?,?,?)', PARAM_ID, SHADOW_POLICY.version, s.now(), JSON.stringify(params));
  // Re-read: a concurrent run may have written first; the stored row is authoritative.
  const stored = await s.one('SELECT payload,trained_at FROM model_parameter_versions WHERE id=?', PARAM_ID);
  return {...JSON.parse(stored.payload), createdAt: Number(stored.trained_at)};
}

/** The shadow policy's pick for one stored forecast (or null). */
export function shadowPick(expectedGoals, params) {
  const [lo, hi] = SHADOW_POLICY.band;
  const options = marketProbabilities(expectedGoals).filter(m => SHADOW_POLICY.families(m) && (params.skill[m.id] ?? -1) > SHADOW_POLICY.minSkill && params.baseRates[m.id])
    .map(m => ({...m, stated: m.probabilities.win, support: m.probabilities.win - params.baseRates[m.id].rate}))
    .filter(m => m.stated >= lo && m.stated <= hi && m.support >= SHADOW_POLICY.margin).sort((a, b) => b.support - a.support || a.id.localeCompare(b.id));
  return options[0] ?? null;
}

/** Prospective evaluation of the whole shadow policy on forecasts made after its freeze (one per canonical match). */
export async function shadowPolicyEvaluation(s, from, to) {
  const params = await shadowPolicyParameters(s); if (!params) return {version: SHADOW_POLICY.version, state: 'not-frozen'};
  // Evaluation starts when the parameters actually existed (their stored creation time), not at the nominal data cutoff.
  const cohortStart = Math.max(SHADOW_POLICY.freezeAt, params.createdAt ?? Infinity);
  const items = await storedForecasts(s, Math.max(from, cohortStart), to, {asOfFrom: cohortStart});
  const out = {version: SHADOW_POLICY.version, paramHash: params.paramHash ?? null, dataCutoff: SHADOW_POLICY.freezeAt, frozenAt: params.createdAt ?? null, cohortStart, state: 'prospective', forecasts: items.length, picks: 0, settled: 0, correct: 0, stated: 0, pending: 0, byMarket: {}};
  for (const x of items) {
    const pick = shadowPick(x.expectedGoals, params); if (!pick) continue; out.picks++;
    const m = out.byMarket[pick.id] ??= {picks: 0, settled: 0, correct: 0};
    m.picks++;
    if (!settled(x)) { out.pending++; continue; }
    const st = settleMarket(pick, x.home, x.away); if (st !== 'win' && st !== 'loss') continue;
    out.settled++; m.settled++; out.stated += pick.stated; if (st === 'win') { out.correct++; m.correct++; }
  }
  out.hitRate = out.settled ? +(out.correct / out.settled).toFixed(3) : null; out.meanStated = out.settled ? +(out.stated / out.settled).toFixed(3) : null; delete out.stated;
  out.coverage = items.length ? +(out.picks / items.length).toFixed(3) : null;
  return out;
}

/** Market evidence for the report: forecasts kicking off in [from, to), scored against frozen base rates. */
export async function marketEvidence(s, from, to) {
  const params = await shadowPolicyParameters(s).catch(() => null), items = await storedForecasts(s, from, to);
  const rates = params?.baseRates ?? null; if (!rates) return {state: 'no-frozen-baseline', matches: items.length};
  return {state: 'scored', baseline: `${SHADOW_POLICY.version} frozen base rates`, matches: items.filter(settled).length, markets: scoreMarkets(items, rates)};
}
