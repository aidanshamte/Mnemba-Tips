// Prospective shadow experiment: do OpenAI and Gemini add predictive information to the historical model?
//
// For each eligible upcoming football match (a stored pre-kickoff baseline forecast, kickoff 1-30 h ahead, verified
// kickoff time) one immutable record is saved BEFORE kickoff: the frozen evidence package, the baseline probabilities,
// and each model's independent structured assessment. Both models receive the identical evidence (facts only:
// baseline probabilities/expected goals are withheld so the assessments are independent of the baseline, and neither
// model sees the other's answer). Nothing here changes production probabilities, picks or abstention.
//
// Evaluation (pre-registered in model_release_decisions before any outcome): chronological; combination weights of a
// log-linear pool are fitted on the earliest 60% of graded matches and tested on the latest 40%. Promotion requires
// >= 300 distinct graded test matches, a log-loss improvement whose 95% bootstrap interval lies below zero, and a
// lower Brier score (both proper scores, so miscalibration is penalised). ECE is reported but not a gate: on 480
// synthetic matches even the TRUE probabilities scored a worse ECE than a constant baseline (binning noise).
// Agreement between models is never treated as extra certainty.
import {factPack, geminiState, MODEL_FACT} from './gemini-intelligence.mjs';
import {openaiState, PRICES, reserve, settle, actualCost, spent} from './openai-research.mjs';
import {digest} from './digest.mjs';

export const SHADOW_VERSION = 'ai-shadow-1', PROMPT_VERSION = 'shadow-prompt-1', FEATURE_VERSION = 'factpack-1';
export const PROMOTION = {version: SHADOW_VERSION, minTestMatches: 300, split: 0.6, logLossCiUpperBelow: 0, brierMustImprove: true, markets: ['result'], sport: 'football',
  note: 'Defined before any shadow outcome was observed. Agreement between models is not extra certainty.'};
export const shadowMigration = [
  `CREATE TABLE IF NOT EXISTS ai_shadow_predictions (id TEXT PRIMARY KEY, fixture_id TEXT NOT NULL UNIQUE, kickoff_at INTEGER NOT NULL, created_at INTEGER NOT NULL, version TEXT NOT NULL, baseline_forecast_id TEXT NOT NULL, evidence_hash TEXT NOT NULL, payload TEXT NOT NULL, CHECK(created_at<kickoff_at))`,
  `CREATE TRIGGER IF NOT EXISTS immutable_ai_shadow BEFORE UPDATE ON ai_shadow_predictions BEGIN SELECT RAISE(ABORT,'Shadow predictions are immutable'); END`,
  `CREATE TABLE IF NOT EXISTS ai_shadow_assessments (id TEXT PRIMARY KEY, package_id TEXT NOT NULL REFERENCES ai_shadow_predictions(id), fixture_id TEXT NOT NULL, provider TEXT NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL, UNIQUE(package_id, provider))`,
  `CREATE TRIGGER IF NOT EXISTS immutable_ai_shadow_assessments BEFORE UPDATE ON ai_shadow_assessments BEGIN SELECT RAISE(ABORT,'Shadow assessments are immutable'); END`,
];
const HOUR = 3600000, ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models/';

const RESULT_SCHEMA = {type: 'object', additionalProperties: false, required: ['abstain', 'abstain_reason', 'result', 'evidence', 'contradictions', 'missing'], properties: {
  abstain: {type: 'boolean'}, abstain_reason: {type: 'string'},
  result: {type: 'object', additionalProperties: false, required: ['home', 'draw', 'away'], properties: {home: {type: 'number'}, draw: {type: 'number'}, away: {type: 'number'}}},
  evidence: {type: 'array', items: {type: 'object', additionalProperties: false, required: ['fact_ids', 'favours', 'note'], properties: {fact_ids: {type: 'array', items: {type: 'string'}}, favours: {type: 'string', enum: ['home', 'draw', 'away', 'none']}, note: {type: 'string'}}}},
  contradictions: {type: 'array', items: {type: 'string'}}, missing: {type: 'array', items: {type: 'string'}}}};
