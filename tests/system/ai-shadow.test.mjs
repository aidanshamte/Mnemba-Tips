// Prospective AI shadow experiment: independent, validated, immutable pre-kickoff assessments, budget-bounded,
// evaluated chronologically against pre-registered requirements. Production probabilities are untouched.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';
import {validateAssessment, aiShadowStage, evaluateRecords, pool, PROMOTION} from '../../lib/football/ai-shadow.mjs';
import {spent} from '../../lib/football/openai-research.mjs';

const facts = [{id: 'home', label: 'Home team', value: 'A'}, {id: 'away', label: 'Away team', value: 'B'}, {id: 'home_wins', label: 'A wins', value: 4}];
const answer = (h, d, a, extra = {}) => JSON.stringify({abstain: false, abstain_reason: '', result: {home: h, draw: d, away: a}, evidence: [{fact_ids: ['home_wins'], favours: 'home', note: 'form'}], contradictions: [], missing: ['lineups'], ...extra});

test('validation: probabilities normalised; impossible values, bad sums, malformed output and fabricated sources rejected', () => {
  const ok = validateAssessment(answer(0.5, 0.25, 0.26), facts); assert.ok(!ok.error); assert.ok(Math.abs(ok.probabilities.reduce((a, b) => a + b, 0) - 1) < 1e-9);
  assert.match(validateAssessment(answer(0.99, 0.005, 0.005), facts).error, /extreme/);
  assert.match(validateAssessment(answer(0.5, 0.3, 0.3), facts).error, /sum/);
  assert.match(validateAssessment('{"abstain":"no"}', facts).error, /Missing or malformed/);
  assert.match(validateAssessment('not json', facts).error, /JSON/);
  assert.match(validateAssessment(answer(0.5, 0.25, 0.25, {evidence: [{fact_ids: ['https://made.up/source'], favours: 'home', note: 'x'}]}), facts).error, /not in the evidence package/);
});

test('agreement is not extra certainty: two 70% assessments pooled with a 70% baseline stay at 70%', () => {
  const p = pool([0.7, 0.2, 0.1], [{w: 0.3, p: [0.7, 0.2, 0.1]}, {w: 0.3, p: [0.7, 0.2, 0.1]}]);
  assert.ok(Math.abs(p[0] - 0.7) < 1e-9);
  assert.deepEqual(pool([0.5, 0.3, 0.2], [{w: 0.4, p: null}]).map(x => +x.toFixed(9)), [0.5, 0.3, 0.2], 'abstaining model contributes the baseline');
});

const ENV = {OPENAI_ENABLED: 'true', OPENAI_API_KEY: 'sk-test-not-real', OPENAI_MODEL: 'gpt-4o-mini', OPENAI_BUDGET_USD: '4.5', OPENAI_DAILY_BUDGET_USD: '0.5', GEMINI_ENABLED: 'true', GEMINI_API_KEY: 'g-test', GEMINI_MODEL: 'gemini-3.6-flash', GEMINI_PAID_USAGE_ALLOWED: 'false', AI_SHADOW_PER_RUN: '4'};

test('stage: identical evidence to both models, baseline withheld, one immutable pre-kickoff record, budget charged, no repeats', async () => {
  const calls = {openai: [], gemini: []};
  const fetcher = async (url, init = {}) => {
    const body = JSON.parse(init.body ?? '{}');
    if (String(url).includes('api.openai.com')) { calls.openai.push(body.input); return Response.json({id: 'resp_1', model: 'gpt-4o-mini-2024-07-18', usage: {input_tokens: 900, output_tokens: 300}, output: [{type: 'message', content: [{type: 'output_text', text: answer(0.48, 0.27, 0.25, {evidence: []})}]}]}); }
    if (String(url).includes('generativelanguage')) { calls.gemini.push(body.contents[0].parts[0].text); return Response.json({modelVersion: 'gemini-3.6-flash', usageMetadata: {promptTokenCount: 900, candidatesTokenCount: 300}, candidates: [{content: {parts: [{text: answer(0.40, 0.30, 0.30, {evidence: []})}]}}]}); }
    throw Error('unexpected ' + url);
  };
  const db = database(); let t = Date.parse('2026-09-10T12:00:00Z'); db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, ENV, {fetcher, sleep: async () => {}}); await service.initialize();
  try {
    await service.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(7300 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const f = normalizeFixture('api-football', apiFixture(7400, 'NS', '2026-09-11T12:00:00Z')); await service.saveFixtures([f]);
    assert.equal((await new ModelLab(service).capture(f)).forecasts, 2);
    const r = await aiShadowStage(service);
    assert.equal(r.packaged, 1, JSON.stringify(r)); assert.equal(calls.openai.length, 1); assert.equal(calls.gemini.length, 1);
    assert.equal(calls.openai[0], calls.gemini[0], 'identical evidence package and prompt');
    assert.doesNotMatch(calls.openai[0], /Model probability|Model expected goals/, 'baseline outputs withheld from both models');
    const row = await db.store.one('SELECT * FROM ai_shadow_predictions'), p = JSON.parse(row.payload);
    assert.ok(Number(row.created_at) < Number(row.kickoff_at));
    assert.ok(Array.isArray(p.baseline.probabilities)); assert.ok(p.evidence.facts.length >= 6);
    const a = Object.fromEntries((await db.store.all('SELECT provider,created_at,payload FROM ai_shadow_assessments')).map(x => [x.provider, {...JSON.parse(x.payload), at: Number(x.created_at)}]));
    assert.equal(a.openai.status, 'ok'); assert.equal(a.gemini.status, 'ok'); assert.equal(a.openai.model, 'gpt-4o-mini-2024-07-18', 'exact served model version recorded');
    for (const k of ['openai', 'gemini']) assert.ok(a[k].at < Number(row.kickoff_at), 'assessed before kickoff');
    await assert.rejects(db.store.run("UPDATE ai_shadow_assessments SET payload='{}'"), /immutable/);
    assert.ok(await spent(db.store) > 0, 'OpenAI cost charged to the existing ledger');
    await assert.rejects(db.store.run("UPDATE ai_shadow_predictions SET payload='{}'"), /immutable/);
    t += 3600000; await aiShadowStage(service); assert.equal(calls.openai.length, 1, 'frozen: never re-asked');
    assert.ok(await db.store.one("SELECT id FROM model_release_decisions WHERE id='ai-shadow-1:preregistration'"), 'requirements pre-registered');
    // Within an hour of kickoff nothing new is created.
    const soon = normalizeFixture('api-football', apiFixture(7401, 'NS', new Date(t + 30 * 60000).toISOString())); await service.saveFixtures([soon]);
    await new ModelLab(service).capture(soon); await aiShadowStage(service); assert.equal(Number((await db.store.one('SELECT COUNT(*) n FROM ai_shadow_predictions')).n), 1);
  } finally { db.sqlite.close(); }
});

