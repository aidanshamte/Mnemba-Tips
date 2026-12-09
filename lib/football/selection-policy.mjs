// Possible-selection policy 'most-likely-1' (football) and 'bball-most-likely-1' (basketball).
//
// What it replaces (for forecasts saved after activation only):
//   matchday-preference-2 considered only 1X2, double chance, BTTS and match totals 1.5/2.5/3.5 (no 0.5 lines, team
//   totals, draw no bet, clean sheets ...), kept options only inside a fixed 60-85% band, ranked them by distance above
//   a fixed neutral reference distribution (1.4 v 1.1 goals) rather than by their own chance, and the match cards fell
//   back to the most likely match result labelled as a lean. bball-selection-2 required edge >= 0.05 over a base rate
//   and probability >= 0.60.
//
// Rule (documented ranking): every supported, settleable pre-match option is priced from the saved forecast (result
// family from the published 1X2 probabilities; everything else from the forecast's own score grid). No probability
// band, no minimum support. The option with the highest probability of WINNING is the most likely selection; a push
// (refund) or half result is never counted as a win, so draw no bet is ranked by its unconditional win chance and shows
// its refund chance separately. Ties: lower refund chance, then registry order. Probabilities are never rescaled.
//
// Candidates: every line the existing models price and the registry settles (match, team and handicap lines alike), plus
// the standard 0.5 match/team lines. No line is excluded as a product preference and none is added to manufacture a
// near-certainty; the only markets not ranked are those with a genuine model or data limitation (availability below).
//
// Versioning: a forecast uses this policy only if it was saved at or after the latest 'activated' decision recorded in
// model_release_decisions (model_version 'selection-policy'), and before any later 'deactivated' decision. Without a
// decision row, every surface keeps the previous policy, so released code changes no card until activation is approved.
// Old forecasts keep the policy of their own time: history is never re-selected. A failed decision lookup is an error,
// never "no activation": callers fail (and retry) rather than show or record a selection under the wrong policy.
import {scoreDistribution} from './temporal.mjs';
import {marketOptions, priceMarket} from './market-registry.mjs';
import {COMPOSITE, RESULT_FAMILY, priceResultFamily} from './composite.mjs';
import {formatChance} from '../chance.mjs';

export const SELECTION_POLICY = Object.freeze({football: 'most-likely-1', basketball: 'bball-most-likely-1', decisionModel: 'selection-policy'});
const SPORTS = ['football', 'basketball'];
export const POLICY_RANKING = 'Highest probability of winning (refunds and half results are not wins); ties: lower refund chance, then registry order';

// Lines added to the registry ladder for this policy: the 0.5 match and team lines (standard, settleable lines).
const ZERO_FIVE = ['both', 'home', 'away'].flatMap(side => ['over', 'under'].map(selection => ({market: 'total', side, line: 0.5, selection, label: `${side === 'both' ? 'Match' : side} ${selection} 0.5 goals`})));
export function footballCandidates() { return [...ZERO_FIVE, ...marketOptions()]; }

/**
 * Availability of every market category (documented; shown in match details and the policy note).
 * 'candidate': priced and ranked. 'unavailable': not ranked because of a genuine limitation, with its kind:
 *   'model'      no validated model for the market;
 *   'data'       the evidence needed to price or settle it is missing or unverified.
 * There is no 'product preference' exclusion: every priced, settleable line is a candidate.
 */