// Gemini's schema dialect has no additionalProperties.
const stripAP = o => Array.isArray(o) ? o.map(stripAP) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'additionalProperties').map(([k, v]) => [k, stripAP(v)])) : o;

/** Identical prompt for both models: facts only, explicit uncertainty, probabilities for home/draw/away. */
export function shadowPrompt(facts) {
  return ['You are an independent football analyst. Estimate the match result probabilities from ONLY the facts below.',
    'You are not shown any model prediction or any other analyst\'s opinion. Do not use knowledge of this match\'s result or of events after the listed facts; if you recognise the match, ignore what you remember.',
    'Return probabilities for home win, draw and away win that sum to 1. Base rates in club football are roughly 45% home, 26% draw, 29% away; move away from them only as far as the facts justify. Avoid extreme values unless the facts are overwhelming.',
    'Unknown means unknown: if availability or lineups are unknown, list them under missing; never assume a full squad. Do not invent injuries, motivation, tactics or momentum.',
    'Cite fact ids for every evidence item (ids only, exactly as listed). List contradictions between facts. Set abstain=true when the facts are too thin to say anything beyond base rates, and still give your best probabilities.',
    'Facts (id | label | value):', ...facts.map(f => `${f.id} | ${f.label} | ${f.value}`)].join('\n');
}