test('budget exhausted: no OpenAI request, no record pretending otherwise', async () => {
  let openai = 0; const fetcher = async url => { if (String(url).includes('openai')) openai++; return Response.json({candidates: [{content: {parts: [{text: answer(0.4, 0.3, 0.3, {evidence: []})}]}}]}); };
  const db = database(); let t = Date.parse('2026-09-10T12:00:00Z'); db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, ENV, {fetcher, sleep: async () => {}}); await service.initialize();
  try {
    await service.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(7500 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const f = normalizeFixture('api-football', apiFixture(7600, 'NS', '2026-09-11T12:00:00Z')); await service.saveFixtures([f]); await new ModelLab(service).capture(f);
    await db.store.run("INSERT INTO source_request_usage(source_id,day,used) VALUES('openai','spend-total-usd-micro',?) ON CONFLICT(source_id,day) DO UPDATE SET used=excluded.used", 4.5e6);
    await aiShadowStage(service); assert.equal(openai, 0);
    assert.equal(Number((await db.store.one("SELECT COUNT(*) n FROM ai_shadow_assessments WHERE provider='openai'")).n), 0, 'no OpenAI assessment stored; it is retried when budget allows');
    assert.equal(Number((await db.store.one("SELECT COUNT(*) n FROM ai_shadow_assessments WHERE provider='gemini'")).n), 1, 'the other provider is unaffected');
  } finally { db.sqlite.close(); }
});

// Synthetic graded records for the evaluation logic.
function synthetic(n, informative) {
  let seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647, out = [];
  for (let i = 0; i < n; i++) {
    const truth = [0.25 + 0.5 * rnd(), 0.25, 0]; truth[2] = Math.max(0.05, 1 - truth[0] - truth[1]); const z = truth.reduce((a, b) => a + b, 0); for (let k = 0; k < 3; k++) truth[k] /= z;
    const u = rnd(), outcome = u < truth[0] ? 0 : u < truth[0] + truth[1] ? 1 : 2, base = [0.45, 0.27, 0.28];
    const ai = informative ? truth : [0.2 + 0.6 * rnd(), 0.2, 0].map((x, k, a) => k === 2 ? Math.max(0.05, 1 - a[0] - a[1]) : x);
    out.push({baseline: {probabilities: base}, openai: {status: 'ok', abstain: false, probabilities: ai}, gemini: {status: 'ok', abstain: false, probabilities: base}, outcome});
  }
  return out;
}

test('evaluation: retains the baseline with too few matches; an informative assessment can pass; noise cannot', () => {
  const small = evaluateRecords(synthetic(100, true));
  assert.equal(small.decision.state, 'retain-baseline'); assert.match(small.decision.reason, /graded test matches/);
  const good = evaluateRecords(synthetic(1200, true));
  assert.ok(good.variants.openai.test.logLoss < good.variants.baseline.test.logLoss); assert.ok(good.decision.variants?.includes('openai'), JSON.stringify(good.decision));
  const noise = evaluateRecords(synthetic(1200, false));
  assert.equal(noise.decision.variants?.includes('openai') ?? false, false, 'uninformative assessments are not promoted');
  assert.equal(good.preregistered.minTestMatches, PROMOTION.minTestMatches);
});

