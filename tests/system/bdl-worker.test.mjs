// Unattended BALLDONTLIE trial worker (2026-12-09): replaces operator laptop loops. Collection and normalisation run
// from the job's own schedule under leases; normalisation yields to the hourly forecasting run and to database
// pressure, stops at its deadline and is recorded as unfinished; every pass logs what it did, skipped and failed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {saveRaw, ensureCollectState, setCollectState} from '../../lib/basketball/bdl-collect.mjs';
import {normalizeBdl, NormalizeDeadline} from '../../lib/basketball/bdl-normalize.mjs';
import {runTrialWorker, bdlOpsView, opsLines, WORKER} from '../../lib/basketball/bdl-worker.mjs';

const H = 3600000, T0 = Date.parse('2026-12-09T02:05:00Z');
const fm = (o = {}) => ({id: 1, season: 2025, home_team_id: 5, away_team_id: 14, date: '2026-05-24T15:00:00.000Z', status: 'STATUS_FULL_TIME', status_state: 'final', status_detail: 'FT', home_score: 0, away_score: 3, first_half_home_score: 0, first_half_away_score: 2, second_half_home_score: 0, second_half_away_score: 1, ...o});
async function setup() {
  const db = database(); let t = T0; db.store.now = () => t; await db.store.init(); const s = db.store;
  await ensureCollectState(s, {cutoffAt: Date.parse('2026-12-14T12:00:00Z'), computeCapSeconds: 540000});
  const raw = async (data, params = 'p') => { await saveRaw(s, {path: '/epl/v2/matches', params, status: 200, body: JSON.stringify({data})}); };
  return {db, s, raw, at: v => { t = v; }};
}
const fakes = () => { const calls = {collect: [], normalize: []}; return {calls,
  collectRun: async a => { calls.collect.push(a); return {tasks: 3, requests: 3}; },
  normalizeRun: async a => { calls.normalize.push(a); return {version: 'v', at: 1, byLeague: {epl: {validatedRecords: 2}}}; }}; };

test('collects for the whole pass when normalisation is not due, and logs the pass', async () => {
  const {db, s} = await setup();
  try {
    const f = fakes(), out = await runTrialWorker(s, {...f, startedAt: T0, clock: () => T0, pressure: async () => ({busy: false})});
    assert.equal(f.calls.collect[0].stopAt, T0 + WORKER.budgetMs, 'no normalisation due: the whole budget is collection');
    assert.equal(f.calls.normalize.length, 0); assert.equal(out.outcome, 'success');
    assert.match(out.skipped.join(), /normalisation: no new evidence/);
    const row = await s.one('SELECT outcome, finished_at FROM bdl_ops_runs'); assert.equal(row.outcome, 'success'); assert.ok(row.finished_at);
  } finally { db.sqlite.close(); }
});

