// Experimental first-goal timing 'first-goal-1' (not a recommendation market; not shown as a tip).
//
// Model: goals arrive as an inhomogeneous Poisson process over the 90-minute match with total rate lambda = the stored
// pre-kickoff forecast's expected goals (home + away) and a frozen intensity SHAPE w(minute), sum w = 1. Then
//   S(t) = P(no goal in minutes 1..t) = exp(-lambda * W(t)),   P(first goal in a..b) = S(a-1) - S(b),   P(none) = S(90).
// 10- and 15-minute views come from the same S, so every complete market (intervals + "no goal") sums to one exactly.
//
// Data audit 2026-12-01 (5DollarFootballAPI events, finished matches, last 120 days): event rows for 1,346 of 12,275
// matches (fetched only for recent results); goal-event count equals the final score in all 1,346; 85 scoreless.
// Minutes are integers with stoppage time folded into 45 and 90 (129 goals at 45, 281 at 90, none > 90); no
// added-time field; own goals appear as ordinary goal events (5 marked); VAR-cancelled goals are not documented, so
// the latest provider event list is used and any mismatch with the final score leaves the market UNRESOLVED.
// Settlement convention (fixed): first-half stoppage counts as minute 45, second-half stoppage as minute 90; extra
// time never counts; intervals 1-10,11-20,...,81-90 and 1-15,...,76-90, plus "no goal". Abandoned/cancelled: void.
// Score-state dependence (teams changing tempo after a goal) is ignored; the shape is fitted on all goals.
import {digest} from './digest.mjs';
const DAY = 86400000;
export const FIRST_GOAL = Object.freeze({version: 'first-goal-1', freezeAt: Date.parse('2026-12-02T00:00:00Z')});
export const INTERVALS = {10: [[1, 10], [11, 20], [21, 30], [31, 40], [41, 50], [51, 60], [61, 70], [71, 80], [81, 90]], 15: [[1, 15], [16, 30], [31, 45], [46, 60], [61, 75], [76, 90]]};
const label = ([a, b]) => `${a}-${b}`;

/** Intensity shape from goal minutes (1..90): 5-minute smoothing, but the stoppage-loaded minutes 45 and 90 kept raw. */
export function fitShape(minutes) {
  const c = Array(91).fill(0); for (const m of minutes) { const x = Math.min(90, Math.max(1, Math.round(m))); c[x]++; }
  const w = Array(91).fill(0);
  for (let m = 1; m <= 90; m++) { if (m === 45 || m === 90) { w[m] = c[m] + 0.5; continue; } let n = 0, k = 0; for (let j = m - 2; j <= m + 2; j++) if (j >= 1 && j <= 89 && j !== 45) { n += c[j]; k++; } w[m] = n / k + 0.5; }
  const t = w.reduce((a, b) => a + b, 0); return w.map(x => x / t);
}
const cumulative = w => { const W = Array(91).fill(0); for (let m = 1; m <= 90; m++) W[m] = W[m - 1] + w[m]; return W; };

/** Complete first-goal market (intervals + none) for one match; sums to one. */
export function firstGoalMarket(lambda, shape, width = 10) {
  const W = cumulative(shape), S = t => Math.exp(-lambda * W[t]);
  const rows = INTERVALS[width].map(i => ({interval: label(i), probability: S(i[0] - 1) - S(i[1])}));
  return [...rows, {interval: 'none', probability: S(90)}];
}

/** In play: only while the score is 0-0 at a verified clock minute; conditional on no goal so far. Resolved intervals drop out. */
export function liveFirstGoal(lambda, shape, {minute, homeScore, awayScore, period}, width = 10) {
  if (homeScore !== 0 || awayScore !== 0 || !Number.isInteger(minute) || minute < 0 || minute >= 90 || !['1H', 'HT', '2H'].includes(period)) return null;
  const W = cumulative(shape), S = t => Math.exp(-lambda * W[t]), base = S(minute);
  const rows = INTERVALS[width].filter(([, b]) => b > minute).map(([a, b]) => ({interval: label([a, b]), probability: (S(Math.max(a - 1, minute)) - S(b)) / base}));
  return {kind: 'first goal (no goal yet)', fromMinute: minute, market: [...rows, {interval: 'none', probability: S(90) / base}]};
}

/** Settle from the final score and the provider's goal events: interval label, 'none', or a non-final state. */
export function settleFirstGoal(status, homeScore, awayScore, events, width = 10) {
  if (['CANC', 'CANCELLED', 'ABD', 'AWD', 'WO', 'PST', 'POSTPONED'].includes(status)) return {state: 'void'};
  if (!['FT', 'FINISHED', 'AET', 'PEN'].includes(status) || !Number.isInteger(homeScore) || !Number.isInteger(awayScore)) return {state: 'pending'};
  if (['AET', 'PEN'].includes(status)) return {state: 'unresolved', reason: 'Regulation score not separated from extra time'};
  const goals = (events ?? []).filter(e => /^goal$/i.test(String(e.providerType ?? e.type ?? '')) || /^goal$/i.test(String(e.type ?? '')));
  if (homeScore + awayScore === 0) return goals.length ? {state: 'unresolved', reason: 'Goal events but a 0-0 score'} : {state: 'settled', interval: 'none'};
  if (goals.length !== homeScore + awayScore || goals.some(g => !Number.isInteger(Number(g.minute)))) return {state: 'unresolved', reason: 'Goal events incomplete or inconsistent with the final score'};
  const first = Math.min(90, Math.max(1, Math.min(...goals.map(g => Number(g.minute)))));
  return {state: 'settled', interval: label(INTERVALS[width].find(([a, b]) => first >= a && first <= b)), minute: first};
}

