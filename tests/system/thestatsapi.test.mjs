// TheStatsAPI trial collector: shared atomic budget, leased resumable queue, documented error handling, raw retention,
// validation (missing is not zero) and cross-provider checks. The provider is a local fake; no network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {gzipSync} from 'node:zlib';
import {database} from '../football-db.mjs';
import {teamMatch, TsaClient, TsaStop, collect, crossCheck, enqueue, ensureBudget, leaseTask, normalizeStats, readRaw, reserveRequest, seasonCompleteness, setBudgetState, tsaOpsView, validateStats} from '../../lib/football/thestatsapi.mjs';

const KEY = 'test-key-never-stored-0123456789abcd';
const T0 = Date.parse('2026-12-06T10:00:00Z');
async function world({quota = 500, reserve = 50, used = 1, cutoff = '2026-12-12T12:00:00Z'} = {}) {
  const db = database(); let t = T0; db.store.now = () => t; await db.store.init();
  await ensureBudget(db.store, {quota, reserve, cutoffAt: Date.parse(cutoff), used});
  return {...db, s: db.store, tick: ms => { t += ms; }, at: x => { t = Date.parse(x); }};
}
const stat = (h, a, h1, a1) => ({all: {home: h, away: a}, first_half: h1 == null ? null : {home: h1, away: a1}, second_half: h1 == null ? null : {home: h - h1, away: a - a1}});
const statsBody = (over = {}) => ({data: {match_id: 'x', overview: {ball_possession: stat(55, 45), expected_goals: {all: {home: 1.42, away: 0.61}}, total_shots: stat(14, 7, 6, 3), shots_on_target: stat(5, 2), corner_kicks: stat(7, 3, 4, 1), fouls: stat(10, 12, 5, 6), yellow_cards: stat(2, 0, 1, 0), red_cards: stat(0, 0, 0, 0), big_chances: stat(2, 1)}, shots: {}, ...over}, meta: {detailed_stats: 'available'}});
const match = (i, extra = {}) => ({id: `mt_${i}`, competition_id: 'comp_1', season_id: 'sn_1', matchday: 1 + (i % 38), stage: 'regular', status: 'finished', utc_date: new Date(Date.parse('2025-08-15T19:00:00Z') + i * 86400000).toISOString(), home_team: {id: `tm_h${i}`, name: `Home ${i}`}, away_team: {id: `tm_a${i}`, name: `Away ${i}`}, score: {home: i % 4, away: i % 3}, xg_available: true, ...extra});

/** Fake provider: routes → {status, body, headers}; counts the quota like the provider does. */
function fakeApi({remaining = 499, routes = {}, total = 250} = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    assert.equal(init.headers.Authorization, `Bearer ${KEY}`);
    const u = new URL(url); calls.push(u.pathname + u.search);
    const custom = Object.entries(routes).find(([k]) => u.pathname.endsWith(k));
    let r = custom ? (typeof custom[1] === 'function' ? custom[1](u, calls.length) : custom[1]) : null;
    if (!r && u.pathname.endsWith('/football/matches')) {
      const page = Number(u.searchParams.get('page')), per = Number(u.searchParams.get('per_page'));
      const pages = Math.ceil(total / per);
      r = page > pages ? {status: 400, body: {error: {code: 'PAGE_OUT_OF_RANGE', message: 'x', status_code: 400}}}
        : {status: 200, body: {data: Array.from({length: Math.min(per, total - (page - 1) * per)}, (_, i) => match((page - 1) * per + i)), meta: {page, per_page: per, total, total_pages: pages}}};
    }
    if (!r && /\/stats$/.test(u.pathname)) r = {status: 200, body: statsBody()};
    if (!r && /\/coverage\/leagues\//.test(u.pathname)) r = {status: 200, body: {data: {id: 'comp_1', name: 'League', seasons: [{id: 'sn_1', name: 'League 25/26', status: 'complete', events: {finished: total, total}, data_types: {team_stats: {available: true, coverage_pct: 100}, xg: {available: true, coverage_pct: 99.6}}}, {id: 'sn_0', name: 'League 99/00', status: 'not_loaded', events: {finished: 0, total: 0}, data_types: {}}]}}};
    if (r.status !== 429 || r.body?.error?.code !== 'RATE_LIMITED') remaining--;
    const headers = new Map(Object.entries({'x-monthly-quota-remaining': String(remaining), 'x-monthly-quota-reset': '2027-01-05T23:36:50Z', 'x-ratelimit-remaining': '29', ...(r.headers ?? {})}));
    return {status: r.status, headers: {get: k => headers.get(k.toLowerCase()) ?? null}, text: async () => typeof r.body === 'string' ? r.body : JSON.stringify(r.body)};
  };
  return {fetch, calls, get remaining() { return remaining; }};
}
const client = (w, api, o = {}) => new TsaClient(w.s, {key: KEY, fetch: api.fetch, sleep: async ms => w.tick(ms), perMinute: 1000, random: () => 0.5, ...o});

