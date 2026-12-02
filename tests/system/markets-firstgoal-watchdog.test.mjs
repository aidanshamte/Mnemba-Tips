// Coherent market probabilities, first-goal timing (model, live conditioning, settlement), the prospective shadow
// selection policy, version-aware qualification and the operational watchdog.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {marketProbabilities, shadowPolicyParameters, shadowPolicyEvaluation, shadowPick, SHADOW_POLICY} from '../../lib/football/market-evidence.mjs';
import {firstGoalMarket, liveFirstGoal, settleFirstGoal, fitShape, INTERVALS} from '../../lib/football/first-goal.mjs';
import {qualificationData, QUALIFICATION_CACHE, MARKET_RULE, experimentalReason} from '../../lib/football/recommendations.mjs';
import {watchdogChecks, watchdogStage} from '../../lib/football/watchdog.mjs';
import {CRON_JOBS} from '../../lib/football/scheduled.mjs';

async function world(start) { const db = database(); let t = Date.parse(start); db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, {}); await service.initialize(); return {...db, service, set: x => { t = x; }, now: () => t}; }
const near = (a, b, e = 1e-9) => Math.abs(a - b) < e;

test('goal markets are coherent: nested lines, complements, team vs match totals, draw-no-bet push', () => {
  for (const xg of [[0.4, 0.3], [1.5, 1.1], [2.8, 0.6]]) {
    const m = Object.fromEntries(marketProbabilities(xg).map(r => [r.id, r.probabilities]));
    const over = (side, l) => m[`total|${side}|over|${l}`].win, under = (side, l) => m[`total|${side}|under|${l}`].win;
    for (const side of ['both', 'home', 'away']) {
      const lines = side === 'both' ? [0.5, 1.5, 2.5, 3.5, 4.5] : [0.5, 1.5, 2.5];
      for (let i = 1; i < lines.length; i++) assert.ok(over(side, lines[i - 1]) >= over(side, lines[i]), `${side} over ${lines[i - 1]} >= over ${lines[i]}`);
      for (const l of lines) assert.ok(near(over(side, l) + under(side, l), 1), 'complements sum to one');
    }
    assert.ok(over('both', 0.5) >= over('home', 0.5) && over('both', 0.5) >= over('away', 0.5), 'a match goal is at least as likely as a team goal');
    const r = ['home', 'draw', 'away'].map(x => m[`result||${x}|`].win); assert.ok(near(r.reduce((a, b) => a + b, 0), 1));
    const dnb = m['draw-no-bet||home|']; assert.ok(near(dnb.win + dnb.loss + dnb.push, 1)); assert.ok(near(dnb.push, r[1]), 'draw-no-bet push = draw probability');
  }
});

