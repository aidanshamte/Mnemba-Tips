// SYNTHETIC TESTS (constructed forecasts and scores; no production data).
// Possible-selection policy most-likely-1 / bball-most-likely-1: every supported option reaches the comparison, no
// probability band, ranking by chance of winning (refunds are not wins), honest availability, settlement unchanged,
// versioning by forecast time (history and old reports never re-selected), both sports working.
import test from 'node:test';
import assert from 'node:assert/strict';
import {SELECTION_POLICY, rankFootball, footballCandidates, FOOTBALL_AVAILABILITY, BASKETBALL_AVAILABILITY, mostLikelyBasketball, loadSelectionPolicy, recordSelectionDecision, SelectionPolicyUnavailable} from '../../lib/football/selection-policy.mjs';
import {decideRecommendation, decideWithPolicy, experimentalReason, RULE_VERSION} from '../../lib/football/recommendations.mjs';
import {COMPOSITE} from '../../lib/football/composite.mjs';
import {settleFootballPick} from '../../lib/football/settlement.mjs';
import {settleBasketball, basketballMarkets, selectBasketball} from '../../lib/basketball/markets.mjs';
import {pickLabel} from '../../lib/football/pick-label.mjs';
import {marketOptions, settleMarket} from '../../lib/football/market-registry.mjs';
import {matchCards} from '../../lib/football/match-cards.mjs';
import {summariseShown} from '../../lib/football/shown-summary.mjs';
import {shownText} from '../../lib/football/digest-email.mjs';
import {database, apiFixture} from '../football-db.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';

const NOW = Date.parse('2026-09-10T12:00:00Z');
const f = normalizeFixture('api-football', apiFixture(6200, 'NS', '2026-09-11T15:00:00Z', 11, 12));
const forecast = (xg, pr, extra = {}) => ({expectedGoals: xg, probabilities: pr, factors: {home: {games: 20, restDays: 5}, away: {games: 20, restDays: 6}}, asOf: NOW - 60000, modelVersion: 'poisson-temporal-2', ...extra});
const always = {at: () => ({football: SELECTION_POLICY.football, basketball: SELECTION_POLICY.basketball, activatedAt: 0})};
const key = o => `${o.market}|${o.side ?? ''}|${o.line ?? ''}|${o.selection ?? ''}`;

test('Over 0.5 (match and team) and every priced registry line reach the comparison; no product-preference exclusion', () => {
  const c = footballCandidates().map(key);
  for (const k of ['total|both|0.5|over', 'total|home|0.5|over', 'total|away|0.5|under']) assert.ok(c.includes(k), k);
  for (const o of marketOptions()) assert.ok(c.includes(key(o)), `registry line ${key(o)} is a candidate`);
  for (const k of ['total|away|3.5|under', 'total|home|2|over', 'asian-handicap|home|-1|', 'asian-handicap|home|1.5|']) assert.ok(c.includes(k), k);
  const ranked = rankFootball(forecast([1.5, 1.2], [0.45, 0.27, 0.28]));
  assert.equal(ranked.length, c.length, 'every candidate is priced');
  assert.ok(ranked.some(o => key(o) === 'total|both|0.5|over'), 'Over 0.5 is priced and ranked');
  for (let i = 1; i < ranked.length; i++) assert.ok(ranked[i - 1].probabilities.win >= ranked[i].probabilities.win, 'sorted by chance of winning');
});

test('lines that were excluded before settle correctly: team totals on their own side, whole and quarter handicaps', () => {
  assert.equal(settleMarket({market: 'total', side: 'away', line: 3.5, selection: 'under'}, 4, 1), 'win', 'away team total uses away goals only');
  assert.equal(settleMarket({market: 'total', side: 'home', line: 2, selection: 'over'}, 2, 0), 'push');
  assert.equal(settleMarket({market: 'total', side: 'home', line: 2.25, selection: 'over'}, 2, 0), 'half-loss');
  assert.equal(settleMarket({market: 'asian-handicap', side: 'home', line: -1}, 2, 1), 'push');
  assert.equal(settleMarket({market: 'asian-handicap', side: 'home', line: -1.5}, 2, 1), 'loss');
  assert.equal(settleMarket({market: 'asian-handicap', side: 'home', line: -0.75}, 2, 1), 'half-win');
  assert.equal(settleMarket({market: 'asian-handicap', side: 'home', line: 1.5}, 0, 1), 'win');
});

