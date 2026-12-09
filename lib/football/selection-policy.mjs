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
// Extreme lines: options are taken only at the lines the existing models already price. Two line families are kept in
// match details but are not primary candidates, because measured on 1,500 stored forecasts (2026-12-09) they turn the
// choice into a near-certainty unrelated to the game: a team total line of 2 or more (team under 3.5 would be chosen in
// 87% of matches at a median 97%) and Asian handicaps of one goal or more. Basketball: spreads wider than 3.5 points
// (bball-selection-1 chose "home +7.5" in 107 of 156 games for the same reason).
//
// Versioning: a forecast uses this policy only if it was saved at or after the latest 'activated' decision recorded in
// model_release_decisions (model_version 'selection-policy'), and before any later 'deactivated' decision. Without a
// decision row, every surface keeps the previous policy, so released code changes no card until activation is approved.
// Old forecasts keep the policy of their own time: history is never re-selected.
import {scoreDistribution} from './temporal.mjs';
import {marketOptions, priceMarket} from './market-registry.mjs';
import {COMPOSITE, RESULT_FAMILY, priceResultFamily} from './composite.mjs';

export const SELECTION_POLICY = Object.freeze({football: 'most-likely-1', basketball: 'bball-most-likely-1', decisionModel: 'selection-policy'});
export const POLICY_RANKING = 'Highest probability of winning (refunds and half results are not wins); ties: lower refund chance, then registry order';

// Lines added to the registry ladder for this policy: the 0.5 match and team lines (standard, settleable lines).
const ZERO_FIVE = ['both', 'home', 'away'].flatMap(side => ['over', 'under'].map(selection => ({market: 'total', side, line: 0.5, selection, label: `${side === 'both' ? 'Match' : side} ${selection} 0.5 goals`})));
export const extremeLine = o => (o.market === 'total' && o.side !== 'both' && o.line >= 2) || (o.market === 'asian-handicap' && Math.abs(o.line) >= 1);
export function footballCandidates() { return [...ZERO_FIVE, ...marketOptions()].filter(o => !extremeLine(o)); }

/**
 * Availability of every market category (documented; shown in match details and the policy note).
 * 'candidate': priced and ranked; 'details-only': priced, not a primary candidate (reason); 'unavailable': no model or
 * no verified settlement definition (reason). Never a silent omission.
 */
export const FOOTBALL_AVAILABILITY = Object.freeze([
  {market: 'Match result, double chance, draw no bet', status: 'candidate', note: 'Draw no bet: a draw refunds; ranked by its unconditional win chance.'},
  {market: 'Match goals over/under 0.5, 1.5, 2, 2.25, 2.5, 2.75, 3.5', status: 'candidate', note: 'Regulation time; whole and quarter lines can push or half-settle (not counted as wins).'},
  {market: 'Team goals over/under 0.5 and 1.5', status: 'candidate'},
  {market: 'Team goals lines 2 and above', status: 'details-only', note: 'Near-certain unders unrelated to the game (measured: chosen in 87% of matches at a median 97%).'},
  {market: 'Both teams to score, clean sheet, win to nil, odd/even, exact goals, goal range, winning margin, correct score, result + BTTS, result + over 2.5, Asian handicap within one goal, -1 three-way handicap', status: 'candidate'},
  {market: 'Asian handicap of one goal or more', status: 'details-only', note: 'Extreme line.'},
  {market: 'Half-time and second-half markets', status: 'unavailable', note: 'No validated period model or per-half settlement history.'},
  {market: 'Corners', status: 'unavailable', note: 'Provisional count model only (shadow); not a selection candidate until validated.'},
  {market: 'Cards and bookings', status: 'unavailable', note: 'Card counting definition unverified (second yellows, straight reds, bench cards); estimates withheld.'},
  {market: 'Extra time, penalties, player markets', status: 'unavailable', note: 'No model and no settlement history for these markets.'},
]);
export const BASKETBALL_AVAILABILITY = Object.freeze([
  {market: 'Winner (incl. overtime)', status: 'candidate'},
  {market: 'Total points at the league line, team points at half the league line', status: 'candidate'},
  {market: 'Spreads ±3.5', status: 'candidate'},
  {market: 'Spreads ±7.5', status: 'details-only', note: 'Extreme line (bball-selection-1 chose home +7.5 in 107 of 156 games).'},
  {market: 'Quarter / half markets, player props', status: 'unavailable', note: 'First-half estimates are shown as context only; no validated period settlement.'},
]);

const order = new Map(footballCandidates().map((o, i) => [JSON.stringify(o), i]));
const byChance = (a, b) => b.probabilities.win - a.probabilities.win || (a.probabilities.push ?? 0) - (b.probabilities.push ?? 0) || (order.get(JSON.stringify(a.option)) ?? 0) - (order.get(JSON.stringify(b.option)) ?? 0);

