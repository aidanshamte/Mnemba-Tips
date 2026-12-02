// Basketball markets (bball-markets-1), all derived from ONE predictive distribution per game, so they stay coherent:
//   winner            full-game result INCLUDING overtime (basketball games cannot end level);
//   total over/under  full-game points INCLUDING overtime, at the trailing league-average line (x.5): a neutral
//                     reference line, never the model's own expectation (that would make every total a coin flip
//                     chosen to look confident);
//   team total        each team's full-game points (incl. overtime) at half the league line;
//   spread            home handicap at fixed lines (-7.5, -3.5, +3.5, +7.5); integer lines settle as a push on equality.
// Margin ~ Normal(mu, sdMargin), total ~ Normal(tau, sdTotal), team points ~ Normal(., sdTeam); over-probabilities
// therefore decrease monotonically with the line and complementary selections sum to 1.
// Qualification: a market type is offered only if, in the chronological replay of the current season (calibration from
// earlier seasons), it beat its running base rate on Brier score with a bootstrap 95% CI above zero over >=150 games.
// Selection (bball-selection-2): among qualified types, the selection whose probability most exceeds that selection's
// own historical base rate (edge >= 0.05, probability >= 0.60). Ranking by raw probability (bball-selection-1, never
// published) chose "home +7.5" in 107 of 156 games: an easy line with a high hit rate and no extra information.
// The policy is evaluated on the later half of the season with qualification and base rates from the earlier half.
export const BB_MARKETS = 'bball-markets-1';
export const BB_SELECTION = Object.freeze({version: 'bball-selection-2', minProbability: 0.6, minEdge: 0.05, minGames: 150});
export const SPREAD_LINES = [-7.5, -3.5, 3.5, 7.5];
const Phi = z => 0.5 * (1 + Math.tanh(0.7978845608 * (z + 0.044715 * z ** 3)));
const over = (mean, sd, line) => 1 - Phi((line - mean) / sd);

/** pred: {winner:{home}, margin:{expected}, total:{expected}}; sd: {marginSd,totalSd,teamSd}; lines: {total}. */
export function basketballMarkets(pred, sd, lines, names = {home: 'Home', away: 'Away'}) {
  if (!pred?.winner || !sd?.totalSd || !lines?.total) return [];
  const mu = pred.margin.expected, tau = pred.total.expected, pH = pred.winner.home, out = [];
  out.push({key: 'winner', selection: 'home', label: `${names.home} to win (incl. overtime)`, probability: pH}, {key: 'winner', selection: 'away', label: `${names.away} to win (incl. overtime)`, probability: 1 - pH});
  const pt = over(tau, sd.totalSd, lines.total);
  out.push({key: 'total', selection: 'over', line: lines.total, label: `Over ${lines.total} total points (incl. overtime)`, probability: pt}, {key: 'total', selection: 'under', line: lines.total, label: `Under ${lines.total} total points (incl. overtime)`, probability: 1 - pt});
  const team = Math.floor(lines.total / 2) + 0.5;
  for (const side of ['home', 'away']) { const m = (tau + (side === 'home' ? mu : -mu)) / 2, p = over(m, sd.teamSd ?? sd.totalSd / 1.6, team);
    out.push({key: `team-${side}`, selection: 'over', line: team, label: `${names[side]} over ${team} points`, probability: p}, {key: `team-${side}`, selection: 'under', line: team, label: `${names[side]} under ${team} points`, probability: 1 - p}); }
  for (const l of SPREAD_LINES) { const p = over(mu, sd.marginSd, -l);   // home covers handicap l when margin + l > 0
    out.push({key: `spread${l}`, selection: 'home', line: l, label: `${names.home} ${l > 0 ? '+' : ''}${l}`, probability: p}, {key: `spread${l}`, selection: 'away', line: -l, label: `${names.away} ${-l > 0 ? '+' : ''}${-l}`, probability: 1 - p}); }
  return out.map(m => ({...m, probability: Math.round(m.probability * 1e4) / 1e4, version: BB_MARKETS}));
}