test('an option above 85% is chosen by most-likely-1 but was discarded by the old 60-85% band; probabilities are not rewritten', () => {
  const a = forecast([2.6, 0.5], [0.78, 0.14, 0.08]);
  const old = decideRecommendation(f, a, NOW), now = decideRecommendation(f, a, NOW, always);
  assert.equal(old.ruleVersion, RULE_VERSION); assert.ok(!old.primary || old.primary.probabilities.win <= 0.85);
  assert.equal(now.ruleVersion, SELECTION_POLICY.football); assert.equal(now.decision, 'Most likely selection');
  assert.ok(now.primary.probabilities.win > 0.85, JSON.stringify(now.primary));
  const ranked = rankFootball(a);
  assert.deepEqual(key(now.primary), key(ranked[0]), 'displayed selection = first in the documented ranking');
  assert.equal(now.primary.probabilities.win, ranked[0].probabilities.win, 'no clamping or rescaling');
  assert.equal(now.alternatives.length, 5); assert.deepEqual(now.alternatives.map(key), ranked.slice(1, 6).map(key));
  assert.match(now.reason, /next: .* at \d+\.\d%/); assert.match(now.reason, /not a validated one/);
});

test('draw no bet is ranked by its unconditional win chance; the refund is shown, never counted as a win', () => {
  const a = forecast([1.4, 1.1], [0.5, 0.3, 0.2], {modelVersion: COMPOSITE.model});
  const dnb = rankFootball(a).find(o => o.market === 'draw-no-bet' && o.selection === 'home');
  assert.equal(dnb.probabilities.win, 0.5); assert.equal(dnb.probabilities.push, 0.3); assert.equal(dnb.probabilities.loss, 0.2);
  assert.match(pickLabel(dnb, f), /draw no bet: a draw refunds/);
  const r = settleFootballPick({market: 'draw-no-bet', selection: 'home'}, {...f, status: 'FT', homeScore: 1, awayScore: 1});
  assert.equal(r.settlement, 'push');
});

test('limitations are stated, not used to hide the estimate; the old gates still apply before activation', () => {
  const thin = forecast([1.6, 1.0], [0.5, 0.27, 0.23], {factors: {home: {games: 3, restDays: 120}, away: {games: 20, restDays: 5}}});
  const old = decideRecommendation(f, thin, NOW), now = decideRecommendation(f, thin, NOW, always);
  assert.equal(old.primary, null); assert.match(old.reason, /eight earlier matches/);
  assert.ok(now.primary); assert.ok(now.limitations.some(l => /Early estimate: 3/.test(l)) && now.limitations.some(l => /90 days/.test(l)));
  const started = decideRecommendation({...f, status: '1H'}, thin, NOW, always);
  assert.equal(started.primary, null, 'never selected after kickoff');
});

test('every market category has a status; anything not ranked has a genuine model or data limitation, never a preference', () => {
  for (const t of [FOOTBALL_AVAILABILITY, BASKETBALL_AVAILABILITY]) for (const r of t) {
    assert.ok(['candidate', 'unavailable'].includes(r.status), r.market);
    if (r.status === 'unavailable') { assert.ok(['model', 'data'].includes(r.kind), `${r.market} limitation kind`); assert.ok(r.note?.length > 10, `${r.market} has a reason`); }
  }
  assert.ok(FOOTBALL_AVAILABILITY.some(r => /Cards/.test(r.market) && r.kind === 'data' && /unverified/.test(r.note)), 'card definitions not treated as verified');
  assert.ok(FOOTBALL_AVAILABILITY.some(r => /Corners/.test(r.market) && r.status === 'unavailable'));
  assert.ok(BASKETBALL_AVAILABILITY.some(r => /±7.5/.test(r.market) && r.status === 'candidate'));
});

test('settlement: team totals use their own side; regulation score after extra time; quarter lines half-settle', () => {
  const ft = (h, a, x = {}) => ({...f, status: 'FT', homeScore: h, awayScore: a, ...x});
  assert.equal(settleFootballPick({market: 'total', side: 'away', line: 0.5, selection: 'over'}, ft(3, 0)).settlement, 'loss', 'away team total, not match total');
  assert.equal(settleFootballPick({market: 'total', side: 'both', line: 0.5, selection: 'over'}, ft(3, 0)).settlement, 'win');
  const aet = {...f, status: 'AET', homeScore: 2, awayScore: 1, regulationScore: {home: 1, away: 1}};
  assert.equal(settleFootballPick({market: 'total', side: 'both', line: 2.5, selection: 'over'}, aet).settlement, 'loss', 'extra-time goal excluded');
  assert.equal(settleFootballPick({market: 'total', side: 'both', line: 2.5, selection: 'over'}, {...aet, regulationScore: null}).settlement, 'unresolved');
  assert.equal(settleFootballPick({market: 'total', side: 'both', line: 2.25, selection: 'over'}, ft(1, 1)).settlement, 'half-loss');
  assert.equal(settleFootballPick({market: 'total', side: 'both', line: 2, selection: 'over'}, ft(1, 1)).settlement, 'push');
});

