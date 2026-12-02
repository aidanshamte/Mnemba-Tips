// Learning cycle: trustworthy examples, weakness detection, reproducible candidate fit, chronological held-out
// evaluation, rejection of a weaker candidate, coherence, immutability of historical forecasts, scheduling.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {scoreDistribution} from '../../lib/football/temporal.mjs';
import {learningExamples, runLearningCycle, compare, candidateMarkets, candidateGrid, candidateProbabilities, detectWeaknesses, learningStage, LEARNING} from '../../lib/football/learning.mjs';
import {CRON_JOBS, BEST_EFFORT} from '../../lib/football/scheduled.mjs';

async function world(start) { const db = database(); let t = Date.parse(start); db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, {}); await service.initialize(); return {...db, service, set: x => { t = x; }, now: () => t}; }
const pois = (rnd, m) => { let k = 0, p = Math.exp(-m), c = p; const u = rnd(); while (u > c && k < 15) { k++; p *= m / k; c += p; } return k; };
const probs = xg => { const p = [0, 0, 0]; for (const c of scoreDistribution(...xg)) p[c.home > c.away ? 0 : c.home === c.away ? 1 : 2] += c.probability; return p; };

/** n graded matches where the TRUE scoring rate is `truth` x the stored expected goals (production overestimates goals when truth < 1). */
async function seed(w, n, truth, {startId = 50000, from = Date.parse('2026-08-01T12:00:00Z')} = {}) {
  let st = 99; const rnd = () => (st = (st * 16807) % 2147483647) / 2147483647, fx = [];
  for (let i = 0; i < n; i++) fx.push(normalizeFixture('api-football', apiFixture(startId + i, 'FT', new Date(from + i * 3600000).toISOString(), 1000 + (i % 60), 2000 + (i % 53))));
  await w.service.saveFixtures(fx);
  for (const [i, f] of fx.entries()) {
    const xg = [1.2 + (i % 7) * 0.12, 0.9 + (i % 5) * 0.1], h = pois(rnd, xg[0] * truth), a = pois(rnd, xg[1] * truth), o = h > a ? 0 : h === a ? 1 : 2, id = `lf-${f.id}`;
    await w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', id, f.id, 'poisson-temporal-1', f.startsAt - 3600000, f.startsAt, f.startsAt - 3600000, 1, JSON.stringify({expectedGoals: xg, probabilities: probs(xg), factors: {home: {games: 12}, away: {games: 12}}}), '{}');
    await w.store.run('INSERT INTO analysis_grades(id,fixture_id,result_known_at,outcome,payload) VALUES(?,?,?,?,?)', id, f.id, f.startsAt + 7200000, o, JSON.stringify({homeScore: h, awayScore: a, status: 'FT'}));
  }
  return fx;
}

test('examples: one per canonical match (latest pre-kickoff forecast), pending and post-kickoff records excluded', async () => {
  const w = await world('2026-11-01T00:00:00Z');
  try {
    const [f] = await seed(w, 1, 1);
    await w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', 'early', f.id, 'poisson-temporal-1', f.startsAt - 7200000, f.startsAt, f.startsAt - 7200000, 1, JSON.stringify({expectedGoals: [1, 1], probabilities: [0.4, 0.3, 0.3]}), '{}');
    await w.store.run("INSERT INTO analysis_grades(id,fixture_id,result_known_at,outcome,payload) VALUES('early',?,?,0,'{\"homeScore\":2,\"awayScore\":1}')", f.id, f.startsAt + 7200000);
    // In-play rows cannot enter analysis_forecasts at all (CHECK as_of<kickoff_at).
    const g = normalizeFixture('api-football', apiFixture(59999, 'FT', '2026-08-02T12:00:00Z', 3001, 3002)); await w.service.saveFixtures([g]);
    await w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', 'ungraded', g.id, 'poisson-temporal-1', g.startsAt - 3600000, g.startsAt, g.startsAt - 3600000, 1, JSON.stringify({expectedGoals: [1, 1], probabilities: [0.4, 0.3, 0.3]}), '{}');
    const ex = await learningExamples(w.store);
    assert.equal(ex.length, 1, 'one example per match; the unresolved match stays out'); assert.equal(ex[0].forecastId, `lf-${f.id}`, 'latest pre-kickoff forecast');
  } finally { w.sqlite.close(); }
});

