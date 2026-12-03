// Goal-level calibration (poisson-temporal-2): fitted from verified results, coherent markets, frozen temporal-1 kept
// beside it, separate qualification records, and an automatic return to temporal-1 if it proves worse prospectively.
import test from 'node:test';
import assert from 'node:assert/strict';
import {fitGoalCalibration, calibrateAnalysis, calibratedGoals, refreshGoalCalibration, GOAL_CAL, GOAL_CAL_CACHE} from '../../lib/football/goal-calibration.mjs';
import {qualificationKey, experimentalReason} from '../../lib/football/recommendations.mjs';
import {database, apiFixture} from '../football-db.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';

// Deterministic Poisson sampler.
let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pois = l => { let k = 0, p = Math.exp(-l), s = p; const u = rnd(); while (u > s && k < 20) { k++; p *= l / k; s += p; } return k; };

test('fit recovers known total slope and home-share shift; identity parameters change nothing', () => {
  const ex = []; for (let i = 0; i < 4000; i++) { const xg = [0.6 + 2 * rnd(), 0.5 + 1.8 * rnd()], truth = calibratedGoals(xg, {a: 0.45, g: 0.5, c: 0.25}); ex.push({xg, home: pois(truth[0]), away: pois(truth[1])}); }
  const p = fitGoalCalibration(ex);
  assert.ok(Math.abs(p.g - 0.5) < 0.08 && Math.abs(p.a - 0.45) < 0.1 && Math.abs(p.c - 0.25) < 0.06, JSON.stringify(p));
  assert.equal(fitGoalCalibration(ex.slice(0, GOAL_CAL.minExamples - 1)), null, 'too few verified results: no parameters');
  const id = calibratedGoals([1.7, 0.9], {a: 0, g: 1, c: 0}); assert.ok(Math.abs(id[0] - 1.7) < 1e-12 && Math.abs(id[1] - 0.9) < 1e-12);
  const a = calibrateAnalysis({expectedGoals: [2.4, 0.8], probabilities: [0.7, 0.2, 0.1], explanations: []}, {...p, paramsId: 'x', trainTo: 1});
  assert.equal(a.modelVersion, GOAL_CAL.model); assert.ok(Math.abs(a.probabilities.reduce((s, x) => s + x, 0) - 1) < 1e-9);
  assert.ok(a.expectedGoals[0] + a.expectedGoals[1] < 3.2, 'a wide production total is pulled toward the observed level');
  assert.deepEqual(a.goalCalibration.base.expectedGoals, [2.4, 0.8], 'the uncalibrated temporal-1 numbers are recorded');
});

test('calibrated picks keep a separate record; retrospective evidence is labelled, never qualification', () => {
  const rec = {ruleVersion: 'matchday-preference-2', modelVersion: GOAL_CAL.model, primary: {market: 'double-chance', selection: 'X2'}};
  assert.equal(qualificationKey(rec), `matchday-preference-2@${GOAL_CAL.model}|double-chance|X2|`);
  assert.equal(qualificationKey({...rec, modelVersion: 'poisson-temporal-1'}), 'matchday-preference-2|double-chance|X2|', 'earlier keys unchanged');
  const q = {'matchday-preference-2|double-chance|X2|': {status: 'shortfall-or-uncertain', decisive: 124, hitRate: 0.6, meanStated: 0.72, wilsonHigh: 0.68, brier: 0.2, constantBrier: 0.24}};
  Object.defineProperty(q, 'retrospective', {value: {'double-chance|X2|': {n: 192, hitRate: 0.7, stated: 0.7}}, enumerable: false});
  const why = experimentalReason({kickoffPrecision: 'instant'}, rec, q);
  assert.match(why, /^Not qualified yet: no settled published picks/); assert.match(why, /not published picks\): 70% correct vs 70% stated over 192/);
});

test('captures save temporal-2 beside frozen temporal-1; a significantly worse temporal-2 returns the primary to temporal-1', async () => {
  const {store, sqlite} = database(); let now = Date.parse('2026-09-20T12:00:00Z'); store.now = () => now;
  try {
    await store.init(); const service = new IntelligenceService(store); await service.initialize();
    await service.saveFixtures(Array.from({length: 40}, (_, i) => normalizeFixture('api-football', apiFixture(1200 + i, 'FT', `2026-09-${String(1 + (i % 18)).padStart(2, '0')}T12:00:00Z`))));
    await store.putCache(GOAL_CAL_CACHE, {a: 0.4, g: 0.55, c: 0.2, n: 900, paramsId: 'goal-cal-1:test', trainTo: now - 864e5, fittedAt: now}, 864e5);
    const f = normalizeFixture('api-football', apiFixture(1300, 'NS', '2026-09-21T12:00:00Z')); await service.saveFixtures([f]);
    const r = await new ModelLab(service).capture(f); assert.equal(r.state, 'captured', JSON.stringify(r));
    const rows = await store.all('SELECT model_version,payload FROM analysis_forecasts WHERE fixture_id=?', f.id), by = Object.fromEntries(rows.map(x => [x.model_version, JSON.parse(x.payload)]));
    assert.ok(by['poisson-temporal-1'] && by[GOAL_CAL.model], Object.keys(by).join());
    assert.deepEqual(by[GOAL_CAL.model].goalCalibration.base.expectedGoals, by['poisson-temporal-1'].expectedGoals);
    assert.equal(by[GOAL_CAL.model].goalCalibration.paramsId, 'goal-cal-1:test');
    // Guard: primary temporal-2 since `since`; 160 graded pairs where temporal-2 is badly wrong -> rolled back.
    const since = now; await store.upsert('model_runtime', {id: 'primary', model_version: GOAL_CAL.model, parameter_id: 'goal-cal-1:test', updated_at: since});
    const pairs = Array.from({length: 160}, (_, i) => normalizeFixture('api-football', apiFixture(3000 + i, 'FT', new Date(since + (i + 1) * 864e5).toISOString()))); await service.saveFixtures(pairs);
    for (let i = 0; i < 160; i++) {
      const id = pairs[i].id, t = since + 1000 + i, ko = pairs[i].startsAt, home = 0, away = 0;
      await store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', `b${i}`, id, 'poisson-temporal-1', t, ko, t, 1, JSON.stringify({expectedGoals: [0.9, 0.8], probabilities: [0.36, 0.33, 0.31]}), '[]');
      await store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', `c${i}`, id, GOAL_CAL.model, t, ko, t, 1, JSON.stringify({expectedGoals: [3.5, 3.2], probabilities: [0.4, 0.15, 0.45]}), '[]');
      await store.upsert('analysis_grades', {id: `b${i}`, fixture_id: id, result_known_at: ko + 7200e3, outcome: 1, payload: JSON.stringify({homeScore: home, awayScore: away})});
    }
    now += 7 * 3600e3; const g = await refreshGoalCalibration(store, {force: true});
    assert.equal(g.guard, 'deteriorated', JSON.stringify(g));
    assert.equal((await store.one("SELECT model_version FROM model_runtime WHERE id='primary'")).model_version, 'poisson-temporal-1', 'public primary returned to temporal-1');
    assert.ok(await store.one("SELECT id FROM model_release_decisions WHERE state='rolled-back'"), 'the rollback is recorded');
  } finally { sqlite.close(); }
});
