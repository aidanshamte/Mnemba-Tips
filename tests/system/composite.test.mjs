// Composite public model sf1-pt2-1: 1X2 / double chance / draw no bet from stat-features-1, goal markets from
// poisson-temporal-2; separate qualification record for result-family picks; card fallback order; prospective guard.
import test from 'node:test';
import assert from 'node:assert/strict';
import {COMPOSITE, composeAnalysis, priceResultFamily, publicModels, compositeGuard, promoteComposite, RESULT_FAMILY} from '../../lib/football/composite.mjs';
import {GOAL_CAL} from '../../lib/football/goal-calibration.mjs';
import {qualificationKey, decideRecommendation} from '../../lib/football/recommendations.mjs';
import {marketOptions, priceMarket, settleMarket} from '../../lib/football/market-registry.mjs';
import {scoreDistribution} from '../../lib/football/temporal.mjs';
import {matchCards} from '../../lib/football/match-cards.mjs';
import {database, apiFixture} from '../football-db.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';

const calibrated = () => {
  const cells = scoreDistribution(1.6, 1.0), oneXTwo = [0, 0, 0];
  for (const c of cells) oneXTwo[c.home > c.away ? 0 : c.home === c.away ? 1 : 2] += c.probability;
  return {modelVersion: GOAL_CAL.model, expectedGoals: [1.6, 1.0], probabilities: oneXTwo, goalCalibration: {paramsId: 'goal-cal-1:t'}, explanations: ['x'],
    markets: {result: {home: oneXTwo[0], draw: oneXTwo[1], away: oneXTwo[2]}, btts: {yes: 0.5, no: 0.5}}};
};

test('composite takes 1X2 from stat-features-1 and keeps goal markets from poisson-temporal-2, with provenance', () => {
  const c = calibrated(), sf = {probabilities: [0.62, 0.22, 0.16], parameterId: 'stat-features-1:frozen'};
  const a = composeAnalysis(c, sf);
  assert.equal(a.modelVersion, COMPOSITE.model);
  assert.deepEqual(a.probabilities, [0.62, 0.22, 0.16]);
  assert.deepEqual(a.expectedGoals, c.expectedGoals, 'goal model unchanged');
  assert.deepEqual(a.markets.btts, c.markets.btts, 'goal markets unchanged');
  assert.ok(Math.abs(a.markets.doubleChance.homeOrDraw - 0.84) < 1e-12 && a.markets.drawNoBet.home.push === 0.22);
  assert.equal(a.composite.oneXTwo.model, 'stat-features-1'); assert.deepEqual(a.composite.goals.probabilities, c.probabilities);
  assert.equal(composeAnalysis({...c, modelVersion: 'poisson-temporal-1'}, sf), null, 'only built on the calibrated goal model');
  assert.equal(composeAnalysis(c, {probabilities: [0.5, 0.2, 0.2]}), null, 'probabilities must sum to one');
  assert.equal(composeAnalysis(c, null), null, 'no statistical forecast: no composite (poisson-temporal-2 serves)');
});

test('result-family pricing equals the market registry settlement for the same 1X2', () => {
  const cells = scoreDistribution(1.3, 1.2), p = [0, 0, 0];
  for (const c of cells) p[settleMarket({market: 'result', selection: 'home'}, c.home, c.away) === 'win' ? 0 : settleMarket({market: 'result', selection: 'draw'}, c.home, c.away) === 'win' ? 1 : 2] += c.probability;
  const opts = marketOptions().filter(o => RESULT_FAMILY.has(o.market)); assert.ok(opts.length >= 8);
  for (const o of opts) { const x = priceResultFamily(p, o), y = priceMarket(cells, o); for (const k of ['win', 'loss', 'push']) assert.ok(Math.abs(x[k] - y[k]) < 1e-9, `${o.market} ${o.selection} ${k}`); }
  assert.throws(() => priceResultFamily(p, {market: 'btts', selection: 'yes'}));
});

test('qualification: composite result picks keep their own record; its goal picks share poisson-temporal-2\'s', () => {
  const r = m => ({ruleVersion: 'matchday-preference-2', modelVersion: COMPOSITE.model, primary: m});
  assert.equal(qualificationKey(r({market: 'double-chance', selection: '1X'})), `matchday-preference-2@${COMPOSITE.model}|double-chance|1X|`);
  assert.equal(qualificationKey(r({market: 'total', selection: 'under', line: 2.5})), `matchday-preference-2@${GOAL_CAL.model}|total|under|2.5`);
  assert.equal(qualificationKey({...r({market: 'result', selection: 'home'}), modelVersion: GOAL_CAL.model}), `matchday-preference-2@${GOAL_CAL.model}|result|home|`);
  assert.equal(qualificationKey({...r({market: 'result', selection: 'home'}), modelVersion: 'poisson-temporal-1'}), 'matchday-preference-2|result|home|', 'earlier keys unchanged');
});