/** Settle against the final (homeScore/awayScore include overtime). Integer lines push on equality. */
export function settleBasketball(m, g) {
  if (!Number.isInteger(g?.homeScore) || !Number.isInteger(g?.awayScore)) return 'pending';
  const h = g.homeScore, a = g.awayScore, cmp = (x, line) => x > line ? 1 : x < line ? -1 : 0;
  let c;
  if (m.key === 'winner') return (h > a) === (m.selection === 'home') ? 'correct' : 'incorrect';
  if (m.key === 'total') c = cmp(h + a, m.line);
  else if (m.key === 'team-home') c = cmp(h, m.line);
  else if (m.key === 'team-away') c = cmp(a, m.line);
  else if (m.key.startsWith('spread')) { c = cmp(m.selection === 'home' ? h - a + m.line : a - h + m.line, 0); return c === 0 ? 'push' : c > 0 ? 'correct' : 'incorrect'; }
  else return 'void';
  if (c === 0) return 'push';
  return (c > 0) === (m.selection === 'over') ? 'correct' : 'incorrect';
}

export function leagueTotalLine(totals) {
  const last = totals.slice(-300); return last.length >= 50 ? Math.round(last.reduce((a, b) => a + b, 0) / last.length) + 0.5 : null;
}

/** Strongest qualifying market for a game, or a reason. Never forces a winner pick. */
export function selectBasketball(markets, qualification) {
  // The policy itself must have passed its calibration gate on later games (policyGate); otherwise estimates only.
  if (qualification?.policyGate && !qualification.policyGate.passed) return {state: 'not-qualifying', reason: qualification.policyGate.reason, rule: BB_SELECTION.version};
  const ok = new Set(qualification?.qualified ?? []), base = qualification?.baseRates ?? {};
  const edge = m => { const b = base[m.key] ?? 0.5; return m.probability - (['home', 'over'].includes(m.selection) ? b : 1 - b); };
  const eligible = markets.filter(m => ok.has(m.key) && m.probability >= BB_SELECTION.minProbability && edge(m) >= BB_SELECTION.minEdge).map(m => ({...m, edge: Math.round(edge(m) * 1e4) / 1e4})).sort((a, b) => b.edge - a.edge);
  return eligible[0] ? {state: 'qualifying', pick: eligible[0], rule: BB_SELECTION.version} : {state: 'not-qualifying', reason: ok.size ? `No validated market is both ${Math.round(BB_SELECTION.minProbability * 100)}%+ and ${Math.round(BB_SELECTION.minEdge * 100)} points above its usual rate for this game` : 'No market type has passed chronological validation yet', rule: BB_SELECTION.version};
}

function bootstrap(d, seed = 17) { let st = seed; const rnd = () => (st = (st * 16807) % 2147483647) / 2147483647, m = []; for (let b = 0; b < 600; b++) { let t = 0; for (let i = 0; i < d.length; i++) t += d[Math.floor(rnd() * d.length)]; m.push(t / d.length); } m.sort((a, b) => a - b); return [m[15], m[584]]; }

