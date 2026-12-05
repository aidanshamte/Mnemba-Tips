// Forecasting stall (production alert 2026-12-05 "No forecast captured for 184 min"). On a busy matchday the stages
// before forecasting used the whole stage window, so the models stage started after its own deadline, captured nothing
// in 8 of 10 hourly runs and never refreshed the late-discovery rating snapshot; each scheduler page then re-graded all
// 20,297 stored forecasts and pushed the run past its deadline. The watchdog alerted on elapsed time since the last
// insertion instead of on overdue work and stage health.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {ModelLab, RATINGS_CACHE} from '../../lib/football/model-lab.mjs';
import {watchdogChecks, watchdogStage, stageVerdict} from '../../lib/football/watchdog.mjs';
import {CRON_JOBS} from '../../lib/football/scheduled.mjs';
import {normalizeGame, normalizeTeam, saveGames} from '../../lib/basketball/balldontlie.mjs';

const H = 3600000;
async function world(start) { const db = database(); let t = Date.parse(start); db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, {}); await service.initialize(); return {...db, service, set: x => { t = x; }, now: () => t}; }
const history = w => w.service.saveFixtures(Array.from({length: 40}, (_, i) => normalizeFixture('api-football', apiFixture(1200 + i, 'FT', `2026-09-${String(1 + (i % 18)).padStart(2, '0')}T12:00:00Z`))));
const hourlyRun = (w, at, jobs) => w.store.run('INSERT INTO cron_runs(id,cron,scheduled_at,started_at,finished_at,state,payload) VALUES(?,?,?,?,?,?,?)', `0 * * * *:${at}`, '0 * * * *', at, at, at + 240000, 'partial', JSON.stringify(jobs));
const failedRun = [{job: 'fixtures', state: 'success', endS: 90}, {job: 'analysis-states', state: 'success', endS: 160}, {job: 'models', state: 'error', error: 'Scheduled run deadline exceeded'}];
const goodRun = [{job: 'fixtures', state: 'success', endS: 8}, {job: 'models', state: 'incomplete', endS: 120, result: {processed: 12, stoppedEarly: false}}];

test('forecasting comes before the long optional stages; basketball forecasting before the optional ones', () => {
  const h = CRON_JOBS['0 * * * *'], at = j => h.indexOf(j);
  for (const j of ['analysis-states', 'identity-link', 'fivedollar', 'basketball', 'snapshots', 'ai-shadow', 'media']) assert.ok(at('models') < at(j), `models before ${j}`);
  for (const j of ['snapshots', 'ai-shadow', 'media']) assert.ok(at('basketball') < at(j), `basketball before ${j}`);
  assert.ok(at('watchdog') < at('models'), 'the watchdog still runs even when forecasting uses the rest of the run');
});

test('a starved forecasting stage still forecasts approaching kickoffs and refreshes the late-discovery snapshot', async () => {
  const w = await world('2026-09-20T12:00:00Z');
  try {
    await history(w);
    const soon = normalizeFixture('api-football', apiFixture(1300, 'NS', '2026-09-20T14:00:00Z'));
    await w.service.saveFixtures([soon]);
    // Scheduled run: 240 s deadline; earlier stages already used the stage window (its deadline passed 5 s ago).
    w.service.runDeadline = w.now() + 100000;
    const r = await new ModelLab(w.service).update({stopAt: w.now() - 5000});
    assert.ok(r.processed >= 1 && r.captured >= 1, `approaching kickoff forecast despite a passed stage deadline: ${JSON.stringify({processed: r.processed, captured: r.captured, stoppedEarly: r.stoppedEarly})}`);
    assert.ok(await w.store.one('SELECT id FROM analysis_forecasts WHERE fixture_id=? AND as_of<kickoff_at', soon.id), 'saved before kickoff');
    const snap = (await w.store.cache(RATINGS_CACHE))?.data;
    assert.equal(snap?.asOf, w.now(), 'rating snapshot refreshed although the stage window had passed');
    // A second scheduler page in the same run does not grade again.
    const again = await new ModelLab(w.service).update({stopAt: w.now() - 5000});
    assert.equal(again.graded, 'done-this-run');
    // No time left at all: settlement is deferred, never cut off mid-way by the run deadline.
    w.service.runDeadline = w.now() + 30000; delete w.service._settledRun;
    assert.equal((await new ModelLab(w.service).update({stopAt: w.now()})).graded, 'deferred');
  } finally { w.sqlite.close(); }
});