test('a whole season is paginated, every finished match gets one stats request, and the run is idempotent', async () => {
  const w = await world(), api = fakeApi({total: 250});
  await enqueue(w.s, {kind: 'season', target: 'sn_1', params: {competition_id: 'comp_1', page: 1, stats: true}, priority: 20});
  const r = await collect(w.s, client(w, api));
  assert.equal(r.queueEmpty, true);
  assert.equal(r.matches, 250); assert.equal(r.stats, 250);
  assert.equal(api.calls.filter(c => c.startsWith('/api/football/matches?')).length, 3, 'three 100-per-page list requests');
  assert.ok(api.calls.every(c => !c.includes(KEY)), 'the key never appears in a URL');
  assert.equal(r.requests, 253);
  const b = await w.s.one("SELECT used, server_remaining FROM tsa_budget"); assert.equal(b.used, 254); assert.equal(b.server_remaining, 499 - 253);
  // Rerunning does nothing: all tasks are done; re-enqueueing the same season is a no-op.
  await enqueue(w.s, {kind: 'season', target: 'sn_1', params: {competition_id: 'comp_1', page: 1, stats: true}, priority: 20});
  const again = await collect(w.s, client(w, api));
  assert.equal(again.requests, 0); assert.equal((await w.s.one('SELECT COUNT(*) n FROM tsa_match_stats')).n, 250);
  // Ledger rows never contain the key; raw responses are compressed and checksummed.
  assert.equal((await w.s.all('SELECT * FROM tsa_requests')).filter(x => JSON.stringify(x).includes(KEY)).length, 0);
  const raw = await w.s.one('SELECT id FROM tsa_raw LIMIT 1'); assert.ok((await readRaw(w.s, raw.id)).json);
  await w.s.run("UPDATE tsa_raw SET body_gz=? WHERE id=?", gzipSync('{"tampered":1}').toString('base64'), raw.id);
  await assert.rejects(readRaw(w.s, raw.id), /checksum/);
  const c = await seasonCompleteness(w.s, 'sn_1');
  assert.equal(c.statsStored, 250); assert.equal(c.families.corners, 250); assert.equal(c.matchListComplete, false, 'not called complete without the provider count');
});

test('an interrupted run resumes from the persistent queue; an expired lease returns its task; two workers never share a task', async () => {
  const w = await world(), api = fakeApi({total: 30});
  await enqueue(w.s, {kind: 'season', target: 'sn_1', params: {competition_id: 'comp_1', page: 1, stats: true}, priority: 20});
  const first = await collect(w.s, client(w, api, {maxRequests: 11}));
  assert.equal(first.stopCode, 'RUN_LIMIT'); assert.equal(first.stats, 10);
  assert.equal((await w.s.one("SELECT COUNT(*) n FROM tsa_queue WHERE state='leased'")).n, 0, 'leases released on stop');
  // A crashed worker holding a lease: the task is invisible until the lease expires, then another worker takes it.
  const a = await leaseTask(w.s, 'worker-a'), b = await leaseTask(w.s, 'worker-b');
  assert.notEqual(a.id, b.id);
  w.tick(6 * 60000);
  const c = await leaseTask(w.s, 'worker-c'); assert.ok([a.id, b.id].includes(c.id));
  w.tick(6 * 60000);
  const rest = await collect(w.s, client(w, api));
  assert.equal(rest.queueEmpty, true);
  assert.equal((await w.s.one('SELECT COUNT(*) n FROM tsa_match_stats')).n, 30);
  assert.equal(api.calls.filter(x => x.endsWith('/stats')).length, 30, 'no match fetched twice');
});