test('learning cycle: detects a real goal-overestimation bias, fits a reproducible candidate that improves on later matches, rejects a weaker one; history untouched', async () => {
  const w = await world('2026-11-01T00:00:00Z');
  try {
    await seed(w, 1500, 0.75);
    const before = (await w.store.all('SELECT id,payload FROM analysis_forecasts ORDER BY id')).map(r => r.id + r.payload).join('|');
    const r = await runLearningCycle(w.store);
    assert.equal(r.state, 'trained');
    const goals = r.weaknesses.find(x => /total goals/.test(x.hypothesis)); assert.ok(goals.supported && goals.estimate > 0, 'overestimated goal totals are detected');
    assert.ok(r.params.a < 0.9 && r.params.b < 0.9, `candidate scales goals down: ${JSON.stringify(r.params)}`);
    assert.equal(r.split.trainTo < r.split.testFrom, true, 'chronological split');
    assert.equal(r.heldOut.verdict, 'improved', JSON.stringify(r.heldOut));
    assert.ok(r.ablations.goalScaleOnly.logLossDelta < 0, 'the goal-scale component alone helps');
    assert.ok(Math.abs(r.baselines.identityCheck) < 1e-4, 'identity parameters reproduce production');
    // A deliberately weaker candidate (goals inflated) is rejected on the same later matches.
    const ex = await learningExamples(w.store), test2 = ex.slice(Math.floor(ex.length * LEARNING.trainShare));
    assert.equal(compare(test2, candidateMarkets({a: 1.4, b: 1.4, rho: 0})).verdict, 'deteriorated');
    assert.equal((await w.store.all('SELECT id,payload FROM analysis_forecasts ORDER BY id')).map(x => x.id + x.payload).join('|'), before, 'historical forecasts are never rewritten');
    // Reproducible: the same data gives the same parameters and hash.
    const again = await runLearningCycle(w.store, {force: true});
    assert.deepEqual(again.params, r.params); assert.equal(again.paramHash, r.paramHash);
    // Not due again without 7 days or 150 new outcomes.
    assert.equal((await runLearningCycle(w.store)).state, 'not-due');
    assert.ok(await w.store.one("SELECT id FROM model_parameter_versions WHERE id=?", `${r.candidate}:params`));
  } finally { w.sqlite.close(); }
});

test('learning cycle: unbiased production is not "improved" by noise; insufficient data is reported', async () => {
  const w = await world('2026-11-01T00:00:00Z');
  try {
    await seed(w, 120, 1);
    assert.equal((await runLearningCycle(w.store)).state, 'insufficient-data');
    await seed(w, 600, 1, {startId: 60000, from: Date.parse('2026-08-20T12:00:00Z')});
    const r = await runLearningCycle(w.store);
    assert.notEqual(r.heldOut.verdict, 'improved', 'no improvement is claimed when production is already right');
    assert.ok(!r.weaknesses.find(x => /total goals/.test(x.hypothesis)).supported);
  } finally { w.sqlite.close(); }
});

test('candidate markets stay coherent; the stage is scheduled, best-effort and visitor-independent', async () => {
  for (const params of [{a: 0.8, b: 0.85, rho: -0.08}, {a: 1.2, b: 1.1, rho: 0.1}]) {
    const cells = candidateGrid([1.6, 1.1], params), total = cells.reduce((n, c) => n + c.probability, 0), over = l => cells.filter(c => c.home + c.away > l).reduce((n, c) => n + c.probability, 0);
    assert.ok(Math.abs(total - 1) < 1e-9); assert.ok(over(0.5) >= over(1.5) && over(1.5) >= over(2.5) && over(2.5) >= over(3.5));
    const p = candidateProbabilities([1.6, 1.1], params); assert.ok(Math.abs(p[0] + p[1] + p[2] - 1) < 1e-9);
  }
  assert.ok(CRON_JOBS['20 */3 * * *'].includes('learning') && BEST_EFFORT.has('learning'));
  assert.deepEqual(detectWeaknesses([]).filter(x => x.supported), []);
  const w = await world('2026-11-01T00:00:00Z');
  try { await seed(w, 500, 0.85); const r = await learningStage(w.service); assert.equal(r.cycle.heldOut ? 'trained' : r.cycle.state, 'trained'); assert.ok((await w.store.cache('learning:last'))?.data); } finally { w.sqlite.close(); }
});