test('basketball: most likely among all stored items (±7.5 included); overtime counts; integer lines push', () => {
  const items = basketballMarkets({winner: {home: 0.62}, total: {expected: 224}, margin: {expected: 3}}, {totalSd: 18, marginSd: 12, teamSd: 11}, {total: 223.5, team: 111.5}, {home: 'A', away: 'B'});
  const sel = mostLikelyBasketball(items);
  assert.equal(sel.state, 'possible'); assert.equal(sel.rule, SELECTION_POLICY.basketball);
  assert.equal(sel.pick.probability, Math.max(...items.map(m => m.probability)), 'top of every stored item');
  assert.ok(items.some(m => m.key === 'spread7.5'), '±7.5 spreads are among the items');
  assert.equal(mostLikelyBasketball([]).state, 'unavailable');
  assert.equal(selectBasketball(items, null).state, 'not-qualifying', 'previous selector unchanged');
  assert.equal(settleBasketball({key: 'winner', selection: 'home'}, {homeScore: 120, awayScore: 118}), 'correct', 'final includes overtime');
  assert.equal(settleBasketball({key: 'total', selection: 'over', line: 224}, {homeScore: 112, awayScore: 112}), 'push');
  assert.equal(settleBasketball({key: 'spread3.5', selection: 'home', line: 3.5}, {homeScore: 100, awayScore: 103}), 'correct');
});

test('policy resolver: inert without a decision; applies only to forecasts saved inside an activated window', async () => {
  const {store, sqlite} = database(); store.now = () => NOW;
  try {
    await store.init();
    assert.equal((await loadSelectionPolicy(store)).at(NOW), null, 'no decision row: previous policy everywhere');
    await recordSelectionDecision(store, 'activated', 1000, 'test'); await recordSelectionDecision(store, 'deactivated', 2000, 'test'); await recordSelectionDecision(store, 'activated', 3000, 'test');
    const p = await loadSelectionPolicy(store);
    assert.equal(p.at(999), null); assert.equal(p.at(1500).football, SELECTION_POLICY.football); assert.equal(p.at(2500), null); assert.equal(p.at(3000).activatedAt.football, 3000);
    await assert.rejects(recordSelectionDecision(store, 'promoted', 4000));
  } finally { sqlite.close(); }
});

test('cards: a forecast saved before activation keeps its old pick; one saved after shows the most likely selection', async () => {
  const {store, sqlite} = database(); let now = Date.parse('2026-09-10T12:00:00Z'); store.now = () => now;
  try {
    await store.init(); const service = new IntelligenceService(store); await service.initialize();
    const fs = [6301, 6302].map(i => normalizeFixture('api-football', apiFixture(i, 'NS', '2026-09-11T15:00:00Z', i, i + 1000))); await service.saveFixtures(fs);
    const put = (id, fx, asOf) => store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', id, fx.id, 'poisson-temporal-1', asOf, fx.startsAt, asOf, 1,
      JSON.stringify({expectedGoals: [2.6, 0.5], probabilities: [0.78, 0.14, 0.08], factors: {home: {games: 20, restDays: 5}, away: {games: 20, restDays: 6}}}), '[]');
    await put('old', fs[0], now - 7200000);
    const opts = {decide: decideRecommendation, reasonFor: experimentalReason};
    const before = (await matchCards(store, fs.slice(0, 1), opts)).get(fs[0].id);
    assert.notEqual(before.pick.strength, 'most-likely');
    await recordSelectionDecision(store, 'activated', now - 3600000, 'test');
    await put('new', fs[1], now - 60000);
    const cards = await matchCards(store, fs, opts);
    assert.deepEqual(cards.get(fs[0].id).pick, before.pick, 'history is not re-selected');
    const c = cards.get(fs[1].id);
    assert.equal(c.pick.strength, 'most-likely'); assert.equal(c.pick.policy, SELECTION_POLICY.football); assert.ok(c.pick.probability > 0.85);
    assert.ok(c.pick.option?.market && 'side' in c.pick.option, 'full option kept for settlement');
    assert.match(c.validation, /^Possible selection \(not validated\)/);
    assert.ok(c.ranking?.alternatives?.length >= 1 && c.ranking.reason);
  } finally { sqlite.close(); }
});