export const FOOTBALL_AVAILABILITY = Object.freeze([
  {market: 'Match result, double chance, draw no bet', status: 'candidate', note: 'Draw no bet: a draw refunds; ranked by its unconditional win chance.'},
  {market: 'Match and team goals over/under 0.5, 1.5, 2, 2.25, 2.5, 2.75, 3.5', status: 'candidate', note: 'Regulation time; whole and quarter lines can push or half-settle (not counted as wins).'},
  {market: 'Asian handicap -1.5 to +1.5 (home side), -1 three-way handicap', status: 'candidate', note: 'Whole and quarter lines can push or half-settle.'},
  {market: 'Both teams to score, clean sheet, win to nil, odd/even, exact goals 0-5, 2-3 goals, winning margin 1-3, correct score 0-3, result + BTTS, result + over 2.5', status: 'candidate'},
  {market: 'Half-time and second-half markets', status: 'unavailable', kind: 'model', note: 'No validated period model and no per-half settlement history.'},
  {market: 'Corners', status: 'unavailable', kind: 'model', note: 'Provisional count model in shadow only; not validated.'},
  {market: 'Cards and bookings', status: 'unavailable', kind: 'data', note: 'Card counting definition unverified (second yellows, straight reds, bench cards); estimates withheld.'},
  {market: 'Extra time, penalties, player markets', status: 'unavailable', kind: 'model', note: 'No model and no settlement history for these markets.'},
  {market: 'Lines beyond the priced ladder (e.g. goals 4.5+, handicap beyond 1.5)', status: 'unavailable', kind: 'model', note: 'Not priced by the current models; never invented.'},
]);
export const BASKETBALL_AVAILABILITY = Object.freeze([
  {market: 'Winner (incl. overtime)', status: 'candidate'},
  {market: 'Total points at the league line, team points at half the league line', status: 'candidate', note: 'Integer lines push.'},
  {market: 'Spreads ±3.5 and ±7.5', status: 'candidate'},
  {market: 'Quarter / half markets, player props', status: 'unavailable', kind: 'model', note: 'First-half estimates are shown as context only; no validated period settlement.'},
  {market: 'Games predicted before 3 Dec 2026 06:03 UTC', status: 'unavailable', kind: 'data', note: 'No market items were stored with these predictions; the winner estimate is shown instead.'},
]);

const order = new Map(footballCandidates().map((o, i) => [JSON.stringify(o), i]));
const byChance = (a, b) => b.probabilities.win - a.probabilities.win || (a.probabilities.push ?? 0) - (b.probabilities.push ?? 0) || (order.get(JSON.stringify(a.option)) ?? 0) - (order.get(JSON.stringify(b.option)) ?? 0);

/** Price and rank every candidate for one saved forecast. Pure; probabilities are the model's own. */
export function rankFootball(a) {
  if (!Array.isArray(a?.expectedGoals) || !Array.isArray(a?.probabilities)) return [];
  const cells = scoreDistribution(...a.expectedGoals), fromResult = o => a.modelVersion === COMPOSITE.model && RESULT_FAMILY.has(o.market);
  return footballCandidates().map(o => {
    const p = fromResult(o) ? priceResultFamily(a.probabilities, o) : priceMarket(cells, o);
    // Full precision: the model's own numbers are ranked, stored and served unrounded (display rounds, see chance.mjs).
    return {...o, option: o, probabilities: {win: p.win, loss: p.loss, push: p.push, halfWin: p['half-win'] ?? 0, halfLoss: p['half-loss'] ?? 0}};
  }).sort(byChance).map(x => { delete x.option; return x; });
}

/** Football decision under most-likely-1 (called through decideRecommendation for post-activation forecasts). */
export function mostLikelyFootball(f, a, base, {sample = null, rest = null, category = null} = {}) {
  const ranked = rankFootball(a);
  if (!ranked.length) return {...base, ruleVersion: SELECTION_POLICY.football, reason: 'No saved probabilities to compare.'};
  const [top, next] = ranked, pct = x => formatChance(x, 1);
  const limitations = [
    ...(sample != null && sample < 8 ? [`Early estimate: ${sample} earlier matches for the less-documented team.`] : []),
    ...(rest != null && rest > 90 ? ['A team has not played for more than 90 days.'] : []),
    ...(category ? [category] : []),
    ...(top.probabilities.push > 0 ? [`A refund (push) is possible: ${pct(top.probabilities.push)}; refunds are not wins.`] : []),
  ];
  return {...base, decision: 'Most likely selection', ruleVersion: SELECTION_POLICY.football, policy: {version: SELECTION_POLICY.football, ranking: POLICY_RANKING, candidates: ranked.length},
    primary: top, alternatives: ranked.slice(1, 6), sample, rank: top.probabilities.win * 10000,
    reason: `Ranked first by estimated chance of winning among ${ranked.length} supported options${next ? `; next: ${next.label} at ${pct(next.probabilities.win)}` : ''}. A possible selection, not a validated one.`,
    limitations, forecastId: a.archive?.selected?.id ?? null, reasons: a.explanations?.slice(0, 2) ?? [], createdAt: a.asOf ?? null, modelVersion: a.modelVersion,
    uncertainty: f.kickoffPrecision === 'date' ? 'Kickoff time unverified; this preview is excluded from tracked accuracy.' : 'Estimated chance from the saved model; calibration is measured per market on settled results.',
    note: 'Most likely possible selection from the saved pre-match forecast. Not betting advice; all selections can lose.'};
}