test('recommendations price result-family options from the composite 1X2, goal options from the goal grid', () => {
  const NOW = Date.parse('2026-09-10T12:00:00Z'), f = normalizeFixture('api-football', apiFixture(5200, 'NS', '2026-09-11T15:00:00Z', 11, 12));
  const base = {expectedGoals: [1.4, 1.1], factors: {home: {games: 20, restDays: 5}, away: {games: 20, restDays: 6}}, asOf: NOW - 60000, archive: {selected: {id: 'fc-1'}}};
  // The goal grid alone (neutral prior) supports nothing; the statistical 1X2 makes home-or-draw strong.
  const plain = decideRecommendation(f, {...base, probabilities: [0.4, 0.3, 0.3], modelVersion: GOAL_CAL.model}, NOW);
  const comp = decideRecommendation(f, {...base, probabilities: [0.55, 0.25, 0.20], modelVersion: COMPOSITE.model}, NOW);
  assert.equal(plain.primary, null, plain.reason);
  assert.ok(comp.primary && RESULT_FAMILY.has(comp.primary.market), JSON.stringify(comp.primary));
  if (comp.primary.market === 'double-chance' && comp.primary.selection === '1X') assert.ok(Math.abs(comp.primary.probabilities.win - 0.80) < 1e-9);
});

test('cards show the composite first, then poisson-temporal-2, then temporal-1', async () => {
  assert.deepEqual(publicModels(COMPOSITE.model), [COMPOSITE.model, GOAL_CAL.model, GOAL_CAL.base]);
  assert.deepEqual(publicModels(GOAL_CAL.model), [GOAL_CAL.model, GOAL_CAL.base]);
  const {store, sqlite} = database(); const now = Date.parse('2026-09-10T12:00:00Z'); store.now = () => now;
  try {
    await store.init(); const service = new IntelligenceService(store); await service.initialize();
    const fs = [5301, 5302].map(i => normalizeFixture('api-football', apiFixture(i, 'NS', '2026-09-11T15:00:00Z', i, i + 1000))); await service.saveFixtures(fs);
    const put = async (id, fx, m, pr) => store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', id, fx.id, m, now - 1000, fx.startsAt, now - 1000, 1, JSON.stringify({expectedGoals: [1.2, 1.1], probabilities: pr}), '[]');
    await put('a1', fs[0], 'poisson-temporal-1', [0.4, 0.3, 0.3]); await put('a2', fs[0], GOAL_CAL.model, [0.41, 0.3, 0.29]); await put('a3', fs[0], COMPOSITE.model, [0.5, 0.25, 0.25]);
    await put('b1', fs[1], 'poisson-temporal-1', [0.4, 0.3, 0.3]); await put('b2', fs[1], GOAL_CAL.model, [0.41, 0.3, 0.29]);
    const cards = await matchCards(store, fs, {primary: COMPOSITE.model});
    assert.equal(cards.get(fs[0].id).modelVersion, COMPOSITE.model);
    assert.equal(cards.get(fs[1].id).modelVersion, GOAL_CAL.model, 'no statistical forecast: calibrated goal model serves');
  } finally { sqlite.close(); }
});