/** Deterministic validation: shape, probability bounds and sum, cited ids must exist in the package. */
export function validateAssessment(raw, facts) {
  let a; try { a = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { return {error: 'Response is not valid JSON'}; }
  const r = a?.result, ps = r ? [r.home, r.draw, r.away] : [];
  if (typeof a?.abstain !== 'boolean' || ps.length !== 3 || ps.some(p => typeof p !== 'number' || !Number.isFinite(p))) return {error: 'Missing or malformed fields'};
  if (ps.some(p => p < 0.01 || p > 0.97)) return {error: 'Impossible or extreme probability'};
  const sum = ps.reduce((x, y) => x + y, 0); if (Math.abs(sum - 1) > 0.03) return {error: `Probabilities sum to ${sum.toFixed(3)}`};
  const ids = new Set(facts.map(f => f.id)), cited = (a.evidence ?? []).flatMap(e => e.fact_ids ?? []), unknown = cited.filter(id => !ids.has(id));
  if (unknown.length) return {error: `Cites ids not in the evidence package: ${unknown.slice(0, 3).join(', ')}`};
  return {probabilities: ps.map(p => p / sum), abstain: a.abstain, abstainReason: String(a.abstain_reason ?? '').slice(0, 200),
    evidence: (a.evidence ?? []).slice(0, 8).map(e => ({factIds: e.fact_ids, favours: e.favours, note: String(e.note ?? '').slice(0, 200)})), contradictions: (a.contradictions ?? []).slice(0, 5).map(x => String(x).slice(0, 200)), missing: (a.missing ?? []).slice(0, 8).map(x => String(x).slice(0, 120))};
}

/** Shadow cohort model (AI_SHADOW_OPENAI_MODEL, else the research model). Unknown price: refused (fail closed). */
export function shadowOpenAIModel(env) { const m = env.AI_SHADOW_OPENAI_MODEL || env.OPENAI_MODEL || 'gpt-4o-mini'; return PRICES[m] ? m : null; }
const REASONING = m => /^gpt-5|^o\d/.test(m);

async function askOpenAI(service, prompt, facts, deadline = Infinity) {
  const st = openaiState(service.env); if (!st.enabled) return {status: 'disabled', reason: st.reason};
  const model = shadowOpenAIModel(service.env); if (!model) return {status: 'disabled', reason: 'Shadow model has no recorded official price'};
  // Worst case reserved up front: reasoning models bill hidden reasoning tokens as output, bounded by max_output_tokens.
  const s = service.store, p = PRICES[model], maxOut = REASONING(model) ? 2500 : 900, est = (prompt.length / 2.5 + 600) * p.input / 1e6 + maxOut * p.output / 1e6;
  const day = `openai:day:${s.day()}`, today = Number((await s.cache(day))?.data?.usd ?? 0), daily = Math.min(st.budget, Number(service.env.OPENAI_DAILY_BUDGET_USD) || 0.5);
  if (today + est > daily) return {status: 'skipped', reason: 'daily budget slice'};
  if (!(await reserve(s, est, st.budget))) return {status: 'skipped', reason: 'total budget'};
  let cost = est;
  try {
    // Hard limit: the request is cancelled at the stage's time box, not merely checked before it starts.
    const r = await service.http.request('openai', 'https://api.openai.com/v1/responses', {method: 'POST', fresh: true, store: false, noRetry: true, signal: AbortSignal.timeout(Math.max(1000, Math.min(30000, deadline - s.now()))), headers: {authorization: `Bearer ${service.env.OPENAI_API_KEY}`, 'content-type': 'application/json'},
      body: JSON.stringify({model, input: prompt, max_output_tokens: maxOut, store: false, ...(REASONING(model) ? {reasoning: {effort: 'low'}} : {}), text: {format: {type: 'json_schema', name: 'match_assessment', strict: true, schema: RESULT_SCHEMA}}})});
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { cost = r.status >= 500 ? est : 0; return {status: 'error', model, reason: `OpenAI HTTP ${r.status}`}; }
    cost = actualCost(model, j.usage, 0);
    const text = (j.output ?? []).flatMap(o => o.content ?? []).filter(c => c.type === 'output_text').map(c => c.text).join('');
    const v = validateAssessment(text, facts);
    return {status: v.error ? 'rejected' : 'ok', model: j.model ?? model, requestedModel: model, responseId: j.id ?? null, usage: {input: j.usage?.input_tokens ?? 0, output: j.usage?.output_tokens ?? 0, reasoning: j.usage?.output_tokens_details?.reasoning_tokens ?? 0}, costUsd: cost, ...(v.error ? {reason: v.error} : v)};
  } catch (e) { return {status: 'error', model, reason: String(e.message).slice(0, 120)}; }
  finally { await settle(s, est, cost); await s.putCache(day, {usd: Number((await s.cache(day))?.data?.usd ?? 0) + cost}, 3 * 864e5); }
}

async function askGemini(service, prompt, facts, deadline = Infinity) {
  const st = geminiState(service.env); if (!st.enabled) return {status: 'disabled', reason: st.reason};
  const limit = Math.max(1, Math.min(1000, Number(service.env.GEMINI_DAILY_REQUEST_LIMIT) || 100));
  const used = Number((await service.store.one("SELECT used FROM source_request_usage WHERE source_id='gemini' AND day=?", service.store.day()))?.used ?? 0);
  if (used >= limit) return {status: 'skipped', reason: 'Gemini free daily request budget used'};
  // Honour the provider's back-off (429 Retry-After / retryDelay) across runs and jobs.
  const wait = await service.store.cache('gemini:retry-after'); if (wait && !wait.stale) return {status: 'skipped', reason: 'Gemini back-off in effect'};
  try {
    const res = await service.http.request('gemini', `${ENDPOINT}${encodeURIComponent(st.model)}:generateContent`, {method: 'POST', headers: {'x-goog-api-key': service.env.GEMINI_API_KEY, 'content-type': 'application/json'}, fresh: true, store: false, noRetry: true, signal: AbortSignal.timeout(Math.max(1000, Math.min(30000, deadline - service.store.now()))),
      body: JSON.stringify({contents: [{role: 'user', parts: [{text: prompt}]}], generationConfig: {temperature: 0.2, maxOutputTokens: 2048, thinkingConfig: {thinkingLevel: 'low'}, responseMimeType: 'application/json', responseSchema: stripAP(RESULT_SCHEMA)}})});
    if (!res.ok) {
      const body = await res.json().catch(() => ({})), detail = (body.error?.details ?? []).find(x => x.retryDelay)?.retryDelay, header = Number(res.headers?.get?.('retry-after'));
      // Sanitized diagnosis: quota identifiers only (no key, no body text). A per-day free-tier quota is not retried every
      // few minutes (2026-11-27..12-01: ~70 refused requests a day): back off until the daily reset (midnight Pacific).
      const quota = (body.error?.details ?? []).flatMap(x => x.violations ?? []).map(v => String(v.quotaId ?? v.quotaMetric ?? '').replace(/[^A-Za-z0-9_\-./]/g, '').slice(0, 80)).filter(Boolean).slice(0, 3);
      const perDay = res.status === 429 && quota.some(q => /PerDay/i.test(q)), untilReset = (() => { const t = service.store.now(), d = new Date(t); const r = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 8); return Math.ceil(((r > t ? r : r + 86400000) - t) / 1000); })();
      const seconds = perDay ? untilReset : Number.isFinite(header) && header > 0 ? header : detail ? parseFloat(detail) : res.status === 429 ? 3600 : 0;
      if (res.status === 429 && seconds > 0) await service.store.putCache('gemini:retry-after', {status: 429, seconds, quota, perDay}, Math.min(86400, seconds) * 1000);
      return {status: 'error', model: st.model, reason: `Gemini HTTP ${res.status}${quota.length ? ` (${quota.join(', ')})` : ''}${seconds ? `; retry after ${seconds}s` : ''}`};
    }
    const j = await res.json(), text = j?.candidates?.[0]?.content?.parts?.map(p => p.text ?? '').join('') ?? '';
    const v = validateAssessment(text, facts);
    return {status: v.error ? 'rejected' : 'ok', model: j.modelVersion ?? st.model, requestedModel: st.model, usage: {input: j.usageMetadata?.promptTokenCount ?? 0, output: j.usageMetadata?.candidatesTokenCount ?? 0}, costUsd: 0, ...(v.error ? {reason: v.error} : v)};
  } catch (e) { return {status: 'error', model: st.model, reason: String(e.message).slice(0, 120)}; }
}