test('split jobs: each job adds only the provider whose key it holds, from the same frozen package', async () => {
  const seen = []; const fetcher = async (url, init = {}) => { const b = JSON.parse(init.body ?? '{}'); if (String(url).includes('openai')) { seen.push(['openai', b.input]); return Response.json({model: 'gpt-4o-mini', usage: {input_tokens: 10, output_tokens: 10}, output: [{type: 'message', content: [{type: 'output_text', text: answer(0.45, 0.27, 0.28, {evidence: []})}]}]}); } seen.push(['gemini', b.contents[0].parts[0].text]); return Response.json({candidates: [{content: {parts: [{text: answer(0.4, 0.3, 0.3, {evidence: []})}]}}]}); };
  const db = database(); let t = Date.parse('2026-09-10T12:00:00Z'); db.store.now = () => t; await db.store.init();
  const hourly = {...ENV, GEMINI_ENABLED: 'false'}, threeHourly = {...ENV, OPENAI_ENABLED: 'false'};
  const svc = env => new IntelligenceService(db.store, env, {fetcher, sleep: async () => {}});
  try {
    const s1 = svc(hourly); await s1.initialize();
    await s1.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(7700 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const f = normalizeFixture('api-football', apiFixture(7800, 'NS', '2026-09-11T12:00:00Z')); await s1.saveFixtures([f]); await new ModelLab(s1).capture(f);
    await aiShadowStage(s1); t += 2 * 3600000;
    // Research arriving later must not change the package the second provider sees.
    await db.store.putCache(`research:${f.id}`, {verifiedAt: t, lineup: {status: 'confirmed'}, availability: [], none: [], sides: {}}, 864e5);
    const s2 = svc(threeHourly); await aiShadowStage(s2);
    assert.deepEqual(seen.map(x => x[0]), ['openai', 'gemini']); assert.equal(seen[0][1], seen[1][1], 'identical frozen evidence');
    assert.equal(Number((await db.store.one('SELECT COUNT(*) n FROM ai_shadow_assessments')).n), 2);
  } finally { db.sqlite.close(); }
});

test('a transient provider error (429) is not stored as final; the next run retries it', async () => {
  let gemini = 0; const fetcher = async url => { if (String(url).includes('openai')) return Response.json({model: 'gpt-4o-mini', usage: {input_tokens: 10, output_tokens: 10}, output: [{type: 'message', content: [{type: 'output_text', text: answer(0.45, 0.27, 0.28, {evidence: []})}]}]}); gemini++; return gemini === 1 ? new Response('quota', {status: 429}) : Response.json({candidates: [{content: {parts: [{text: answer(0.4, 0.3, 0.3, {evidence: []})}]}}]}); };
  const db = database(); let t = Date.parse('2026-09-10T12:00:00Z'); db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, ENV, {fetcher, sleep: async () => {}}); await service.initialize();
  try {
    await service.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(7900 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const f = normalizeFixture('api-football', apiFixture(7990, 'NS', '2026-09-11T12:00:00Z')); await service.saveFixtures([f]); await new ModelLab(service).capture(f);
    const r1 = await aiShadowStage(service); assert.equal(r1.gemini.error, 1);
    assert.equal(Number((await db.store.one("SELECT COUNT(*) n FROM ai_shadow_assessments WHERE provider='gemini'")).n), 0, '429 not stored');
    t += 3600000; await aiShadowStage(service);
    assert.equal(JSON.parse((await db.store.one("SELECT payload FROM ai_shadow_assessments WHERE provider='gemini'")).payload).status, 'ok', 'retried and stored once valid');
  } finally { db.sqlite.close(); }
});

test('a per-day free-tier quota 429 backs off until the daily reset and records only the sanitized quota id', async () => {
  let gemini = 0; const body = {error: {code: 429, message: 'secret-ish text', details: [{violations: [{quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier'}]}, {retryDelay: '40s'}]}};
  const fetcher = async url => { if (String(url).includes('openai')) return Response.json({model: 'gpt-4o-mini', usage: {input_tokens: 10, output_tokens: 10}, output: [{type: 'message', content: [{type: 'output_text', text: answer(0.45, 0.27, 0.28, {evidence: []})}]}]}); gemini++; return Response.json(body, {status: 429}); };
  const db = database(); let t = Date.parse('2026-09-10T12:00:00Z'); db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, ENV, {fetcher, sleep: async () => {}}); await service.initialize();
  try {
    await service.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(7900 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const f = normalizeFixture('api-football', apiFixture(7990, 'NS', '2026-09-11T12:00:00Z')); await service.saveFixtures([f]); await new ModelLab(service).capture(f);
    await aiShadowStage(service); const calls = gemini, wait = (await db.store.cache('gemini:retry-after')).data;
    assert.equal(wait.perDay, true); assert.deepEqual(wait.quota, ['GenerateRequestsPerDayPerProjectPerModel-FreeTier']); assert.equal(wait.seconds, 20 * 3600, 'until 08:00 UTC, not the 40 s retryDelay');
    assert.ok(!JSON.stringify(wait).includes('secret-ish'));
    t += 2 * 3600000; await aiShadowStage(service); assert.equal(gemini, calls, 'no requests during the daily back-off');
  } finally { db.sqlite.close(); }
});