test('the reserve is never spent: local cap and provider-reported remaining both stop collection before it', async () => {
  const w = await world({quota: 500, reserve: 50, used: 445}), api = fakeApi({total: 30, remaining: 499});
  await enqueue(w.s, {kind: 'season', target: 'sn_1', params: {competition_id: 'comp_1', page: 1, stats: true}, priority: 20});
  const r = await collect(w.s, client(w, api));
  assert.equal(r.requests, 5); assert.match(r.stoppedBecause, /reserve/);
  // Provider says fewer remain than we think (another consumer of the same key): stop at its number.
  const w2 = await world({used: 1}), api2 = fakeApi({total: 30, remaining: 60});
  await enqueue(w2.s, {kind: 'season', target: 'sn_1', params: {competition_id: 'comp_1', page: 1, stats: true}, priority: 20});
  const r2 = await collect(w2.s, client(w2, api2));
  assert.equal(api2.remaining, 50); assert.match(r2.stoppedBecause, /reserve/);
  // Concurrent reservations are atomic.
  const w3 = await world({quota: 100, reserve: 50, used: 40});
  const got = await Promise.all(Array.from({length: 20}, () => reserveRequest(w3.s)));
  assert.equal(got.filter(x => x.ordinal).length, 10);
  // The budget can be tightened but never loosened by a later run.
  await ensureBudget(w3.s, {quota: 900, reserve: 10, cutoffAt: Date.parse('2027-06-01T00:00:00Z')});
  const b = await w3.s.one('SELECT quota,reserve,cutoff_at FROM tsa_budget'); assert.deepEqual([b.quota, b.reserve, b.cutoff_at], [100, 50, Date.parse('2026-12-12T12:00:00Z')]);
});

test('quota exhaustion and rejected credentials stop collection persistently; trial cutoff and pause refuse requests', async () => {
  for (const [status, code] of [[429, 'USAGE_LIMIT_EXCEEDED'], [401, 'UNAUTHORIZED'], [403, 'KEY_REVOKED']]) {
    const w = await world(), api = fakeApi({routes: {'/stats': {status, body: {error: {code, message: 'x', status_code: status}}}}, total: 5});
    await enqueue(w.s, {kind: 'season', target: 'sn_1', params: {competition_id: 'comp_1', page: 1, stats: true}, priority: 20});
    const r = await collect(w.s, client(w, api));
    assert.equal(r.stopCode, code);
    assert.equal((await w.s.one('SELECT state FROM tsa_budget')).state, 'stopped');
    const again = await collect(w.s, client(w, api)); assert.equal(again.requests, 0, `${code}: no retry after stop`);
    assert.equal(api.calls.filter(x => x.endsWith('/stats')).length, 1);
  }
  const w = await world(); w.at('2026-12-12T11:50:00Z');
  assert.match((await reserveRequest(w.s)).refused, /trial cutoff/);
  const w2 = await world(); await setBudgetState(w2.s, 'paused', 'operator');
  assert.match((await reserveRequest(w2.s)).refused, /paused/);
  await setBudgetState(w2.s, 'run'); assert.ok((await reserveRequest(w2.s)).ordinal);
  assert.throws(() => new TsaClient(w2.s, {key: ''}), TsaStop);
});

test('rate limits honour Retry-After; transient errors retry boundedly; missing stats, add-ons and live matches are recorded, not retried', async () => {
  const w = await world(); let n = 0; const waits = [];
  const api = fakeApi({total: 4, routes: {
    '/mt_0/stats': () => (++n === 1 ? {status: 429, body: {error: {code: 'RATE_LIMITED', message: 'x', status_code: 429}}, headers: {'retry-after': '7'}} : {status: 200, body: statsBody()}),
    '/mt_1/stats': {status: 404, body: {error: {code: 'STATS_NOT_AVAILABLE_AT_SOURCE', message: 'x', status_code: 404}}},
    '/mt_2/stats': {status: 503, body: 'upstream down'},
    '/mt_3/stats': {status: 200, body: '{not json'},
  }});
  await enqueue(w.s, {kind: 'season', target: 'sn_1', params: {competition_id: 'comp_1', page: 1, stats: true}, priority: 20});
  const c = client(w, api, {sleep: async ms => { waits.push(ms); w.tick(ms); }});
  await collect(w.s, c);
  assert.equal(waits[0], 7000, 'Retry-After respected');
  const q = Object.fromEntries((await w.s.all('SELECT target,state,attempts FROM tsa_queue WHERE kind=?', 'stats')).map(r => [r.target, r]));
  assert.equal(q.mt_0.state, 'done'); assert.equal(q.mt_1.state, 'unavailable');
  assert.equal(q.mt_2.state, 'pending', 'transient failure deferred, not dropped');
  assert.equal(api.calls.filter(x => x.endsWith('/mt_2/stats')).length, 3, 'bounded retries');
  assert.equal(api.calls.filter(x => x.endsWith('/mt_1/stats')).length, 1);
  assert.equal(q.mt_3.state, 'pending', 'malformed body is retried later, never stored as empty stats');
  assert.equal(await w.s.one("SELECT id FROM tsa_match_stats WHERE id='mt_3'"), null);
  assert.equal((await w.s.one("SELECT state FROM tsa_match_stats WHERE id='mt_1'")).state, 'unavailable');
  // Add-on restriction marks the capability unavailable and does not stop collection.
  const w2 = await world(), api2 = fakeApi({total: 2, routes: {'/stats': {status: 403, body: {error: {code: 'ADDON_REQUIRED', message: 'x', status_code: 403}}}}});
  await enqueue(w2.s, {kind: 'season', target: 'sn_1', params: {competition_id: 'comp_1', page: 1, stats: true}, priority: 20});
  const r2 = await collect(w2.s, client(w2, api2));
  assert.equal(r2.stopCode, undefined); assert.equal((await w2.s.cache('tsa:capability:stats')).data.available, false);
  assert.equal((await w2.s.one('SELECT state FROM tsa_budget')).state, 'run');
});