/**
 * Scheduled stage (runs in both scheduled jobs; each job holds one provider's key, and no key is ever copied).
 * Phase 1 freezes the evidence package and baseline for eligible matches (immutable, once per match).
 * Phase 2 adds each provider's assessment that this job can make, from the STORED package (identical evidence for
 * both providers; neither sees the other's answer), only while kickoff is more than 30 minutes away.
 */
export async function aiShadowStage(service, {limit} = {}) {
  const s = service.store, now = s.now(), max = Math.max(0, Math.min(10, Number(limit ?? service.env.AI_SHADOW_PER_RUN) || 4));
  await s.run('INSERT OR IGNORE INTO model_release_decisions(id,model_version,parameter_id,created_at,state,payload) VALUES(?,?,?,?,?,?)', `${SHADOW_VERSION}:preregistration`, SHADOW_VERSION, null, now, 'preregistered', JSON.stringify(PROMOTION));
  const out = {outcome: 'success', packaged: 0, openai: {}, gemini: {}, costUsd: 0};
  const rows = await s.all("SELECT p.id,p.fixture_id,p.as_of,p.payload,f.payload fx FROM analysis_forecasts p JOIN fixtures f ON f.id=p.fixture_id LEFT JOIN ai_shadow_predictions x ON x.fixture_id=p.fixture_id WHERE x.id IS NULL AND p.model_version='poisson-temporal-1' AND p.kickoff_at>? AND p.kickoff_at<? AND p.as_of<p.kickoff_at ORDER BY p.kickoff_at, p.as_of DESC LIMIT 200", now + HOUR, now + 30 * HOUR);
  const latest = new Map(); for (const r of rows) if (!latest.has(r.fixture_id)) latest.set(r.fixture_id, r);
  for (const r of latest.values()) {
    if (out.packaged >= max * 2) break;
    const f = JSON.parse(r.fx); if (f.kickoffPrecision === 'date') continue;
    const forecast = JSON.parse(r.payload), research = (await s.cache(`research:${r.fixture_id}`))?.data ?? null;
    const facts = factPack(f, forecast, research).filter(x => !MODEL_FACT(x.id));
    if (facts.length < 6) continue;
    const payload = {version: SHADOW_VERSION, promptVersion: PROMPT_VERSION, featureVersion: FEATURE_VERSION, sport: 'football', market: 'result', kickoff: f.startsAt, evidence: {facts, observedAt: now, research: research ? {verifiedAt: research.verifiedAt ?? null, lineup: research.lineup?.status ?? null} : null},
      baseline: {forecastId: r.id, model: 'poisson-temporal-1', asOf: Number(r.as_of), probabilities: forecast.probabilities}};
    await s.run('INSERT OR IGNORE INTO ai_shadow_predictions(id,fixture_id,kickoff_at,created_at,version,baseline_forecast_id,evidence_hash,payload) VALUES(?,?,?,?,?,?,?,?)', await digest([SHADOW_VERSION, r.fixture_id]), r.fixture_id, f.startsAt, now, SHADOW_VERSION, r.id, await digest(facts), JSON.stringify(payload));
    out.packaged++;
  }
  // Optional work: its own time box (45 s, and never within 90 s of the run deadline) so essential stages keep their time.
  const stopAt = Math.min(s.now() + 45000, (service.runDeadline ?? Infinity) - 90000);
  const providers = [['openai', openaiState(service.env).enabled, askOpenAI], ['gemini', geminiState(service.env).enabled, askGemini]].filter(x => x[1]);
  for (const [name, , ask] of providers) {
    const todo = await s.all('SELECT x.id,x.fixture_id,x.kickoff_at,x.payload FROM ai_shadow_predictions x LEFT JOIN ai_shadow_assessments a ON a.package_id=x.id AND a.provider=? WHERE a.id IS NULL AND x.kickoff_at>? ORDER BY x.kickoff_at LIMIT ?', name, s.now() + 30 * 60000, max);
    for (const t of todo) {
      if (s.now() >= stopAt) { out.stoppedEarly = true; break; }
      const pkg = JSON.parse(t.payload), facts = pkg.evidence.facts, r0 = await ask(service, shadowPrompt(facts), facts, stopAt);
      const r = {...r0, servedModel: r0.model ?? null, experimentVersion: SHADOW_VERSION, promptVersion: PROMPT_VERSION, featureVersion: pkg.featureVersion ?? FEATURE_VERSION, evidenceHash: await digest(facts)};
      out[name][r.status] = (out[name][r.status] ?? 0) + 1; out.costUsd += r.costUsd ?? 0;
      // Only a valid or a validation-rejected answer is final. Budget/limit skips and transient failures (rate limits,
      // 5xx, timeouts) are retried next run (production 2026-12-01: Gemini 429s were stored as final). Never at/after kickoff.
      if (!['ok', 'rejected'].includes(r.status) || s.now() >= Number(t.kickoff_at)) continue;
      await s.run('INSERT OR IGNORE INTO ai_shadow_assessments(id,package_id,fixture_id,provider,created_at,payload) VALUES(?,?,?,?,?,?)', await digest([t.id, name]), t.id, t.fixture_id, name, s.now(), JSON.stringify(r));
    }
  }
  out.ledgerUsd = await spent(s);
  return out;
}