/** Goal events for a canonical match (any linked record), latest provider list. */
async function eventsFor(s, fixtureId) {
  const rows = await s.all('SELECT e.payload FROM fixture_events e WHERE e.fixture_id IN (SELECT b.fixture_id FROM fixture_identities a JOIN fixture_identities b ON b.canonical_id=a.canonical_id WHERE a.fixture_id=? UNION SELECT ?)', fixtureId, fixtureId);
  for (const r of rows) { try { const list = JSON.parse(r.payload); if (Array.isArray(list) && list.some(e => /goal/i.test(String(e.type)))) return list; } catch {} }
  return rows.length ? [] : null;
}
async function finalFor(s, fixtureId) {
  return s.one("SELECT f.status,f.home_score hs,f.away_score aw FROM fixtures f WHERE f.id IN (SELECT b.fixture_id FROM fixture_identities a JOIN fixture_identities b ON b.canonical_id=a.canonical_id WHERE a.fixture_id=? UNION SELECT ?) AND f.status IN ('FT','FINISHED') ORDER BY f.provider='fivedollar' DESC LIMIT 1", fixtureId, fixtureId);
}

/** Frozen shape from goal events of matches before the freeze (stored immutably; never refitted). */
export async function firstGoalShape(s) {
  const id = `${FIRST_GOAL.version}:frozen`, row = await s.one('SELECT payload,trained_at FROM model_parameter_versions WHERE id=?', id);
  if (row) return {...JSON.parse(row.payload), createdAt: Number(row.trained_at)};
  if (s.readOnly || s.now() < FIRST_GOAL.freezeAt) return null;
  const rows = await s.all("SELECT f.home_score hs,f.away_score aw,e.payload FROM fixtures f JOIN fixture_events e ON e.fixture_id=f.id WHERE f.status IN ('FT','FINISHED') AND f.starts_at<? AND f.starts_at>=?", FIRST_GOAL.freezeAt, FIRST_GOAL.freezeAt - 180 * DAY);
  const minutes = [], firsts = {}; let matches = 0;
  for (const r of rows) { let list = []; try { list = JSON.parse(r.payload); } catch {} const st = settleFirstGoal('FT', Number(r.hs), Number(r.aw), Array.isArray(list) ? list : []); if (st.state !== 'settled') continue; matches++; firsts[st.interval] = (firsts[st.interval] ?? 0) + 1; for (const g of list.filter(e => /^goal$/i.test(String(e.type)))) minutes.push(Number(g.minute)); }
  if (matches < 300) return null;
  // Baseline: frozen empirical first-goal frequencies (add-one smoothed), the same for every match.
  const keys = [...INTERVALS[10].map(label), 'none'], tot = matches + keys.length;
  const params = {version: FIRST_GOAL.version, freezeAt: FIRST_GOAL.freezeAt, matches, goals: minutes.length, shape: fitShape(minutes), baseline: Object.fromEntries(keys.map(k => [k, ((firsts[k] ?? 0) + 1) / tot]))};
  params.paramHash = await digest([id, params]); params.dataCutoff = params.freezeAt;
  await s.run('INSERT OR IGNORE INTO model_parameter_versions(id,model_version,trained_at,payload) VALUES(?,?,?,?)', id, FIRST_GOAL.version, s.now(), JSON.stringify(params));
  // Re-read: a concurrent run may have written first; the stored row is authoritative.
  const stored = await s.one('SELECT payload,trained_at FROM model_parameter_versions WHERE id=?', id);
  return {...JSON.parse(stored.payload), createdAt: Number(stored.trained_at)};
}

/** Prospective evaluation: forecasts made after the freeze, settled from verified events; log loss vs the frozen empirical frequencies. */
export async function firstGoalEvaluation(s, from, to) {
  const params = await firstGoalShape(s); if (!params) return {version: FIRST_GOAL.version, state: 'not-frozen'};
  const {storedForecasts} = await import('./market-evidence.mjs');
  const cohortStart = Math.max(FIRST_GOAL.freezeAt, params.createdAt ?? Infinity);
  const items = await storedForecasts(s, Math.max(from, cohortStart), to, {asOfFrom: cohortStart});
  const out = {version: FIRST_GOAL.version, paramHash: params.paramHash ?? null, dataCutoff: FIRST_GOAL.freezeAt, frozenAt: params.createdAt ?? null, cohortStart, state: 'prospective', forecasts: items.length, settled: 0, unresolved: 0, pending: 0, logLoss: 0, baselineLogLoss: 0, noGoal: {stated: 0, observed: 0}};
  for (const x of items) {
    const fin = await finalFor(s, x.fixtureId); if (!fin) { out.pending++; continue; }
    const ev = await eventsFor(s, x.fixtureId), st = settleFirstGoal(fin.status, Number(fin.hs), Number(fin.aw), ev ?? []);
    if (ev === null || st.state === 'unresolved') { out.unresolved++; continue; } if (st.state !== 'settled') { out.pending++; continue; }
    const m = firstGoalMarket(x.expectedGoals[0] + x.expectedGoals[1], params.shape), hit = m.find(r => r.interval === st.interval);
    out.settled++; out.logLoss += -Math.log(Math.max(1e-12, hit.probability)); out.baselineLogLoss += -Math.log(params.baseline[st.interval]); out.noGoal.stated += m.at(-1).probability; out.noGoal.observed += st.interval === 'none';
  }
  if (out.settled) { out.logLoss = +(out.logLoss / out.settled).toFixed(4); out.baselineLogLoss = +(out.baselineLogLoss / out.settled).toFixed(4); out.noGoal = {stated: +(out.noGoal.stated / out.settled).toFixed(3), observed: +(out.noGoal.observed / out.settled).toFixed(3)}; } else { out.logLoss = null; out.baselineLogLoss = null; out.noGoal = null; }
  return out;
}