test('reports: summaries without most-likely selections render exactly as before', () => {
  const r = (strength, outcome) => ({selection: 'x', tracked: true, card: 'tracked', strength, outcome}), rows = [r('preference', 'correct'), r('lean', 'incorrect')];
  const x = summariseShown(rows);
  assert.equal(x.mostLikely, 0);
  const text = shownText('football', x);
  assert.doesNotMatch(text.join('\n'), /most-likely selections/);
  const y = summariseShown([...rows, r('most-likely', 'correct')]);
  assert.match(shownText('football', y).join('\n'), /1 most-likely selections \(policy most-likely-1\)/);
});

// ---- Lookup failures cannot silently change the policy (synthetic store failures) ----
const failing = (store, {fail}) => { const all = store.all.bind(store); store.all = (sql, ...a) => fail() && /model_release_decisions/.test(sql) ? Promise.reject(Error('connection reset')) : all(sql, ...a); return store; };

test('a failed decision lookup is an error, not "no activation"; a snapshot answers only for times it covers', async () => {
  const {store, sqlite} = database(); let now = NOW, broken = false; store.now = () => now; failing(store, {fail: () => broken});
  try {
    await store.init();
    broken = true;
    await assert.rejects(loadSelectionPolicy(store), SelectionPolicyUnavailable, 'no snapshot: the load fails');
    broken = false; await recordSelectionDecision(store, 'activated', NOW - 3600000, 'test'); now = NOW + 600000;
    assert.equal((await loadSelectionPolicy(store)).at(NOW - 60000).football, SELECTION_POLICY.football, 'snapshot read 10 min after the forecast');
    broken = true; now = NOW + 3600000;
    const p = await loadSelectionPolicy(store);
    assert.ok(p.degraded);
    assert.equal(p.at(NOW - 60000).football, SELECTION_POLICY.football, 'recorded policy preserved for covered times');
    assert.equal(p.at(NOW - 7200000), null, 'before activation: previous policy, as recorded');
    assert.throws(() => p.at(NOW + 1800000), SelectionPolicyUnavailable, 'after the snapshot: unknown, not assumed');
    const a = forecast([2.6, 0.5], [0.78, 0.14, 0.08], {asOf: NOW + 1800000});
    const d = await decideWithPolicy(store, f, a, NOW + 1800000);
    assert.equal(d.primary, null); assert.equal(d.policyError, true); assert.equal(d.decision, 'Selection unavailable');
    assert.notEqual(d.ruleVersion, RULE_VERSION, 'not decided by the previous rule');
  } finally { sqlite.close(); }
});

test('cards and reports: an unreadable policy shows no selection (no lean fallback) and the report is not built', async () => {
  const {store, sqlite} = database(); const now = Date.parse('2026-09-10T12:00:00Z'); let broken = false; store.now = () => now; failing(store, {fail: () => broken});
  try {
    await store.init(); const service = new IntelligenceService(store); await service.initialize();
    const fs = [6401].map(i => normalizeFixture('api-football', apiFixture(i, 'NS', '2026-09-11T15:00:00Z', i, i + 1000))); await service.saveFixtures(fs);
    await recordSelectionDecision(store, 'activated', now - 3600000, 'test');
    await store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', 'fc', fs[0].id, 'poisson-temporal-1', now - 1800000, fs[0].startsAt, now - 1800000, 1,
      JSON.stringify({expectedGoals: [2.6, 0.5], probabilities: [0.78, 0.14, 0.08], factors: {home: {games: 20, restDays: 5}, away: {games: 20, restDays: 6}}}), '[]');
    const opts = {decide: decideRecommendation, reasonFor: experimentalReason};
    const ok = (await matchCards(store, fs, opts)).get(fs[0].id);
    assert.equal(ok.pick.strength, 'most-likely'); assert.equal(ok.pick.policy, SELECTION_POLICY.football);
    broken = true;
    const {matchCards: fresh} = await import('../../lib/football/match-cards.mjs?nocache');
    const {store: other, sqlite: sq2} = database(); other.now = () => now; failing(other, {fail: () => true});
    try {
      await other.init(); const svc = new IntelligenceService(other); await svc.initialize(); await svc.saveFixtures(fs);
      await other.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', 'fc', fs[0].id, 'poisson-temporal-1', now - 1800000, fs[0].startsAt, now - 1800000, 1,
        JSON.stringify({expectedGoals: [2.6, 0.5], probabilities: [0.78, 0.14, 0.08], factors: {home: {games: 20, restDays: 5}, away: {games: 20, restDays: 6}}}), '[]');
      const c = (await fresh(other, fs, opts)).get(fs[0].id);
      assert.equal(c.pick, null, 'no selection, and no lean fallback'); assert.match(c.selectionError, /could not be read/); assert.equal(c.validation, 'Selection unavailable');
      const {shownFootball} = await import('../../lib/football/shown-summary.mjs');
      await assert.rejects(shownFootball(svc, {start: now, end: now + 2 * 864e5}), SelectionPolicyUnavailable, 'report not built under an assumed policy');
    } finally { sq2.close(); }
    const cached = (await matchCards(store, fs, opts)).get(fs[0].id);
    assert.deepEqual(cached.pick, ok.pick, 'same store, forecast covered by the last snapshot: recorded selection preserved');
  } finally { sqlite.close(); }
});