test('first-goal timing: one distribution for 10- and 15-minute views, sums to one, live conditioning, exact settlement', () => {
  const shape = fitShape([3, 12, 25, 33, 45, 45, 47, 58, 66, 71, 79, 85, 90, 90, 90]);
  assert.ok(near(shape.reduce((a, b) => a + b, 0), 1));
  for (const lambda of [0.3, 2.6, 4.2]) {
    const ten = firstGoalMarket(lambda, shape, 10), fif = firstGoalMarket(lambda, shape, 15);
    assert.ok(near(ten.reduce((a, r) => a + r.probability, 0), 1) && near(fif.reduce((a, r) => a + r.probability, 0), 1));
    assert.ok(near(ten.at(-1).probability, Math.exp(-lambda)) && near(fif.at(-1).probability, ten.at(-1).probability), 'same "no goal" in both views');
    assert.ok(near(ten.slice(0, 3).reduce((a, r) => a + r.probability, 0), fif.slice(0, 2).reduce((a, r) => a + r.probability, 0)), 'P(first goal by 30) agrees');
  }
  assert.equal(liveFirstGoal(2.6, shape, {minute: 30, homeScore: 1, awayScore: 0, period: '1H'}), null, 'after a goal there is no first-goal market');
  assert.equal(liveFirstGoal(2.6, shape, {minute: 30, homeScore: 0, awayScore: 0, period: 'ET'}), null, 'extra time is outside the market');
  const live = liveFirstGoal(2.6, shape, {minute: 52, homeScore: 0, awayScore: 0, period: '2H'});
  assert.ok(near(live.market.reduce((a, r) => a + r.probability, 0), 1)); assert.ok(!live.market.some(r => ['41-50', '1-10'].includes(r.interval)), 'resolved intervals are not offered');
  assert.ok(live.market.at(-1).probability > firstGoalMarket(2.6, shape).at(-1).probability, 'no goal so far raises P(no goal)');
  const goal = (minute, type = 'Goal') => ({type, minute});
  assert.deepEqual(settleFirstGoal('FT', 0, 0, []), {state: 'settled', interval: 'none'});
  assert.equal(settleFirstGoal('FT', 1, 1, [goal(45), goal(70)]).interval, '41-50', 'first-half stoppage (minute 45) belongs to 41-50');
  assert.equal(settleFirstGoal('FT', 1, 0, [goal(90)], 15).interval, '76-90', 'second-half stoppage (minute 90) belongs to the last interval');
  assert.equal(settleFirstGoal('FT', 2, 0, [goal(12)]).state, 'unresolved', 'missing goal events are never guessed');
  assert.equal(settleFirstGoal('FT', 1, 0, [goal(8, 'Missed Penalty'), goal(30)]).interval, '21-30', 'a missed penalty is not a goal');
  assert.equal(settleFirstGoal('AET', 1, 1, [goal(5), goal(100)]).state, 'unresolved', 'extra time is not mixed into regulation');
  assert.equal(settleFirstGoal('CANC', null, null, []).state, 'void'); assert.equal(settleFirstGoal('2H', 0, 0, []).state, 'pending');
  assert.equal(INTERVALS[10].at(-1)[1], 90);
});

test('shadow selection policy: frozen once from pre-freeze matches, never refitted, judged only on later forecasts', async () => {
  const w = await world('2026-11-20T00:00:00Z');
  try {
    const fx = [];
    for (let i = 0; i < 240; i++) fx.push(normalizeFixture('api-football', apiFixture(20000 + i, 'FT', new Date(Date.parse('2026-10-01T12:00:00Z') + i * 4 * 3600000).toISOString(), 100 + (i % 40), 200 + (i % 37))));
    await w.service.saveFixtures(fx);
    const put = (f, asOf, xg) => w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', `${f.id}-${asOf}`, f.id, 'poisson-temporal-1', asOf, f.startsAt, asOf, 1, JSON.stringify({expectedGoals: xg, probabilities: [0.5, 0.3, 0.2]}), '{}');
    for (const [i, f] of fx.entries()) await put(f, f.startsAt - 3600000, i % 2 ? [2.1, 0.7] : [1.0, 1.3]);
    assert.equal(await shadowPolicyParameters(w.store), null, 'nothing is frozen before the freeze time');
    w.set(SHADOW_POLICY.freezeAt + 3600000);
    const p = await shadowPolicyParameters(w.store); assert.ok(p && p.matches === 240 && p.window[1] < SHADOW_POLICY.freezeAt);
    // A later match cannot change the frozen parameters.
    const late = normalizeFixture('api-football', apiFixture(29999, 'FT', new Date(SHADOW_POLICY.freezeAt + 5 * 3600000).toISOString(), 100, 200)); await w.service.saveFixtures([late]);
    await put(late, SHADOW_POLICY.freezeAt + 2 * 3600000, [2.4, 0.5]);
    w.set(SHADOW_POLICY.freezeAt + 30 * 3600000);
    assert.deepEqual(await shadowPolicyParameters(w.store), p);
    const ev = await shadowPolicyEvaluation(w.store, SHADOW_POLICY.freezeAt - 90 * 86400000, w.now());
    assert.equal(ev.state, 'prospective'); assert.equal(ev.forecasts, 1, 'only forecasts made after the freeze are evaluated');
    const pick = shadowPick([2.4, 0.5], p); assert.equal(ev.picks, pick ? 1 : 0);
    if (pick) assert.ok(pick.stated >= 0.6 && pick.stated <= 0.85 && pick.support >= 0.05);
  } finally { w.sqlite.close(); }
});