test('validation keeps missing apart from zero and quarantines impossible values', () => {
  const ok = normalizeStats(statsBody());
  assert.deepEqual(validateStats(ok), []);
  assert.deepEqual(ok.stats.red_cards.all, {home: 0, away: 0}, 'a real zero stays zero');
  const missing = normalizeStats({data: {overview: {corner_kicks: {all: null, first_half: null, second_half: null}}}, meta: {detailed_stats: 'pending'}});
  assert.equal(missing.stats.corners.all, null); assert.equal(missing.stats.xg, null, 'absent xG is null, never 0');
  const bad = normalizeStats(statsBody({overview: {ball_possession: stat(70, 45), total_shots: stat(3, 2), shots_on_target: stat(5, 1), corner_kicks: {all: {home: 7, away: 3}, first_half: {home: 2, away: 1}, second_half: {home: 2, away: 2}}, yellow_cards: stat(40, 0)}}));
  const issues = validateStats(bad).join('|');
  for (const x of ['possession does not sum', 'shots on target exceed', 'corners halves do not sum', 'yellow_cards.all.home out of range']) assert.ok(issues.includes(x), x);
});

test('malformed list rows are quarantined; scores, corners and cards are cross-checked against other providers', async () => {
  const w = await world();
  const api = fakeApi({routes: {'/football/matches': {status: 200, body: {data: [match(0, {home_team: {id: 'tm_x', name: 'Arsenal'}, away_team: {id: 'tm_y', name: 'Chelsea FC'}, score: {home: 2, away: 1}}), match(1, {home_team: {id: 'tm_z', name: 'Leeds'}, away_team: {id: 'tm_z', name: 'Leeds'}}), match(2, {score: {home: null, away: null}})], meta: {total_pages: 1}}}}});
  await enqueue(w.s, {kind: 'season', target: 'sn_1', params: {competition_id: 'comp_1', page: 1, stats: true}, priority: 20});
  await collect(w.s, client(w, api));
  const st = Object.fromEntries((await w.s.all('SELECT id,state,issues FROM tsa_matches')).map(r => [r.id, r]));
  assert.equal(st.mt_0.state, 'ok'); assert.equal(st.mt_1.state, 'quarantined'); assert.match(st.mt_2.issues, /finished without home_score/);
  // Another provider's record of mt_0 (same day, same teams) with matching score and corners but different cards.
  const day = Date.parse(match(0).utc_date);
  await w.s.run("INSERT INTO countries(id,name,code,flag,payload,updated_at) VALUES('c1','England','GB',NULL,'{}',0) ON CONFLICT DO NOTHING").catch(() => {});
  const fx = {home: {name: 'Arsenal FC'}, away: {name: 'Chelsea'}, corners: {home: 7, away: 3}, cards: {home: {yellow: 1, red: 0}, away: {yellow: 0, red: 0}}};
  await insertFixture(w.s, 'fivedollar:1', 'fivedollar', day + 3600000, 2, 1, fx);
  const r = await crossCheck(w.s, 'sn_1');
  assert.equal(r.scoreAgree, 1); assert.equal(r.cornersAgree, 1); assert.equal(r.cardsCompared, 1); assert.equal(r.cardsAgree, 0);
  assert.equal((await w.s.one("SELECT outcome FROM tsa_checks WHERE id LIKE 'mt_0:cards%'")).outcome, 'disagree');
  await w.s.run('UPDATE fixtures SET home_score=3'); const r2 = await crossCheck(w.s, 'sn_1');
  assert.equal(r2.scoreDisagree, 1); assert.equal((await w.s.one("SELECT state FROM tsa_matches WHERE id='mt_0'")).state, 'quarantined');
  const ops = await tsaOpsView(w.s); assert.equal(ops.configured, true); assert.ok(ops.raw.n > 0); assert.ok(!JSON.stringify(ops).includes(KEY));
});