test('promotion is recorded; the guard collects, then returns the public model to poisson-temporal-2 if the composite is worse', async () => {
  const {store, sqlite} = database(); let now = Date.parse('2026-09-20T12:00:00Z'); store.now = () => now;
  try {
    await store.init(); const service = new IntelligenceService(store); await service.initialize();
    assert.equal((await compositeGuard(store)).state, 'not-primary');
    assert.equal((await promoteComposite(store, {note: 'test'})).state, 'promoted');
    assert.equal((await store.one("SELECT model_version FROM model_runtime WHERE id='primary'")).model_version, COMPOSITE.model);
    assert.ok(await store.one("SELECT id FROM model_release_decisions WHERE state='promoted' AND model_version=?", COMPOSITE.model));
    const since = now, n = 160, fx = Array.from({length: n}, (_, i) => normalizeFixture('api-football', apiFixture(6000 + i, 'FT', new Date(since + (i + 1) * 864e5).toISOString())));
    await service.saveFixtures(fx);
    const pair = async (i, comp) => {
      const id = fx[i].id, t = since + 1000 + i, ko = fx[i].startsAt;
      for (const [k, m, pr] of [[`p${i}`, COMPOSITE.model, comp], [`q${i}`, GOAL_CAL.model, [0.36, 0.33, 0.31]]])
        await store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', k, id, m, t, ko, t, 1, JSON.stringify({expectedGoals: [1, 1], probabilities: pr}), '[]');
      await store.upsert('analysis_grades', {id: `p${i}`, fixture_id: id, result_known_at: ko + 7200e3, outcome: 1, payload: '{}'});
    };
    now += 1; for (let i = 0; i < 20; i++) await pair(i, [0.6, 0.1, 0.3]);
    const g1 = await compositeGuard(store); assert.equal(g1.state, 'collecting'); assert.equal(g1.matches, 20);
    for (let i = 20; i < n; i++) await pair(i, [0.6, 0.1, 0.3]);   // draws keep happening; the composite gave them 10%
    const g2 = await compositeGuard(store); assert.equal(g2.state, 'deteriorated', JSON.stringify(g2)); assert.ok(g2.ci95[0] > 0);
    assert.equal((await store.one("SELECT model_version FROM model_runtime WHERE id='primary'")).model_version, GOAL_CAL.model, 'returned to poisson-temporal-2');
    assert.ok(await store.one("SELECT id FROM model_release_decisions WHERE state='rolled-back' AND model_version=?", COMPOSITE.model));
    assert.equal((await compositeGuard(store)).state, 'not-primary', 'the guard acts once');
  } finally { sqlite.close(); }
});

test('after promotion, an upcoming match captured earlier gets a composite on the next scheduled run (not only the daily batch)', async () => {
  const {GOAL_CAL_CACHE} = await import('../../lib/football/goal-calibration.mjs');
  const {ModelLab} = await import('../../lib/football/model-lab.mjs');
  const {store, sqlite} = database(); let now = Date.parse('2026-09-20T06:00:00Z'); store.now = () => now;
  try {
    await store.init(); const service = new IntelligenceService(store); await service.initialize();
    await service.saveFixtures(Array.from({length: 40}, (_, i) => normalizeFixture('api-football', apiFixture(7000 + i, 'FT', `2026-09-${String(1 + (i % 18)).padStart(2, '0')}T12:00:00Z`))));
    await store.putCache(GOAL_CAL_CACHE, {a: 0.4, g: 0.55, c: 0.2, n: 900, paramsId: 'goal-cal-1:test', trainTo: now - 864e5, fittedAt: now}, 864e5 * 30);
    await store.upsert('model_runtime', {id: 'primary', model_version: GOAL_CAL.model, parameter_id: 'goal-cal-1:test', updated_at: now});
    const f = normalizeFixture('api-football', apiFixture(7100, 'NS', '2026-09-20T20:00:00Z')); await service.saveFixtures([f]);
    const lab = new ModelLab(service);
    await lab.update();   // morning batch: captured without stat-features-1 parameters (no composite possible yet)
    const versions = async () => (await store.all('SELECT model_version FROM analysis_forecasts WHERE fixture_id=?', f.id)).map(r => r.model_version);
    assert.ok((await versions()).includes(GOAL_CAL.model) && !(await versions()).includes(COMPOSITE.model), (await versions()).join());
    now += 3 * 3600e3;
    await store.run('INSERT INTO model_parameter_versions(id,model_version,trained_at,payload) VALUES(?,?,?,?)', 'stat-features-1:frozen', 'stat-features-1', now,
      JSON.stringify({K: 30, H: 60, temperature: 1, weights: [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0.2], [0, 0, 0, 0, 0, 0, 0, 0, 0, -0.5], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]]}));
    await promoteComposite(store, {note: 'test'});
    // Production: the 8-day forward batch is still running and its cursor has passed this match (it returns tomorrow).
    await store.run("UPDATE analysis_batches SET state='complete'");
    await store.upsert('analysis_batches', {id: 'b-running', window_start: Date.parse('2026-09-20T00:00:00Z'), window_end: now + 8 * 864e5, cursor_time: f.startsAt, cursor_id: f.id, state: 'running', updated_at: now});
    now += 3600e3; await lab.update();
    assert.ok((await versions()).includes(COMPOSITE.model), 'public-model refresh produced the composite: ' + (await versions()).join());
  } finally { sqlite.close(); }
});