test('qualification cache is version-aware: conclusions from another rule are never served as the current rule', async () => {
  const w = await world('2026-12-02T10:00:00Z');
  try {
    const rec = {ruleVersion: 'matchday-preference-2', primary: {market: 'total', selection: 'over', line: 1.5}}, key = 'matchday-preference-2|total|over|1.5';
    await w.store.putCache('market-qualification', {[key]: {status: 'meets-provisional-criteria', decisive: 300}}, 864e5);
    assert.equal(await qualificationData(w.store), null, 'the unversioned legacy cache is ignored');
    await w.store.putCache(QUALIFICATION_CACHE, {[key]: {rule: 'market-qualification-2', status: 'meets-provisional-criteria', decisive: 300}}, 864e5);
    assert.equal(await qualificationData(w.store), null, 'entries computed under an older rule fail closed');
    assert.equal(experimentalReason({kickoffPrecision: 'time'}, rec, await qualificationData(w.store)), 'Qualification data unavailable');
    await w.store.putCache(QUALIFICATION_CACHE, {[key]: {rule: MARKET_RULE.version, status: 'meets-provisional-criteria', decisive: 300}}, 864e5);
    assert.equal(experimentalReason({kickoffPrecision: 'time'}, rec, await qualificationData(w.store)), null);
  } finally { w.sqlite.close(); }
});

test('watchdog: both frequent schedules run it; missing runs, stalled capture and report failures alert once', async () => {
  assert.ok(CRON_JOBS['0 * * * *'].includes('watchdog') && CRON_JOBS['20 */3 * * *'].includes('watchdog'));
  const w = await world('2026-12-02T16:00:00Z');
  try {
    const now = w.now(), run = (cron, at) => w.store.run('INSERT INTO cron_runs(id,cron,scheduled_at,started_at,finished_at,state,payload) VALUES(?,?,?,?,?,?,?)', `${cron}:${at}`, cron, at, at, at + 60000, 'success', '[]');
    await run('0 * * * *', now - 5 * 3600000); await run('20 */3 * * *', now - 2 * 3600000); await run('40 3 * * *', now - 12 * 3600000);
    const c = await watchdogChecks(w.store);
    assert.ok(c.problems.some(p => p.includes("'0 * * * *'")), 'a missing hourly run is reported by another schedule');
    assert.ok(!c.problems.some(p => p.includes("'20 */3 * * *'")));
    assert.ok(c.problems.some(p => /Daily report for 2026-12-01 was not generated/.test(p)), 'missing report after 10:00 New York');
    const sent = [];
    w.service.env = {IDENTITY_ENDPOINT: 'http://identity.local/token', IDENTITY_HEADER: 'h', MNEMBA_EMAIL_ENDPOINT: 'https://acs-x.unitedstates.communication.azure.com', MNEMBA_EMAIL_SENDER: 'DoNotReply@x.azurecomm.net', MNEMBA_REPORT_RECIPIENTS: 'a@example.com', MNEMBA_EMAIL_POLL_MS: '1'};
    const fetcher = async (url, init = {}) => { if (String(url).startsWith('http://identity.local')) return Response.json({access_token: 't'}); if (String(url).includes('/emails:send')) { sent.push(JSON.parse(init.body).content.subject); return Response.json({id: 'op', status: 'Running'}, {status: 202}); } if (String(url).includes('/emails/operations/')) return Response.json({status: 'Succeeded'}); throw Error('unexpected ' + url); };
    const a = await watchdogStage(w.service, {fetcher}); assert.equal(a.state, 'problems'); assert.equal(sent.length, 1); assert.match(sent[0], /Mnemba alert/);
    w.set(now + 3600000); const b = await watchdogStage(w.service, {fetcher}); assert.equal(b.email, 'already-alerted'); assert.equal(sent.length, 1, 'no repeated alert for the same problems');
    assert.ok((await w.store.cache('watchdog:last'))?.data?.problems?.length);
  } finally { w.sqlite.close(); }
});

