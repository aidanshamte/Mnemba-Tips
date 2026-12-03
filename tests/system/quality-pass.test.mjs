// Honest qualification, identity safety, AI cohort integrity (PR #79 risks corrected).
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';
import {marketQualification, experimentalReason, possibleDuplicate, qualificationKey, MARKET_RULE, rankRecommendations} from '../../lib/football/recommendations.mjs';
import {aiShadowStage, aiShadowEvaluation, evaluateRecords, shadowOpenAIModel} from '../../lib/football/ai-shadow.mjs';

const NOW = Date.parse('2026-12-01T12:00:00Z');
async function world(env = {}, fetcher) { const db = database(); let t = NOW; db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, env, fetcher ? {fetcher, sleep: async () => {}} : {}); await service.initialize(); return {...db, service, set: x => { t = x; }}; }
const RULE = 'matchday-preference-2';
async function seed(w, specs) {
  const sel = [], grades = []; let i = 0;
  for (const {primary, n, wins} of specs) for (let k = 0; k < n; k++, i++) { sel.push({fixtureId: `f${i}`, canonicalId: `c${i}`, kickoff: NOW - 86400000 + i, recommendation: {primary, ruleVersion: RULE}}); grades.push([`f${i}`, k < wins ? 'win' : 'loss']); }
  await w.store.run('INSERT INTO recommendation_lists(id,scope_key,published_at,rule_version,payload) VALUES(?,?,?,?,?)', 'L1', 's', NOW - 2 * 86400000, RULE, JSON.stringify({selection: sel}));
  for (const [f, st] of grades) await w.store.run('INSERT INTO recommendation_grades(id,list_id,fixture_id,recorded_at,payload) VALUES(?,?,?,?,?)', `g-${f}`, 'L1', f, NOW, JSON.stringify({settlement: st}));
}

test('qualification states: no "validated"; separate by rule, market, selection and line; sample, lower bound and baseline all required', async () => {
  const w = await world();
  try {
    const over15 = {market: 'total', side: 'both', line: 1.5, selection: 'over', probabilities: {win: 0.78}}, under25 = {market: 'total', side: 'both', line: 2.5, selection: 'under', probabilities: {win: 0.6}}, dc = {market: 'double-chance', selection: '1X', probabilities: {win: 0.73}};
    // 120 over-1.5 at 85% observed but all stated 0.78: lower bound passes, yet a constant beats identical stated chances.
    await seed(w, [{primary: over15, n: 120, wins: 102}, {primary: under25, n: 60, wins: 40}, {primary: dc, n: 140, wins: 84}]);
    const q = await marketQualification(w.store);
    const k = o => qualificationKey({primary: o, ruleVersion: RULE});
    assert.equal(q[k(under25)].status, 'insufficient-sample'); assert.match(q[k(under25)].reason, /100 needed/);
    assert.equal(q[k(dc)].status, 'shortfall-or-uncertain');
    assert.equal(q[k(over15)].status, 'shortfall-or-uncertain', 'identical stated chances do not discriminate: no qualification');
    assert.ok(!JSON.stringify(q).includes('validated')); assert.equal(MARKET_RULE.version, 'market-qualification-3');
    assert.notEqual(k(over15), k({...over15, line: 2.5}), 'lines never pooled'); assert.notEqual(k(over15), qualificationKey({primary: over15, ruleVersion: 'other-rule'}), 'rule versions never pooled');
    assert.match(experimentalReason({}, {primary: over15, ruleVersion: RULE}, q), /^Not qualified/);
    assert.match(experimentalReason({}, {primary: over15, ruleVersion: RULE}, null), /unavailable/, 'fails closed');
    assert.match(experimentalReason({kickoffPrecision: 'date'}, {primary: over15, ruleVersion: RULE}, q), /Kickoff time unverified/);
  } finally { w.sqlite.close(); }
});

test('qualification -3: a calibrated, discriminating selection qualifies at 150 picks (the biased -2 test failed it); overconfidence never does', async () => {
  const w = await world();
  try {
    const hi = {market: 'double-chance', selection: 'X2', probabilities: {win: 0.9}}, lo = {...hi, probabilities: {win: 0.5}}, over = {market: 'total', side: 'both', line: 2.5, selection: 'over', probabilities: {win: 0.72}};
    await seed(w, [{primary: hi, n: 75, wins: 68}, {primary: lo, n: 75, wins: 37}, {primary: over, n: 150, wins: 92}]);
    const q = await marketQualification(w.store), k = o => qualificationKey({primary: o, ruleVersion: RULE});
    assert.equal(q[k(hi)].decisive, 150); assert.equal(q[k(hi)].status, 'meets-provisional-criteria', q[k(hi)].reason);
    assert.ok(q[k(hi)].wilsonLow < q[k(hi)].meanStated - 0.05, 'the old lower-bound test would have failed this calibrated selection');
    assert.equal(q[k(over)].status, 'shortfall-or-uncertain', 'observed 61% vs stated 72%: overconfident, not qualified');
  } finally { w.sqlite.close(); }
});