test('grading keeps its rules (every forecast re-checked, append-only audit) with a constant number of lookups', async () => {
  const w = await world('2026-11-30T12:00:00Z');
  try {
    const put = async (id, kickoff) => {
      const f = normalizeFixture('api-football', apiFixture(id, 'FT', new Date(kickoff).toISOString(), id, id + 1)); await w.service.saveFixtures([f]);
      await w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', `fc-${id}`, f.id, 'poisson-temporal-1', kickoff - 2 * H, kickoff, kickoff - 2 * H, 1, JSON.stringify({probabilities: [0.5, 0.3, 0.2], expectedGoals: [1.4, 1.0]}), '{}');
      return f;
    };
    const fx = [];
    for (let k = 0; k < 12; k++) fx.push(await put(9800 + k, w.now() - (2 + 3 * k) * 24 * H));
    const lab = new ModelLab(w.service), audits = id => w.store.one('SELECT COUNT(*) n FROM analysis_grade_audit WHERE forecast_id=?', id).then(r => Number(r.n));
    let lookups = 0; const one = w.store.one.bind(w.store); w.store.one = (...a) => { lookups++; return one(...a); };
    await lab.grade(); w.store.one = one;
    assert.ok(lookups <= 2, `per-forecast lookups removed (${lookups} single-row queries for 12 forecasts)`);
    for (let k = 0; k < 12; k++) assert.equal(await audits(`fc-${9800 + k}`), 1, 'every forecast decided once');
    await lab.grade();
    assert.equal(await audits('fc-9811'), 1, 'unchanged decision: no new revision');
    const old = fx[11]; await w.store.run('UPDATE fixtures SET payload=?,home_score=3 WHERE id=?', JSON.stringify({...old, homeScore: 3, awayScore: 1}), old.id);
    w.set(w.now() + 1000); await lab.grade();
    assert.equal(await audits('fc-9811'), 2, 'a corrected result 35 days later is still revised (append-only)');
    const a = await w.store.one('SELECT payload FROM analysis_grade_audit WHERE forecast_id=? ORDER BY recorded_at DESC LIMIT 1', 'fc-9811');
    assert.equal(JSON.parse(a.payload).homeScore, 3);
  } finally { w.sqlite.close(); }
});

test('watchdog: no alert on elapsed time alone; stage failure and overdue work alert with sport, count, oldest item, last success and reason; one recovery notice', async () => {
  const w = await world('2026-12-05T19:00:00Z');
  try {
    const now = w.now();
    for (const [c, ago] of [['20 */3 * * *', 2], ['40 3 * * *', 12]]) await w.store.run('INSERT INTO cron_runs(id,cron,scheduled_at,started_at,finished_at,state,payload) VALUES(?,?,?,?,?,?,?)', `${c}:x`, c, now - ago * H, now - ago * H, now - ago * H + 60000, 'success', '[]');
    await w.store.run("INSERT INTO daily_reports(id,report_date,timezone,version,generated_at,policy,payload) VALUES('r','2026-12-04','America/New_York',1,?,'p','{}')", now - 10 * H);
    // Healthy stage, no eligible work due, last forecast 4 h ago: the old elapsed-time alarm must not fire.
    for (const k of [1, 2, 3]) await hourlyRun(w, now - k * H, goodRun);
    const f = normalizeFixture('api-football', apiFixture(9901, 'NS', new Date(now + 30 * H).toISOString(), 801, 802)); await w.service.saveFixtures([f]);
    await w.store.run('UPDATE fixtures SET updated_at=?', now);
    await w.store.run("INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES('fc',?,'poisson-temporal-2',?,?,?,1,'{}','{}')", f.id, now - 4 * H, f.startsAt, now - 4 * H);
    await w.store.putCache(RATINGS_CACHE, {asOf: now - H, ratings: {}}, 6 * H);
    let c = await watchdogChecks(w.store);
    assert.deepEqual(c.problems, [], 'no eligible work overdue and the stage is healthy: no alert');
    assert.equal(c.info.lastCaptureMin, 240);
    // Three consecutive failed forecasting stages and an expired snapshot: an actionable alert.
    for (const k of [1, 2, 3]) await w.store.run('UPDATE cron_runs SET payload=? WHERE id=?', JSON.stringify(failedRun), `0 * * * *:${now - k * H}`);
    await w.store.putCache(RATINGS_CACHE, {asOf: now - 6 * H, ratings: {}}, 6 * H);
    // An eligible match listed 3 h ago, kicking off in 80 minutes, without a forecast.
    w.set(now - 3 * H); const soon = normalizeFixture('api-football', apiFixture(9902, 'NS', new Date(now + 80 * 60000).toISOString(), 803, 804)); await w.service.saveFixtures([soon]); w.set(now);
    await w.store.run('UPDATE fixtures SET updated_at=?', now);
    c = await watchdogChecks(w.store);
    const fb = c.problems.find(p => p.startsWith('Football forecasting'));
    assert.ok(fb, JSON.stringify(c.problems));
    for (const want of [/1 overdue match\(es\) kick off within 3 h without a forecast/, /oldest waiting: Team 803 v Team 804, kickoff 12-05 20:20 UTC/, /failed in 3 consecutive hourly run\(s\) \(latest: error: Scheduled run deadline exceeded\)/, /last successful forecasting stage: none in 24 h/, /rating snapshot 6 h old/]) assert.match(fb, want);
    assert.ok(!c.problems.some(p => /No forecast captured/.test(p)));
    const sent = [];
    w.service.env = {IDENTITY_ENDPOINT: 'http://identity.local/token', IDENTITY_HEADER: 'h', MNEMBA_EMAIL_ENDPOINT: 'https://acs-x.unitedstates.communication.azure.com', MNEMBA_EMAIL_SENDER: 'DoNotReply@x.azurecomm.net', MNEMBA_REPORT_RECIPIENTS: 'a@example.com', MNEMBA_EMAIL_POLL_MS: '1'};
    const fetcher = async (url, init = {}) => { if (String(url).startsWith('http://identity.local')) return Response.json({access_token: 't'}); if (String(url).includes('/emails:send')) { sent.push(JSON.parse(init.body).content); return Response.json({id: 'op', status: 'Running'}, {status: 202}); } if (String(url).includes('/emails/operations/')) return Response.json({status: 'Succeeded'}); throw Error('unexpected ' + url); };
    await watchdogStage(w.service, {fetcher}); assert.equal(sent.length, 1); assert.match(sent[0].plainText ?? JSON.stringify(sent[0]), /Football forecasting/);
    // Next hour: same fault, different counts and names: no repeated alert.
    w.set(now + H); await hourlyRun(w, now, failedRun);
    assert.equal((await watchdogStage(w.service, {fetcher})).email, 'already-alerted'); assert.equal(sent.length, 1);
    // Genuine recovery: the stage succeeds, the snapshot is fresh and the match got a forecast.
    await hourlyRun(w, now + H - 60000, goodRun); await w.store.putCache(RATINGS_CACHE, {asOf: now + H - 30000, ratings: {}}, 6 * H);
    await w.store.run("INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES('fc2',?,'poisson-temporal-2',?,?,?,1,'{}','{}')", soon.id, now + 10 * 60000, soon.startsAt, now + 10 * 60000);
    w.set(now + H + 120000);
    const r = await watchdogStage(w.service, {fetcher}); assert.equal(r.state, 'recovered', JSON.stringify(r.problems)); assert.equal(sent.length, 2);
    assert.equal((await watchdogStage(w.service, {fetcher})).state, 'healthy'); assert.equal(sent.length, 2, 'one recovery notice');
  } finally { w.sqlite.close(); }
});

