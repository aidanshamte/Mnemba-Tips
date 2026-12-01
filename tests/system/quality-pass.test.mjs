// Quality pass: market validation gates Top picks, untrackable picks are experimental, provider duplicates merge,
// AI cohorts never pool model versions, Gemini back-off is honoured, unpriced models are refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';
import {marketValidation, experimentalReason, sameMatch, MARKET_RULE} from '../../lib/football/recommendations.mjs';
import {aiShadowStage, aiShadowEvaluation, evaluateRecords, shadowOpenAIModel} from '../../lib/football/ai-shadow.mjs';

const NOW = Date.parse('2026-12-01T12:00:00Z');
async function world(env = {}, fetcher) { const db = database(); let t = NOW; db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, env, fetcher ? {fetcher, sleep: async () => {}} : {}); await service.initialize(); return {...db, service, set: x => { t = x; }}; }

test('market validation: >= 50 decisive and no shortfall beyond 2 SE validates; otherwise experimental (fail closed)', async () => {
  const w = await world();
  try {
    const sel = [], grades = [];
    for (let i = 0; i < 140; i++) { const market = i < 70 ? {market: 'total', side: 'both', line: 1.5, selection: 'over', probabilities: {win: 0.78}} : {market: 'double-chance', selection: '1X', probabilities: {win: 0.73}};
      sel.push({fixtureId: `f${i}`, canonicalId: `c${i}`, kickoff: NOW - 86400000 + i, recommendation: {primary: market}});
      grades.push([`f${i}`, i < 70 ? (i % 5 === 0 ? 'loss' : 'win') : (i % 3 === 0 ? 'loss' : i % 2 ? 'win' : 'loss')]); }
    await w.store.run('INSERT INTO recommendation_lists(id,scope_key,published_at,rule_version,payload) VALUES(?,?,?,?,?)', 'L1', 's', NOW - 2 * 86400000, 'matchday-preference-2', JSON.stringify({selection: sel}));
    for (const [f, st] of grades) await w.store.run('INSERT INTO recommendation_grades(id,list_id,fixture_id,recorded_at,payload) VALUES(?,?,?,?,?)', `g-${f}`, 'L1', f, NOW, JSON.stringify({settlement: st}));
    const v = await marketValidation(w.store);
    assert.equal(v['total 1.5'].status, 'validated', JSON.stringify(v['total 1.5']));
    assert.equal(v['double-chance'].status, 'experimental'); assert.match(v['double-chance'].reason, /standard errors short/);
    assert.equal(MARKET_RULE.minDecisive, 50);
    const f = {kickoffPrecision: 'exact'};
    assert.equal(experimentalReason(f, {primary: {market: 'total', line: 1.5}}, v), null);
    assert.match(experimentalReason(f, {primary: {market: 'btts'}}, v), /No settled record/);
    assert.match(experimentalReason(f, {primary: {market: 'total', line: 1.5}}, null), /unavailable/, 'no validation data: experimental');
    assert.match(experimentalReason({kickoffPrecision: 'date'}, {primary: {market: 'total', line: 1.5}}, v), /Kickoff time unverified/);
  } finally { w.sqlite.close(); }
});

test('matchday: experimental picks stay out of Top picks and the count, but are published flagged for grading', async () => {
  const w = await world();
  try {
    const fx = [0, 1, 2].map(i => normalizeFixture('api-football', apiFixture(6600 + i, 'NS', `2026-12-01T${15 + i}:00:00Z`, 400 + i, 500 + i)));
    await w.service.saveFixtures(fx);
    const rec = market => ({state: 'full', recommendation: {primary: market, alternatives: [], rank: 10, ruleVersion: 'matchday-preference-2'}});
    await w.store.putCache(`analysis:${fx[0].id}`, rec({market: 'total', side: 'both', line: 1.5, selection: 'over', probabilities: {win: 0.78}}), 864e5);
    await w.store.putCache(`analysis:${fx[1].id}`, rec({market: 'double-chance', selection: '1X', probabilities: {win: 0.74}}), 864e5);
    await w.store.putCache(`analysis:${fx[2].id}`, rec({market: 'btts', selection: 'yes', probabilities: {win: 0.66}}), 864e5);
    await w.store.putCache('market-validation', {'total 1.5': {status: 'validated', decisive: 60}, 'double-chance': {status: 'experimental', decisive: 139, reason: 'observed 65% vs stated 73%'}}, 864e5);
    const md = await w.service.read(new URLSearchParams({view: 'matchday', from: '2026-12-01', to: '2026-12-01', timezone: 'UTC'}));
    assert.deepEqual(md.picks.map(p => p.fixture.id), [fx[0].id]); assert.equal(md.picksTotal, 1);
    assert.deepEqual(md.experimental.map(p => p.fixture.id).sort(), [fx[1].id, fx[2].id].sort());
    const sel = JSON.parse((await w.store.one('SELECT payload FROM recommendation_lists')).payload).selection;
    assert.equal(sel.length, 3); assert.equal(sel.filter(e => e.experimental).length, 2, 'experimental picks are still recorded before kickoff');
  } finally { w.sqlite.close(); }
});