test('identity: names or nearby times never merge; adversarial look-alikes are not even flagged', () => {
  const f = (id, provider, h, a, t, comp = 'Primeira Liga', country = 'Portugal') => ({id, provider, home: {name: h}, away: {name: a}, startsAt: Date.parse(t), competition: {name: comp, country: {name: country}}});
  const T = '2026-11-30T15:30:00Z';
  assert.equal(possibleDuplicate(f('a', 'livescore', 'Casa Pia AC', 'Sporting Clube de Braga', T), f('b', 'fivedollar', 'Casa Pia', 'Braga', T)), true, 'flagged for review');
  assert.equal(possibleDuplicate(f('a', 'livescore', 'Benfica', 'Porto', T), f('b', 'fivedollar', 'Benfica Women', 'Porto Women', T)), false, "women's sides");
  assert.equal(possibleDuplicate(f('a', 'livescore', 'Benfica U21', 'Porto U21', T), f('b', 'fivedollar', 'Benfica', 'Porto', T)), false, 'age group');
  assert.equal(possibleDuplicate(f('a', 'livescore', 'Benfica B', 'Porto B', T), f('b', 'fivedollar', 'Benfica', 'Porto', T)), false, 'reserves');
  assert.equal(possibleDuplicate(f('a', 'livescore', 'Nacional', 'Olimpia', T, 'Primera', 'Uruguay'), f('b', 'fivedollar', 'Nacional', 'Olimpia', T, 'Primera', 'Paraguay')), false, 'different countries');
  assert.equal(possibleDuplicate(f('a', 'livescore', 'Porto', 'Benfica', T), f('b', 'fivedollar', 'Benfica', 'Porto', T)), false, 'reversed home/away orientation');
  assert.equal(possibleDuplicate(f('a', 'livescore', 'Casa Pia', 'Braga', T), f('b', 'fivedollar', 'Casa Pia', 'Braga', '2026-11-30T17:00:00Z')), false, '90 minutes apart');
  assert.equal(possibleDuplicate(f('a', 'livescore', 'Casa Pia', 'Braga', T), f('b', 'livescore', 'Casa Pia', 'Braga', T)), false, 'same provider: not a cross-provider copy');
  // Ranking merges only through canonical identity.
  const e = (id, canonicalId, h, a) => ({fixture: {id, canonicalId, home: {name: h}, away: {name: a}, startsAt: Date.parse(T)}, recommendation: {primary: {market: 'btts'}, rank: 1}});
  assert.equal(rankRecommendations([e('x1', 'c1', 'Casa Pia AC', 'Braga'), e('x2', 'c2', 'Casa Pia', 'Braga')]).length, 2, 'unlinked look-alikes stay separate');
  assert.equal(rankRecommendations([e('x1', 'c1', 'Casa Pia AC', 'Braga'), e('x2', 'c1', 'Casa Pia', 'Braga')]).length, 1, 'canonical link merges');
});