test('cross-checks never pair different clubs that only share City/United; a mistaken quarantine clears on the next check', async () => {
  // Production 2026-12-06: "Manchester City v Leeds United" was paired with "Leicester City v Sheffield United".
  assert.equal(teamMatch('Manchester City', 'Leicester City FC'), false);
  assert.equal(teamMatch('Manchester United', 'Manchester City'), false);
  assert.equal(teamMatch('Man City', 'Manchester City'), true);
  assert.equal(teamMatch('Newcastle', 'Newcastle United'), true);
  // Production 2026-12-08: Champions League matches were paired with UEFA Youth League fixtures of the same clubs.
  assert.equal(teamMatch('Sabah FK', 'Sabah FK U19'), false);
  assert.equal(teamMatch('RB Leipzig', 'RB Leipzig U19'), false);
  assert.equal(teamMatch('Barcelona', 'Barcelona B'), false);
  assert.equal(teamMatch('Arsenal', 'Arsenal Women'), false);
  assert.equal(teamMatch('Barcelona U19', 'FC Barcelona U19'), true);
  assert.equal(teamMatch('RC Lens', 'Lens'), true);
  const w = await world();
  const api = fakeApi({routes: {'/football/matches': {status: 200, body: {data: [match(0, {home_team: {id: 'tm_x', name: 'Manchester City'}, away_team: {id: 'tm_y', name: 'Leeds United'}, score: {home: 3, away: 2}})], meta: {total_pages: 1}}}}});
  await enqueue(w.s, {kind: 'season', target: 'sn_1', params: {competition_id: 'comp_1', page: 1, stats: true}, priority: 20});
  await collect(w.s, client(w, api));
  const day = Date.parse(match(0).utc_date);
  await insertFixture(w.s, 'openfootball:9', 'openfootball', day, 2, 3, {home: {name: 'Leicester City FC'}, away: {name: 'Sheffield United FC'}});
  const r = await crossCheck(w.s, 'sn_1');
  assert.equal(r.scoreCompared, 0); assert.equal(r.unmatched, 1);
  assert.equal((await w.s.one("SELECT state FROM tsa_matches WHERE id='mt_0'")).state, 'ok');
  // A quarantine left by an earlier (faulty) check is recomputed away.
  await w.s.run("UPDATE tsa_matches SET state='quarantined', issues='[\"score differs from openfootball\"]' WHERE id='mt_0'");
  await w.s.run("INSERT INTO tsa_checks(id,match_id,kind,other_provider,other_id,outcome,detail,checked_at) VALUES('old','mt_0','score','openfootball','openfootball:9','disagree','{}',0)");
  await crossCheck(w.s, 'sn_1');
  assert.deepEqual({...await w.s.one("SELECT state, issues FROM tsa_matches WHERE id='mt_0'")}, {state: 'ok', issues: '[]'});
  assert.equal((await w.s.one('SELECT COUNT(*) n FROM tsa_checks')).n, 0);
});

async function insertFixture(s, id, provider, startsAt, hs, as, payload) {
  const one = async (sql, ...a) => s.run(sql, ...a);
  await one("INSERT INTO competitions(id,provider,external_id,name,payload,updated_at) VALUES('cp','x','1','League','{}',0) ON CONFLICT DO NOTHING");
  await one("INSERT INTO seasons(id,competition_id,year,current,coverage,payload,updated_at) VALUES('se','cp',2025,0,'{}','{}',0) ON CONFLICT DO NOTHING");
  for (const t of ['th', 'ta']) await one(`INSERT INTO football_teams(id,provider,external_id,name,payload,updated_at) VALUES(?,'x',?,?,'{}',0) ON CONFLICT DO NOTHING`, t, t, t);
  await one('INSERT INTO fixtures(id,provider,external_id,competition_id,season_id,home_team_id,away_team_id,starts_at,status,home_score,away_score,label,payload,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)', id, provider, id, 'cp', 'se', 'th', 'ta', startsAt, 'FT', hs, as, 'x', JSON.stringify(payload));
}