test('grading: a short kickoff delay keeps a genuine pre-match forecast; earlier moves and long delays stay void', async () => {
  const {ModelLab} = await import('../../lib/football/model-lab.mjs');
  const w = await world('2026-11-30T12:00:00Z');
  try {
    const T = Date.parse('2026-11-29T15:00:00Z'), cases = [[9501, 30 * 60000 + 17000, 'graded'], [9502, 5 * 3600000, 'void'], [9503, -3600000, 'void'], [9504, 0, 'graded']];
    for (const [id, shift] of cases) {
      const f = normalizeFixture('api-football', apiFixture(id, 'FT', new Date(T + shift).toISOString(), id, id + 1)); await w.service.saveFixtures([f]);
      await w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', `fc-${id}`, f.id, 'poisson-temporal-1', T - 7200000, T, T - 7200000, 1, JSON.stringify({probabilities: [0.5, 0.3, 0.2], expectedGoals: [1.4, 1.0]}), '{}');
    }
    await new ModelLab(w.service).grade();
    for (const [id, , want] of cases) { const a = await w.store.one('SELECT state FROM analysis_grade_audit WHERE forecast_id=? ORDER BY recorded_at DESC LIMIT 1', `fc-${id}`); assert.equal(a?.state, want, `fixture ${id}`); }
    assert.ok(await w.store.one("SELECT id FROM analysis_grades WHERE id='fc-9501'"));
  } finally { w.sqlite.close(); }
});

test('experiment freeze: evaluation starts at the stored parameter creation time, not the nominal cutoff', async () => {
  const w = await world('2026-11-20T00:00:00Z');
  try {
    const fx = [];
    for (let i = 0; i < 220; i++) fx.push(normalizeFixture('api-football', apiFixture(30000 + i, 'FT', new Date(Date.parse('2026-10-01T12:00:00Z') + i * 4 * 3600000).toISOString(), 100 + (i % 40), 200 + (i % 37))));
    const early = normalizeFixture('api-football', apiFixture(39998, 'FT', new Date(SHADOW_POLICY.freezeAt + 20 * 3600000).toISOString(), 100, 200));
    const late = normalizeFixture('api-football', apiFixture(39999, 'FT', new Date(SHADOW_POLICY.freezeAt + 22 * 3600000).toISOString(), 101, 201));
    await w.service.saveFixtures([...fx, early, late]);
    const put = (f, asOf, xg) => w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', `${f.id}-${asOf}`, f.id, 'poisson-temporal-1', asOf, f.startsAt, asOf, 1, JSON.stringify({expectedGoals: xg}), '{}');
    for (const [i, f] of fx.entries()) await put(f, f.startsAt - 3600000, i % 2 ? [2.1, 0.7] : [1.0, 1.3]);
    await put(early, SHADOW_POLICY.freezeAt + 3600000, [2.0, 0.6]);      // after the nominal cutoff, before parameters existed
    w.set(SHADOW_POLICY.freezeAt + 13 * 3600000);                         // parameters actually written at 13:00
    const p = await shadowPolicyParameters(w.store);
    assert.equal(p.createdAt, w.now()); assert.match(p.paramHash, /^[0-9a-f]{64}$/); assert.equal(p.dataCutoff, SHADOW_POLICY.freezeAt);
    await put(late, SHADOW_POLICY.freezeAt + 14 * 3600000, [2.0, 0.6]);
    w.set(SHADOW_POLICY.freezeAt + 30 * 3600000);
    const ev = await shadowPolicyEvaluation(w.store, SHADOW_POLICY.freezeAt - 86400000, w.now());
    assert.equal(ev.cohortStart, p.createdAt); assert.equal(ev.forecasts, 1, 'the forecast made before the parameters existed is not counted');
  } finally { w.sqlite.close(); }
});