// ---- Independent activation per sport; full precision; display never shows an uncertain chance as certain ----
test('football and basketball are activated and rolled back independently', async () => {
  const {store, sqlite} = database(); store.now = () => NOW;
  try {
    await store.init();
    await recordSelectionDecision(store, 'activated', 1000, 'football only', 'football');
    let p = await loadSelectionPolicy(store);
    assert.equal(p.at(1500).football, SELECTION_POLICY.football); assert.equal(p.at(1500).basketball, null, 'basketball unaffected');
    await recordSelectionDecision(store, 'activated', 2000, 'basketball', 'basketball');
    await recordSelectionDecision(store, 'deactivated', 3000, 'basketball rollback', 'basketball');
    p = await loadSelectionPolicy(store);
    assert.deepEqual([p.at(2500).football, p.at(2500).basketball], [SELECTION_POLICY.football, SELECTION_POLICY.basketball]);
    assert.equal(p.at(3500).basketball, null, 'basketball rolled back'); assert.equal(p.at(3500).football, SELECTION_POLICY.football, 'football still active');
    assert.equal(p.at(3500).activatedAt.football, 1000);
    await assert.rejects(recordSelectionDecision(store, 'activated', 4000, 'x', 'tennis'));
  } finally { sqlite.close(); }
});

test('full precision through ranking, cards and basketball markets; display never reads 100% or 0% for an uncertain chance', async () => {
  const {formatChance, strengthLabels} = await import('../../lib/chance.mjs');
  const {priceMarket} = await import('../../lib/football/market-registry.mjs'), {scoreDistribution} = await import('../../lib/football/temporal.mjs');
  const a = forecast([2.09, 0.15], [0.705, 0.201, 0.094]), top = rankFootball(a)[0];
  assert.ok(top.probabilities.win < 1 && top.probabilities.win > 0.9999, `unrounded: ${top.probabilities.win}`);
  assert.equal(top.probabilities.win, priceMarket(scoreDistribution(2.09, 0.15), top).win, 'the model value itself');
  assert.equal(formatChance(top.probabilities.win), '>99%'); assert.equal(formatChance(top.probabilities.win, 1), '>99.9%');
  assert.equal(formatChance(0.996), '>99%'); assert.equal(formatChance(0.994), '99%'); assert.equal(formatChance(1), '100%');
  assert.equal(formatChance(0.00001), '<1%'); assert.equal(formatChance(0), '0%'); assert.equal(formatChance(0.5, 1), '50.0%'); assert.equal(formatChance(null), '–');
  const d = decideRecommendation(f, a, NOW, always); assert.doesNotMatch(d.reason, /100\.0%/);
  const items = basketballMarkets({winner: {home: 0.6123456789}, total: {expected: 224}, margin: {expected: 3}}, {totalSd: 18, marginSd: 12, teamSd: 11}, {total: 223.5}, {home: 'A', away: 'B'});
  assert.equal(items.find(m => m.key === 'winner' && m.selection === 'home').probability, 0.6123456789, 'basketball stored unrounded');
  assert.deepEqual(strengthLabels('most-likely'), {kicker: 'Most likely selection', badge: 'Not validated'});
  assert.deepEqual(strengthLabels('preference'), {kicker: 'Model preference', badge: 'Not yet validated'});
  assert.equal(strengthLabels('lean').badge, 'Lean only'); assert.equal(strengthLabels('most-likely', true).badge, 'Qualifying pick');
});