// ---- Evaluation -------------------------------------------------------------------------------------------------
const EPS = 1e-9, ll = (p, o) => -Math.log(Math.max(EPS, p[o])), brier = (p, o) => p.reduce((n, x, i) => n + (x - (i === o ? 1 : 0)) ** 2, 0);
/** Log-linear pool: p ∝ base^(1-Σw) · Π ai_k^w_k (an abstaining or missing model contributes the baseline). */
export function pool(base, parts) { const wsum = parts.reduce((n, x) => n + x.w, 0), v = base.map((b, i) => Math.exp((1 - wsum) * Math.log(Math.max(EPS, b)) + parts.reduce((n, x) => n + x.w * Math.log(Math.max(EPS, (x.p ?? base)[i])), 0))), z = v.reduce((a, b) => a + b, 0); return v.map(x => x / z); }
function metrics(list) {
  if (!list.length) return null; let L = 0, B = 0, hit = 0; const bins = new Map();
  for (const {p, o} of list) { L += ll(p, o); B += brier(p, o); const t = p.indexOf(Math.max(...p)); hit += t === o; const k = Math.min(9, Math.floor(p[t] * 10)), b = bins.get(k) ?? {n: 0, conf: 0, hit: 0}; b.n++; b.conf += p[t]; b.hit += t === o; bins.set(k, b); }
  const ece = [...bins.values()].reduce((n, b) => n + Math.abs(b.hit / b.n - b.conf / b.n) * b.n, 0) / list.length;
  return {matches: list.length, logLoss: L / list.length, brier: B / list.length, accuracy: hit / list.length, ece};
}
const VARIANTS = {baseline: [], openai: ['openai'], gemini: ['gemini'], both: ['openai', 'gemini']};
const temper = (p, T) => { const v = p.map(x => Math.max(x, EPS) ** (1 / T)), z = v.reduce((a, b) => a + b, 0); return v.map(x => x / z); };
const usable = (rec, k) => rec[k]?.status === 'ok' && !rec[k].abstain ? rec[k].probabilities : null;