test('AI cohorts: requested vs served model kept apart; evaluation never pools served versions; versions recorded', async () => {
  const fetcher = async url => { if (String(url).includes('openai')) return Response.json({model: 'gpt-5.4-mini-2026-03-17', usage: {input_tokens: 600, output_tokens: 300}, output: [{type: 'message', content: [{type: 'output_text', text: JSON.stringify({abstain: false, abstain_reason: '', result: {home: 0.45, draw: 0.27, away: 0.28}, evidence: [], contradictions: [], missing: []})}]}]}); throw Error('unexpected'); };
  const env = {OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'sk-test', OPENAI_MODEL: 'gpt-4o-mini', AI_SHADOW_OPENAI_MODEL: 'gpt-5.4-mini', OPENAI_BUDGET_USD: '4.5', OPENAI_DAILY_BUDGET_USD: '0.5'};
  const w = await world(env, fetcher); w.set(Date.parse('2026-09-10T12:00:00Z'));
  try {
    await w.service.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(9100 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const fx = [[9201, '2026-09-11T12:00:00Z'], [9202, '2026-09-11T17:00:00Z']].map(([n, t]) => normalizeFixture('api-football', apiFixture(n, 'NS', t)));
    await w.service.saveFixtures(fx); for (const f of fx) assert.equal((await new ModelLab(w.service).capture(f)).forecasts, 2);
    const r = await aiShadowStage(w.service); assert.equal(r.packaged, 2); assert.equal(r.openai.ok, 2);
    const rows = await w.store.all("SELECT package_id,payload FROM ai_shadow_assessments WHERE provider='openai'");
    assert.equal(rows.length, 2, 'both assessments inserted');
    const p0 = JSON.parse(rows[0].payload);
    assert.equal(p0.requestedModel, 'gpt-5.4-mini'); assert.equal(p0.servedModel, 'gpt-5.4-mini-2026-03-17');
    assert.equal(p0.promptVersion, 'shadow-prompt-1'); assert.equal(p0.featureVersion, 'factpack-1'); assert.equal(p0.experimentVersion, 'ai-shadow-1'); assert.match(p0.evidenceHash, /^[0-9a-f]{64}$/);
    // Same package, a different SERVED version (a second, real package row): must not be pooled.
    const pkg = await w.store.one('SELECT * FROM ai_shadow_predictions WHERE id=?', rows[1].package_id);
    await w.store.run('INSERT INTO ai_shadow_predictions(id,fixture_id,kickoff_at,created_at,version,baseline_forecast_id,evidence_hash,payload) VALUES(?,?,?,?,?,?,?,?)', 'pkg-other', 'api-football:9999', pkg.kickoff_at, pkg.created_at, pkg.version, pkg.baseline_forecast_id, pkg.evidence_hash, pkg.payload).catch(e => assert.fail(`setup insert failed: ${e.message}`));
    await w.store.run('INSERT INTO ai_shadow_assessments(id,package_id,fixture_id,provider,created_at,payload) VALUES(?,?,?,?,?,?)', 'other', 'pkg-other', 'api-football:9999', 'openai', Date.parse('2026-09-10T12:05:00Z'), JSON.stringify({...p0, servedModel: 'gpt-5.4-mini-2026-09-01', model: 'gpt-5.4-mini-2026-09-01'}));
    assert.equal(Number((await w.store.one("SELECT COUNT(*) n FROM ai_shadow_assessments WHERE provider='openai'")).n), 3, 'setup row really inserted');
    const ev = await aiShadowEvaluation(w.store, {openaiModel: 'gpt-5.4-mini-2026-03-17'});
    assert.equal(ev.assessmentCounts['openai:requested=gpt-5.4-mini:served=gpt-5.4-mini-2026-03-17:ok'], 2);
    assert.equal(ev.assessmentCounts['openai:requested=gpt-5.4-mini:served=gpt-5.4-mini-2026-09-01:ok'], 1, 'a newer served version is a separate cohort');
    assert.equal(ev.pairedValid, 0, 'no Gemini responses: no paired predictions');
  } finally { w.sqlite.close(); }
});

test('unpriced models are refused; the calibration candidate is fitted on training data only', () => {
  assert.equal(shadowOpenAIModel({AI_SHADOW_OPENAI_MODEL: 'gpt-6.2-sol'}), null);
  let seed = 5; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const recs = Array.from({length: 900}, () => { const u = rnd(), o = u < 0.42 ? 0 : u < 0.7 ? 1 : 2; return {baseline: {probabilities: [0.7, 0.15, 0.15]}, outcome: o}; });
  const r = evaluateRecords(recs);
  assert.ok(r.variants.improvedStatistical.weights.temperature > 1); assert.ok(r.variants.improvedStatistical.test.logLoss < r.variants.baseline.test.logLoss);
});

test('an AI request is cancelled at the stage time box, not only checked before it starts', async () => {
  let aborted = false;
  const fetcher = (url, init) => new Promise((res, rej) => { init.signal.addEventListener('abort', () => { aborted = true; rej(Object.assign(new Error('aborted'), {name: 'AbortError'})); }); });
  const env = {OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'sk-test', OPENAI_MODEL: 'gpt-4o-mini', OPENAI_BUDGET_USD: '4.5', OPENAI_DAILY_BUDGET_USD: '0.5'};
  const w = await world(env, fetcher); const realNow = Date.now; w.set(Date.parse('2026-09-10T12:00:00Z'));
  try {
    await w.service.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(9300 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const f = normalizeFixture('api-football', apiFixture(9400, 'NS', '2026-09-11T12:00:00Z')); await w.service.saveFixtures([f]); await new ModelLab(w.service).capture(f);
    w.service.runDeadline = w.store.now() + 91500;   // leaves a 1.5 s time box
    const t0 = realNow(); const r = await aiShadowStage(w.service);
    assert.ok(aborted, 'request cancelled'); assert.ok(realNow() - t0 < 10000, 'returned within the box'); assert.equal(r.openai.error, 1);
  } finally { w.sqlite.close(); }
});

test('match page uses the same qualification: an unqualified pick is labelled experimental there too', async () => {
  const w = await world();
  try {
    w.set(Date.parse('2026-09-10T12:00:00Z'));
    await w.service.saveFixtures([1, 2, 3, 4, 5, 6, 7, 8, 9].map(i => normalizeFixture('api-football', apiFixture(9500 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const f = normalizeFixture('api-football', apiFixture(9600, 'NS', '2026-09-11T12:00:00Z')); await w.service.saveFixtures([f]);
    await w.store.putCache('market-qualification:market-qualification-3', {}, 864e5);
    const m = await w.service.read(new URLSearchParams({view: 'match', id: f.id}));
    if (m.recommendation?.primary) assert.match(m.recommendation.experimental, /no settled published picks|Kickoff/);
    else assert.ok(m.recommendation, 'abstention is allowed');
  } finally { w.sqlite.close(); }
});