/** Basketball: most likely among the stored market items (frozen at prediction time). */
export function mostLikelyBasketball(items) {
  const c = (Array.isArray(items) ? items : []).filter(m => Number.isFinite(m.probability));
  if (!c.length) return {state: 'unavailable', reason: 'No priced markets for this game', rule: SELECTION_POLICY.basketball};
  const ranked = [...c].sort((a, b) => b.probability - a.probability || String(a.key).localeCompare(String(b.key)) || String(a.selection).localeCompare(String(b.selection)));
  const [top, next] = ranked;
  return {state: 'possible', rule: SELECTION_POLICY.basketball, pick: top, alternatives: ranked.slice(1, 5), ranking: POLICY_RANKING,
    reason: `Ranked first by estimated chance among ${ranked.length} supported options${next ? `; next: ${next.label} at ${formatChance(next.probability, 1)}` : ''}. A possible selection, not a validated one.`};
}

export class SelectionPolicyUnavailable extends Error {
  constructor(message, cause) { super(message); this.name = 'SelectionPolicyUnavailable'; this.cause = cause; }
}
// Last successful read per store. Decisions are append-only and stamped with the writer's clock, so a snapshot is
// trusted only for times at least SNAPSHOT_MARGIN before it was read (a row committed just after the read could carry
// an earlier timestamp).
const snapshots = new WeakMap(), SNAPSHOT_MARGIN = 5 * 60000;
const parseEvents = rows => rows.map(r => ({at: Number(r.created_at), state: r.state, ...(() => { try { return JSON.parse(r.payload); } catch { return {}; } })()}));
function resolver(events, {validUntil = Infinity, error = null} = {}) {
  return {events, validUntil, degraded: !!error, at(t) {
    if (!(Number(t) <= validUntil)) throw new SelectionPolicyUnavailable(`Selection-policy decisions could not be read for ${new Date(Number(t)).toISOString()}; nothing is selected under an assumed policy`, error);
    // Each sport has its own activation history; a row without a sport (none exist in production) applies to both.
    const cur = {football: null, basketball: null};
    for (const e of events) { if (e.at > t) break; for (const sp of e.sport ? [e.sport] : SPORTS) if (sp in cur) cur[sp] = e.state === 'activated' ? {version: e[sp] ?? e.version ?? SELECTION_POLICY[sp], at: e.at} : null; }
    return cur.football || cur.basketball ? {football: cur.football?.version ?? null, basketball: cur.basketball?.version ?? null, activatedAt: {football: cur.football?.at ?? null, basketball: cur.basketball?.at ?? null}} : null;
  }};
}

/** A resolver that answers nothing (every lookup throws): used when the decisions could not be read at all. */
export const unreadablePolicy = error => resolver([], {validUntil: -Infinity, error});

/**
 * Activation history (append-only decisions). Returns a resolver: time -> active policy versions or null (= previous
 * policy). A database error is never read as "no activation": with an earlier snapshot of this store the resolver
 * answers only for times that snapshot covers and throws SelectionPolicyUnavailable otherwise; without one it throws.
 */
export async function loadSelectionPolicy(s) {
  const at = s.now();
  let rows;
  try { rows = await s.all("SELECT created_at,state,payload FROM model_release_decisions WHERE model_version=? ORDER BY created_at", SELECTION_POLICY.decisionModel); }
  catch (e) {
    const snap = snapshots.get(s);
    if (!snap) throw new SelectionPolicyUnavailable('Selection-policy decisions could not be read', e);
    return resolver(snap.events, {validUntil: snap.readAt - SNAPSHOT_MARGIN, error: e});
  }
  const events = parseEvents(rows); snapshots.set(s, {events, readAt: at});
  return resolver(events);
}

/** Record an activation (owner-approved step only; scripts/azure/selection-policy.mjs). Append-only. */
export async function recordSelectionDecision(s, state, now = s.now(), note = '', sport = 'both') {
  if (sport === 'both') { for (const sp of SPORTS) await recordSelectionDecision(s, state, now, note, sp); return; }
  if (!SPORTS.includes(sport)) throw Error('sport must be football or basketball');
  if (!['activated', 'deactivated'].includes(state)) throw Error('state must be activated or deactivated');
  await s.run('INSERT INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES(?,?,?,?,?,?)', `${SELECTION_POLICY.decisionModel}:${sport}:${state}:${now}`, SELECTION_POLICY.decisionModel, null, now, state,
    JSON.stringify({sport, version: SELECTION_POLICY[sport], ranking: POLICY_RANKING, note}));
}