test('due normalisation reserves time after collection, yields to the hourly run, and is never reported complete when cut short', async () => {
  const {db, s, raw} = await setup();
  try {
    await raw([fm()]);
    let f = fakes(), out = await runTrialWorker(s, {...f, startedAt: T0, clock: () => T0, pressure: async () => ({busy: true, hourly: true})});
    assert.equal(f.calls.collect[0].stopAt, T0 + WORKER.budgetMs - WORKER.normalizeReserveMs, 'collection leaves room for normalisation');
    assert.equal(f.calls.normalize.length, 0); assert.match(out.skipped.join(), /database busy \(hourly forecasting run active\); retried next hour/);
    f = fakes(); out = await runTrialWorker(s, {...f, startedAt: T0 + H, clock: () => T0 + H, pressure: async () => ({busy: false})});
    assert.equal(f.calls.normalize.length, 1); assert.equal(out.normalize.state, 'complete'); assert.deepEqual(out.normalize.validated, {epl: 2});
    out = await runTrialWorker(s, {...fakes(), normalizeRun: async () => { throw new NormalizeDeadline(); }, startedAt: T0 + 2 * H, clock: () => T0 + 2 * H, pressure: async () => ({busy: false})});
    assert.equal(out.outcome, 'unfinished'); assert.equal(out.normalize.state, 'unfinished');
    assert.equal((await s.one("SELECT COUNT(*) n FROM sync_locks WHERE id='bdl-normalize'")).n, 0, 'lease released');
    out = await runTrialWorker(s, {...fakes(), collectRun: async () => { throw new Error('boom postgres://user:pw@host/db'); }, startedAt: T0 + 3 * H, clock: () => T0 + 3 * H, pressure: async () => ({busy: false})});
    assert.equal(out.outcome, 'error'); assert.doesNotMatch(out.errors.join(), /pw@/, 'connection strings never logged');
    const v = await bdlOpsView(s, T0 + 4 * H);
    assert.equal(v.runs24h, 4); assert.deepEqual(v.outcomes, {success: 2, unfinished: 1, error: 1});
    const before = await bdlOpsView(s, T0 + 2 * H + 1);
    assert.equal(before.runs24h, 3, 'a pass that starts after the report time is not counted'); assert.equal(before.lastRun.outcome, 'unfinished');
    const line = opsLines(v).join(); assert.match(line, /4 passes in 24 h/); assert.match(line, /Failures: collection: boom/); assert.match(line, /database busy/);
  } finally { db.sqlite.close(); }
});

test('after the cutoff: no collection, one final normalisation, then nothing to do', async () => {
  const {db, s, raw} = await setup();
  try {
    await raw([fm()]); await setCollectState(s, 'stopped', 'cutoff reached');
    let f = fakes(), out = await runTrialWorker(s, {...f, normalizeRun: async a => { await s.upsert('bdl_normalize_runs', {id: 'n1', version: 'v', at: T0 + 1, payload: '{}'}); f.calls.normalize.push(a); return {version: 'v', at: T0 + 1, byLeague: {}}; }, startedAt: T0, clock: () => T0, pressure: async () => ({busy: false})});
    assert.equal(f.calls.collect.length, 0); assert.match(out.skipped.join(), /collection: stopped \(cutoff reached\)/); assert.equal(f.calls.normalize.length, 1, 'final pass even though < 4 h since the last');
    f = fakes(); out = await runTrialWorker(s, {...f, startedAt: T0 + H, clock: () => T0 + H, pressure: async () => ({busy: false})});
    assert.equal(f.calls.normalize.length, 0); assert.match(out.skipped.join(), /no new evidence/);
  } finally { db.sqlite.close(); }
});

test('a worker-status failure is printed, not dropped', () => {
  assert.match(opsLines({error: 'relation missing'}).join(), /status unavailable for this report \(relation missing\)/);
});

test('stale collection is flagged in the report line', () => {
  const line = opsLines({runs24h: 0, outcomes: {}, lastRun: null, lastCollectedAt: '2026-12-08T20:00Z', lastCollectedHoursAgo: 6, lastNormalizedAt: 'never', lastNormalizedHoursAgo: 30, pendingTasks: 5, oldestPendingHours: 9, skipped: {}, errors: []}).join();
  assert.match(line, /ATTENTION: no successful collection for 6 h; no normalisation for 30 h/);
});

test('normalisation rewrites only changed rows and stops at its deadline', async () => {
  const {db, s, raw, at} = await setup();
  try {
    await raw([fm({id: 1}), fm({id: 2})]);
    await normalizeBdl(s);
    const stamp = async id => (await s.one('SELECT normalized_at FROM bdl_matches WHERE ext_id=?', id)).normalized_at;
    const a1 = await stamp(1), a2 = await stamp(2);
    at(T0 + H); await raw([fm({id: 2, home_score: 1, second_half_home_score: 1})], 'q');
    await normalizeBdl(s);
    assert.equal(await stamp(1), a1, 'unchanged row not rewritten'); assert.notEqual(await stamp(2), a2, 'changed row rewritten');
    await assert.rejects(normalizeBdl(s, {stopAt: Date.now() - 1}), NormalizeDeadline);
  } finally { db.sqlite.close(); }
});