test('provider duplicates of one match are recognised; different matches are not', () => {
  const f = (h, a, t) => ({home: {name: h}, away: {name: a}, startsAt: Date.parse(t)});
  assert.equal(sameMatch(f('Casa Pia AC', 'Sporting Clube de Braga', '2026-11-30T15:30:00Z'), f('Casa Pia', 'Braga', '2026-11-30T15:30:00Z')), true);
  assert.equal(sameMatch(f('Sport Lisboa e Benfica', 'FC Famalicão', '2026-11-30T20:15:00Z'), f('Benfica', 'Famalicao', '2026-11-30T20:15:00Z')), true);
  assert.equal(sameMatch(f('Manchester United', 'Arsenal', '2026-11-30T15:00:00Z'), f('Manchester City', 'Chelsea', '2026-11-30T15:00:00Z')), false);
  assert.equal(sameMatch(f('Casa Pia', 'Braga', '2026-11-30T15:30:00Z'), f('Casa Pia', 'Braga', '2026-12-07T15:30:00Z')), false, 'a week apart is another match');
});

test('AI cohorts: an unpriced model is refused; the improved statistical variant is fitted on training data only', () => {
  assert.equal(shadowOpenAIModel({AI_SHADOW_OPENAI_MODEL: 'gpt-6.2-sol'}), null, 'no official price recorded: fail closed');
  assert.equal(shadowOpenAIModel({AI_SHADOW_OPENAI_MODEL: 'gpt-5.4-mini'}), 'gpt-5.4-mini');
  let seed = 5; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const recs = Array.from({length: 900}, () => { const u = rnd(), o = u < 0.42 ? 0 : u < 0.7 ? 1 : 2; return {baseline: {probabilities: [0.7, 0.15, 0.15]}, outcome: o}; });
  const r = evaluateRecords(recs);
  assert.ok(r.variants.improvedStatistical.weights.temperature > 1, 'overconfident baseline gets softened');
  assert.ok(r.variants.improvedStatistical.test.logLoss < r.variants.baseline.test.logLoss);
});

test('evaluation never pools model versions; Gemini back-off is honoured across runs', async () => {
  let gem = 0; const fetcher = async url => { if (String(url).includes('generativelanguage')) { gem++; return new Response(JSON.stringify({error: {code: 429, details: [{retryDelay: '120s'}]}}), {status: 429, headers: {'content-type': 'application/json'}}); } throw Error('unexpected'); };
  const env = {GEMINI_ENABLED: 'true', GEMINI_API_KEY: 'g', GEMINI_MODEL: 'gemini-3.6-flash', GEMINI_PAID_USAGE_ALLOWED: 'false'};
  const w = await world(env, fetcher); w.set(Date.parse('2026-09-10T12:00:00Z'));
  try {
    await w.service.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(8800 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const f = normalizeFixture('api-football', apiFixture(8900, 'NS', '2026-09-11T12:00:00Z')); await w.service.saveFixtures([f]); await new ModelLab(w.service).capture(f);
    await aiShadowStage(w.service); assert.equal(gem, 1);
    await aiShadowStage(w.service); assert.equal(gem, 1, 'within Retry-After: no request');
    w.set(Date.parse('2026-09-10T12:03:00Z')); await aiShadowStage(w.service); assert.equal(gem, 2, 'after the delay: retried');
    // Two OpenAI cohorts on the same package: the evaluation counts each model separately.
    const pkg = await w.store.one('SELECT id,fixture_id FROM ai_shadow_predictions');
    for (const [i, m] of [['a', 'gpt-4o-mini'], ['b', 'gpt-5.4-mini']]) await w.store.run('INSERT INTO ai_shadow_assessments(id,package_id,fixture_id,provider,created_at,payload) VALUES(?,?,?,?,?,?)', i, pkg.id + i, pkg.fixture_id, 'openai', Date.parse('2026-09-10T12:04:00Z'), JSON.stringify({status: 'ok', requestedModel: m, model: m, probabilities: [0.5, 0.25, 0.25]})).catch(() => {});
    const ev = await aiShadowEvaluation(w.store, {openaiModel: 'gpt-5.4-mini'});
    assert.equal(ev.cohort.openaiModel, 'gpt-5.4-mini'); assert.equal(ev.pairedValid, 0, 'missing or failed responses are not paired predictions');
  } finally { w.sqlite.close(); }
});