test('watchdog: deadline-aware forecast check and a single recovery notice after an alert', async () => {
  const w = await world('2026-12-02T16:00:00Z');
  try {
    const now = w.now(), run = (cron, at) => w.store.run('INSERT INTO cron_runs(id,cron,scheduled_at,started_at,finished_at,state,payload) VALUES(?,?,?,?,?,?,?)', `${cron}:${at}`, cron, at, at, at + 60000, 'success', '[]');
    for (const [c, ago] of [['0 * * * *', 0.5], ['20 */3 * * *', 2], ['40 3 * * *', 12]]) await run(c, now - ago * 3600000);
    await w.store.run("INSERT INTO daily_reports(id,report_date,timezone,version,generated_at,policy,payload) VALUES('r','2026-12-01','America/New_York',1,?,'p','{}')", now - 3 * 3600000);
    w.set(now - 3 * 3600000); const soon = normalizeFixture('api-football', apiFixture(9901, 'NS', new Date(now + 60 * 60000).toISOString(), 801, 802)), other = normalizeFixture('api-football', apiFixture(9902, 'NS', new Date(now + 30 * 3600000).toISOString(), 803, 804)); await w.service.saveFixtures([soon, other]); w.set(now);
    await w.store.run('UPDATE fixtures SET updated_at=?', now);  // feeds fresh; one unrelated forecast just captured
    await w.store.run("INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES('fc-other',?,'poisson-temporal-1',?,?,?,1,'{}','{}')", other.id, now, other.startsAt, now);
    const c = await watchdogChecks(w.store);
    assert.equal(c.info.dueWithin90Min, 1); assert.ok(c.problems.some(p => /kick off within 3 h without a forecast/.test(p)), JSON.stringify(c.problems));
    const sent = [];
    w.service.env = {IDENTITY_ENDPOINT: 'http://identity.local/token', IDENTITY_HEADER: 'h', MNEMBA_EMAIL_ENDPOINT: 'https://acs-x.unitedstates.communication.azure.com', MNEMBA_EMAIL_SENDER: 'DoNotReply@x.azurecomm.net', MNEMBA_REPORT_RECIPIENTS: 'a@example.com', MNEMBA_EMAIL_POLL_MS: '1'};
    const fetcher = async (url, init = {}) => { if (String(url).startsWith('http://identity.local')) return Response.json({access_token: 't'}); if (String(url).includes('/emails:send')) { sent.push(JSON.parse(init.body).content.subject); return Response.json({id: 'op', status: 'Running'}, {status: 202}); } if (String(url).includes('/emails/operations/')) return Response.json({status: 'Succeeded'}); throw Error('unexpected ' + url); };
    await watchdogStage(w.service, {fetcher}); assert.equal(sent.length, 1); assert.match(sent[0], /alert/);
    await w.store.run("INSERT INTO analysis_processing(batch_id,fixture_id,state,payload,attempted_at) VALUES('b',?,'abstained','{\"reason\":\"Three recorded results per team are needed\"}',?)", soon.id, now + 60000);
    w.set(now + 120000);
    const r = await watchdogStage(w.service, {fetcher}); assert.equal(r.state, 'recovered', JSON.stringify(r.problems)); assert.equal(sent.length, 2); assert.match(sent[1], /recovered/);
    const again = await watchdogStage(w.service, {fetcher}); assert.equal(again.state, 'healthy'); assert.equal(sent.length, 2, 'the recovery notice is sent once');
  } finally { w.sqlite.close(); }
});