/** Chronological replay of the current season: per-market skill, qualification, and the selection policy's record. */
export async function basketballMarketEvaluation(games) {
  const {replay, features, fitCalibration, predict} = await import('./model.mjs');
  const seasons = [...new Set(games.map(g => g.season))].sort(); if (seasons.length < 2) return {state: 'collecting'};
  const test = seasons.at(-1), train = []; replay(games.filter(g => g.season < test), (st, g) => { if (g.status === 'FT' && Number.isInteger(g.homeScore)) train.push({f: features(st, g), game: g}); });
  const cal = fitCalibration(train); if (!cal) return {state: 'collecting'};
  const sd = {marginSd: cal.marginSd, totalSd: cal.totalSd, teamSd: cal.coherent?.teamSd ?? cal.teamSd}, totals = [], rows = [];
  replay(games, (st, g) => {
    if (g.status !== 'FT' || !Number.isInteger(g.homeScore)) return;
    const line = leagueTotalLine(totals);
    if (g.season === test && line) { const p = predict(features(st, g), cal, 'probability'); if (p.state === 'ok') rows.push({g, markets: basketballMarkets(p, sd, {total: line})}); }
    totals.push(g.homeScore + g.awayScore);
  });
  const byKey = new Map(); for (const [i, r] of rows.entries()) for (const m of r.markets) { const res = settleBasketball(m, r.g); if (res === 'push' || res === 'pending') continue; (byKey.get(m.key + ':' + m.selection) ?? byKey.set(m.key + ':' + m.selection, []).get(m.key + ':' + m.selection)).push({i, p: m.probability, y: res === 'correct' ? 1 : 0}); }
  const judge = list => { if (list.length < BB_SELECTION.minGames) return {n: list.length, qualified: false}; let hits = 0; const d = list.map((x, j) => { const base = j ? hits / j : 0.5; hits += x.y; return (base - x.y) ** 2 - (x.p - x.y) ** 2; }); const ci = bootstrap(d), mean = d.reduce((a, b) => a + b, 0) / d.length;
    return {n: list.length, brierSkill: Math.round(mean * 1e4) / 1e4, ci95: ci.map(x => Math.round(x * 1e4) / 1e4), qualified: ci[0] > 0, hitRate: Math.round(list.reduce((n, x) => n + x.y, 0) / list.length * 1e3) / 1e3}; };
  // A market TYPE is judged on one side against its running base rate (complementary sides have identical Brier
  // scores), so a one-sided "always over" habit cannot qualify: it has no skill over the base rate.
  const types = [...new Set([...byKey.keys()].map(k => k.split(':')[0]))], perType = {}, qualifiedTypes = [];
  const baseRates = {}, earlyBase = {};
  for (const t of types) { const both = byKey.get(t + ':home') ?? byKey.get(t + ':over') ?? []; perType[t] = judge(both); baseRates[t] = perType[t].hitRate ?? 0.5; if (perType[t].qualified) qualifiedTypes.push(t); }
  // Selection policy: qualification from the earlier half, picks scored on the later half.
  const half = Math.floor(rows.length / 2), early = new Set(), keyed = new Map(); for (const [k, l] of byKey) keyed.set(k, l.filter(x => x.i < half));
  for (const t of types) { const both = keyed.get(t + ':home') ?? keyed.get(t + ':over') ?? [], j = judge(both); earlyBase[t] = both.length ? both.reduce((n, x) => n + x.y, 0) / both.length : 0.5; if (j.qualified) early.add(t); }
  const picks = rows.slice(half).map(r => ({r, sel: selectBasketball(r.markets, {qualified: [...early], baseRates: earlyBase})})).filter(x => x.sel.state === 'qualifying').map(x => ({p: x.sel.pick.probability, res: settleBasketball(x.sel.pick, x.r.g), key: x.sel.pick.key}));
  const dec = picks.filter(x => x.res === 'correct' || x.res === 'incorrect');
  // Pre-registered policy gate: >=100 decisive later-half picks and hit rate not below the mean stated probability by
  // more than 1.96 standard errors (otherwise the selection is overconfident: choosing the best-looking market biases it).
  const hit = dec.length ? dec.filter(x => x.res === 'correct').length / dec.length : null, stated = dec.length ? dec.reduce((n, x) => n + x.p, 0) / dec.length : null;
  const se = stated != null ? Math.sqrt(stated * (1 - stated) / dec.length) : null, passed = dec.length >= 100 && hit >= stated - 1.96 * se;
  const policyGate = {passed, rule: 'decisive >= 100 and hit rate >= stated - 1.96 SE (later half)', reason: passed ? 'Selection policy calibrated on later games' : dec.length < 100 ? `Selection policy not yet validated (${dec.length} of 100 later-half picks)` : `Selection policy overconfident on later games (${Math.round(hit * 100)}% correct vs ${Math.round(stated * 100)}% stated): estimates only`};
  return {state: 'evaluated', version: BB_MARKETS, selection: BB_SELECTION.version, testSeason: test, games: rows.length, sd, perType, qualified: qualifiedTypes, baseRates, policyGate,
    selectionPolicy: {laterHalfGames: rows.length - half, picks: picks.length, decisive: dec.length, pushes: picks.filter(x => x.res === 'push').length, hitRate: dec.length ? Math.round(dec.filter(x => x.res === 'correct').length / dec.length * 1e3) / 1e3 : null,
      meanStatedProbability: dec.length ? Math.round(dec.reduce((n, x) => n + x.p, 0) / dec.length * 1e3) / 1e3 : null, qualifiedFromEarlierHalf: [...early], byMarket: Object.fromEntries([...new Set(picks.map(x => x.key))].map(k => [k, picks.filter(x => x.key === k).length]))},
    note: 'Chronological: calibration from earlier seasons; each game predicted from results before it. Hit rate is compared with the stated probability to expose selection bias.'};
}