/** Chronological evaluation of the four variants on graded shadow records. Read-only. */
export async function aiShadowEvaluation(store, {openaiModel = null, geminiModel = null} = {}) {
  const rows = await store.all("SELECT x.id,x.fixture_id,x.kickoff_at,x.payload,g.outcome FROM ai_shadow_predictions x JOIN analysis_grades g ON g.id=x.baseline_forecast_id ORDER BY x.kickoff_at");
  // Cohorts never pool model versions: an assessment counts only for the requested exact model (default: the latest seen).
  const all = (await store.all('SELECT package_id,provider,created_at,payload FROM ai_shadow_assessments ORDER BY created_at')).map(a => ({...a, p: JSON.parse(a.payload)}));
  const served = a => a.p.servedModel ?? a.p.model ?? a.p.requestedModel;
  const latest = k => { const a = [...all].reverse().find(x => x.provider === k && x.p.status === 'ok'); return a ? served(a) : null; };
  openaiModel ??= latest('openai'); geminiModel ??= latest('gemini');
  const assess = new Map(); for (const a of all) if ((a.provider === 'openai' ? openaiModel : geminiModel) === served(a)) assess.set(`${a.package_id}|${a.provider}`, a.p);
  const cohorts = all.reduce((m, a) => { const k = `${a.provider}:requested=${a.p.requestedModel ?? '?'}:served=${served(a)}:${a.p.status}`; m[k] = (m[k] ?? 0) + 1; return m; }, {});
  const recs = rows.map(r => ({...JSON.parse(r.payload), openai: assess.get(`${r.id}|openai`), gemini: assess.get(`${r.id}|gemini`), outcome: Number(r.outcome)})).filter(r => Array.isArray(r.baseline?.probabilities));
  const r = evaluateRecords(recs, Number((await store.one('SELECT COUNT(*) n FROM ai_shadow_predictions'))?.n ?? 0));
  return {...r, cohort: {openaiModel, geminiModel}, assessmentCounts: cohorts, pairedValid: recs.filter(x => x.openai?.status === 'ok' && x.gemini?.status === 'ok').length};
}