test('watchdog: basketball games without a production prediction close to tip-off are overdue; stage verdicts', async () => {
  const w = await world('2026-12-05T19:00:00Z');
  try {
    const now = w.now(), team = (id, n) => ({id, full_name: `Team ${n}`, name: n, abbreviation: n.slice(0, 3).toUpperCase(), city: n, conference: 'East', division: 'Atlantic'});
    for (const t of [team(1, 'Alpha'), team(2, 'Beta')]) await w.store.upsert('basketball_teams', {...normalizeTeam(t), updated_at: now});
    const g = {id: 77, datetime: new Date(now + 5 * H).toISOString(), date: '2026-12-06', status: 'NS', period: 0, season: 2026, home_team: team(1, 'Alpha'), visitor_team: team(2, 'Beta'), home_team_score: 0, visitor_team_score: 0};
    await saveGames(w.store, [normalizeGame(g, now)]);
    await w.store.upsert('update_jobs', {id: 'basketball', interval_ms: 1800000, last_attempt: now - 9 * H, last_success: now - 9 * H, next_run: now - 8 * H, state: 'success', error: null, payload: '{}'});
    await hourlyRun(w, now - H, [{job: 'fixtures', state: 'success', endS: 90}, {job: 'models', state: 'error', error: 'Scheduled run deadline exceeded'}]);
    const c = await watchdogChecks(w.store), bb = c.problems.find(p => p.startsWith('Basketball forecasting'));
    assert.ok(bb, JSON.stringify(c.problems));
    assert.match(bb, /1 overdue game\(s\)/); assert.match(bb, /oldest waiting: Team Beta at Team Alpha/); assert.match(bb, /reason: not reached before the run deadline \(last stage 'models' ended at \? s\)/);
    // A recorded abstention is a reason, not overdue work.
    await w.store.putCache('bball:abstain:balldontlie:77', {at: now, reason: 'Too few games'}, 864e5);
    await w.store.upsert('update_jobs', {id: 'basketball', interval_ms: 1800000, last_attempt: now - H, last_success: now - H, next_run: now, state: 'success', error: null, payload: '{}'});
    assert.ok(!(await watchdogChecks(w.store)).problems.some(p => p.startsWith('Basketball')));
    assert.deepEqual(stageVerdict({payload: JSON.stringify([{job: 'fixtures', endS: 135}, {job: 'models', state: 'incomplete', result: {processed: 0, stoppedEarly: true}}])}, 'models'), {ok: false, reason: 'no time left: earlier stages ended at 135 s, after the forecasting window'});
    assert.deepEqual(stageVerdict({payload: JSON.stringify([{job: 'models', state: 'not-due'}])}, 'models'), {skip: true});
  } finally { w.sqlite.close(); }
});