/** Price and rank every candidate for one saved forecast. Pure; probabilities are the model's own. */
export function rankFootball(a) {
  if (!Array.isArray(a?.expectedGoals) || !Array.isArray(a?.probabilities)) return [];
  const cells = scoreDistribution(...a.expectedGoals), fromResult = o => a.modelVersion === COMPOSITE.model && RESULT_FAMILY.has(o.market);
  return footballCandidates().map(o => {
    const p = fromResult(o) ? priceResultFamily(a.probabilities, o) : priceMarket(cells, o);
    const r = x => Math.round(x * 10000) / 10000;
    return {...o, option: o, probabilities: {win: r(p.win), loss: r(p.loss), push: r(p.push), halfWin: r(p['half-win'] ?? 0), halfLoss: r(p['half-loss'] ?? 0)}};
  }).sort(byChance).map(x => { delete x.option; return x; });
}

/** Football decision under most-likely-1 (called through decideRecommendation for post-activation forecasts). */
export function mostLikelyFootball(f, a, base, {sample = null, rest = null, category = null} = {}) {
  const ranked = rankFootball(a);
  if (!ranked.length) return {...base, ruleVersion: SELECTION_POLICY.football, reason: 'No saved probabilities to compare.'};
  const [top, next] = ranked, pct = x => `${(x * 100).toFixed(1)}%`;
  const limitations = [
    ...(sample != null && sample < 8 ? [`Early estimate: ${sample} earlier matches for the less-documented team.`] : []),
    ...(rest != null && rest > 90 ? ['A team has not played for more than 90 days.'] : []),
    ...(category ? [category] : []),
    ...(top.probabilities.push > 0 ? [`A refund (push) is possible: ${pct(top.probabilities.push)}; refunds are not wins.`] : []),
  ];
  return {...base, decision: 'Most likely selection', ruleVersion: SELECTION_POLICY.football, policy: {version: SELECTION_POLICY.football, ranking: POLICY_RANKING, candidates: ranked.length},
    primary: top, alternatives: ranked.slice(1, 6), sample, rank: Math.round(top.probabilities.win * 10000),
    reason: `Ranked first by estimated chance of winning among ${ranked.length} supported options${next ? `; next: ${next.label} at ${pct(next.probabilities.win)}` : ''}. A possible selection, not a validated one.`,
    limitations, forecastId: a.archive?.selected?.id ?? null, reasons: a.explanations?.slice(0, 2) ?? [], createdAt: a.asOf ?? null, modelVersion: a.modelVersion,
    uncertainty: f.kickoffPrecision === 'date' ? 'Kickoff time unverified; this preview is excluded from tracked accuracy.' : 'Estimated chance from the saved model; calibration is measured per market on settled results.',
    note: 'Most likely possible selection from the saved pre-match forecast. Not betting advice; all selections can lose.'};
}

/** Basketball: most likely among stored market items (frozen at prediction time), excluding extreme spreads. */
export function mostLikelyBasketball(items) {
  const c = (items ?? []).filter(m => Number.isFinite(m.probability) && !(m.key?.startsWith('spread') && Math.abs(m.line) > 3.5));
  if (!c.length) return {state: 'unavailable', reason: 'No priced markets for this game', rule: SELECTION_POLICY.basketball};
  const ranked = [...c].sort((a, b) => b.probability - a.probability || String(a.key).localeCompare(String(b.key)) || String(a.selection).localeCompare(String(b.selection)));
  const [top, next] = ranked;
  return {state: 'possible', rule: SELECTION_POLICY.basketball, pick: top, alternatives: ranked.slice(1, 5), ranking: POLICY_RANKING,
    reason: `Ranked first by estimated chance among ${ranked.length} supported options${next ? `; next: ${next.label} at ${(next.probability * 100).toFixed(1)}%` : ''}. A possible selection, not a validated one.`};
}

/** Activation history (append-only decisions). Returns a resolver: time -> active policy versions or null. */
export async function loadSelectionPolicy(s) {
  const rows = await s.all("SELECT created_at,state,payload FROM model_release_decisions WHERE model_version=? ORDER BY created_at", SELECTION_POLICY.decisionModel).catch(() => []);
  const events = rows.map(r => ({at: Number(r.created_at), state: r.state, ...(() => { try { return JSON.parse(r.payload); } catch { return {}; } })()}));
  return {events, at(t) { let cur = null; for (const e of events) { if (e.at > t) break; cur = e.state === 'activated' ? {football: e.football ?? SELECTION_POLICY.football, basketball: e.basketball ?? SELECTION_POLICY.basketball, activatedAt: e.at} : null; } return cur; }};
}

/** Record an activation (owner-approved step only; scripts/azure/selection-policy.mjs). Append-only. */
export async function recordSelectionDecision(s, state, now = s.now(), note = '') {
  if (!['activated', 'deactivated'].includes(state)) throw Error('state must be activated or deactivated');
  await s.run('INSERT INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES(?,?,?,?,?,?)', `${SELECTION_POLICY.decisionModel}:${state}:${now}`, SELECTION_POLICY.decisionModel, null, now, state,
    JSON.stringify({football: SELECTION_POLICY.football, basketball: SELECTION_POLICY.basketball, ranking: POLICY_RANKING, note}));
}