/** Pure evaluation of graded records in kickoff order: [{baseline:{probabilities}, openai, gemini, outcome}]. */
export function evaluateRecords(recs, total = recs.length) {
  const audit = {saved: total, graded: recs.length, openai: {}, gemini: {}, abstain: {openai: 0, gemini: 0}, disagreement: 0};
  for (const r of recs) { for (const k of ['openai', 'gemini']) { audit[k][r[k]?.status ?? 'missing'] = (audit[k][r[k]?.status ?? 'missing'] ?? 0) + 1; if (r[k]?.abstain) audit.abstain[k]++; }
    const a = usable(r, 'openai'), b = usable(r, 'gemini'); if (a && b && a.indexOf(Math.max(...a)) !== b.indexOf(Math.max(...b))) audit.disagreement++; }
  const cut = Math.floor(recs.length * PROMOTION.split), train = recs.slice(0, cut), test = recs.slice(cut);
  const grid = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1], variants = {};
  for (const [name, keys] of Object.entries(VARIANTS)) {
    let best = {w: keys.map(() => 0), l: Infinity};
    const combos = keys.length === 0 ? [[]] : keys.length === 1 ? grid.map(w => [w]) : grid.flatMap(a => grid.filter(b => a + b <= 1 + 1e-9).map(b => [a, b]));
    for (const w of combos) { const l = train.reduce((n, r) => n + ll(pool(r.baseline.probabilities, keys.map((k, i) => ({w: w[i], p: usable(r, k)}))), r.outcome), 0); if (l < best.l) best = {w, l}; }
    const preds = test.map(r => ({p: pool(r.baseline.probabilities, keys.map((k, i) => ({w: best.w[i], p: usable(r, k)}))), o: r.outcome, base: r.baseline.probabilities}));
    let ci = null;
    if (keys.length && preds.length >= 30) { const d = preds.map(x => ll(x.p, x.o) - ll(x.base, x.o)), means = []; let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      for (let b = 0; b < 1000; b++) { let s = 0; for (let i = 0; i < d.length; i++) s += d[Math.floor(rnd() * d.length)]; means.push(s / d.length); } means.sort((x, y) => x - y); ci = [means[25], means[974]]; }
    variants[name] = {weights: Object.fromEntries(keys.map((k, i) => [k, best.w[i]])), test: metrics(preds), logLossDeltaCi95: ci};
  }
  // Improved statistical model without generative AI: temperature scaling, T chosen on the training slice only.
  let bestT = 1, bestL = Infinity; for (const T of [0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.4, 1.5]) { const l = train.reduce((n, r) => n + ll(temper(r.baseline.probabilities, T), r.outcome), 0); if (l < bestL) { bestL = l; bestT = T; } }
  { const preds = test.map(r => ({p: temper(r.baseline.probabilities, bestT), o: r.outcome, base: r.baseline.probabilities})); let ci = null;
    if (preds.length >= 30) { const d = preds.map(x => ll(x.p, x.o) - ll(x.base, x.o)), means = []; let seed = 13; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647; for (let b = 0; b < 1000; b++) { let s2 = 0; for (let i = 0; i < d.length; i++) s2 += d[Math.floor(rnd() * d.length)]; means.push(s2 / d.length); } means.sort((x, y) => x - y); ci = [means[25], means[974]]; }
    variants.improvedStatistical = {weights: {temperature: bestT}, test: metrics(preds), logLossDeltaCi95: ci}; }
  const base = variants.baseline.test, pass = name => { const v = variants[name]; return Boolean(base && v.test && v.test.matches >= PROMOTION.minTestMatches && v.logLossDeltaCi95 && v.logLossDeltaCi95[1] < PROMOTION.logLossCiUpperBelow && v.test.brier < base.brier); };
  const passing = ['improvedStatistical', 'openai', 'gemini', 'both'].filter(pass);
  return {version: SHADOW_VERSION, preregistered: PROMOTION, audit, split: {train: train.length, test: test.length}, variants,
    decision: passing.length ? {state: 'eligible', variants: passing} : {state: 'retain-baseline', reason: test.length < PROMOTION.minTestMatches ? `Only ${test.length} graded test matches (${PROMOTION.minTestMatches} required)` : 'Predefined improvement requirements not met'}};
}
