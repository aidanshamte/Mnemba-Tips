// BALLDONTLIE trial collector: shares production's per-minute limit with headroom for live scores, keeps raw evidence
// with checksums, follows cursors, plans batches only for settled matches, stops for good when access ends, and never
// stores the key. The provider is a local fake; no network is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {registerSources} from '../../lib/football/source-registry.mjs';
import {reserveMinute} from '../../lib/basketball/balldontlie.mjs';
import {BdlCollector, BDL_PLANS, BDL_SEEDS, FOOTBALL_LEAGUES, collect, computeAllowance, recordCompute, leaseTask, reindexEntities, enqueue, ensureCollectState, planBatches, queryString, readRaw, setCollectState, bdlCollectView} from '../../lib/basketball/bdl-collect.mjs';

const KEY = 'bdl-test-key-never-stored-0123456789';
const T0 = Date.parse('2026-12-08T10:00:05Z'), CUTOFF = Date.parse('2026-12-14T12:00:00Z');
async function world() {
  const db = database(); let t = T0; db.store.now = () => t; await db.store.init(); await registerSources(db.store);
  await ensureCollectState(db.store, {cutoffAt: CUTOFF, computeCapSeconds: 150 * 3600});
  return {...db, s: db.store, tick: ms => { t += ms; }, at: x => { t = x; }};
}
/** Fake provider. routes: path → (url, n) => {status, body}. Time advances with sleeps only. */
function fake(w, routes) {
  const calls = [];
  const fetch = async (url, init) => {
    assert.equal(init.headers.Authorization, KEY, 'raw key, no Bearer prefix');
    const u = new URL(url); calls.push({path: u.pathname, q: u.searchParams, at: w.s.now()});
    const r = routes[u.pathname]?.(u, calls.length) ?? {status: 404, body: {error: 'not found'}};
    return {status: r.status, headers: {get: k => r.headers?.[k] ?? null}, text: async () => JSON.stringify(r.body)};
  };
  const sleep = async ms => { w.tick(ms); };
  return {calls, client: opts => new BdlCollector(w.s, {key: KEY, fetch, sleep, random: () => 0.5, ...opts})};
}

test('query strings use name[] for arrays, as the docs do', () => {
  assert.equal(decodeURIComponent(queryString({seasons: [2025], game_ids: [1, 2], per_page: 100, cursor: null})), 'seasons[]=2025&game_ids[]=1&game_ids[]=2&per_page=100');
});

test('collector leaves production at least 2 slots a minute (3 while a game is live) and spaces requests 20 s apart', async () => {
  const w = await world();
  const page = n => ({status: 200, body: {data: [{id: n}], meta: {next_cursor: n < 8 ? n + 1 : undefined, per_page: 1}}});
  const f = fake(w, {'/v1/stats': (u, n) => page(n)});
  await enqueue(w.s, {target: 'nba-stats-2025', params: {path: '/v1/stats', query: {seasons: [2025], per_page: 1}}, priority: 25});
  const r = await collect(w.s, f.client());
  assert.equal(r.requests, 8); assert.equal(r.rows, 8); assert.ok(r.queueEmpty);
  for (let i = 1; i < f.calls.length; i++) assert.ok(f.calls[i].at - f.calls[i - 1].at >= 20000, 'spaced 20 s');
  const perMinute = {}; for (const c of f.calls) { const m = Math.floor(c.at / 60000); perMinute[m] = (perMinute[m] ?? 0) + 1; }
  assert.ok(Object.values(perMinute).every(n => n <= 3));
  // Production fills the rest of a busy minute: it still gets 2 slots after the collector took 3.
  const busy = Object.entries(perMinute).find(([, n]) => n === 3);
  if (busy) { w.at(Number(busy[0]) * 60000 + 59000); assert.ok(await reserveMinute(w.s)); assert.ok(await reserveMinute(w.s)); assert.equal(await reserveMinute(w.s), false); }
  // When production already used 3 slots, the collector waits for the next minute.
  const w2 = await world(); for (let i = 0; i < 3; i++) await reserveMinute(w2.s);
  const f2 = fake(w2, {'/v1/stats': () => ({status: 200, body: {data: [], meta: {}}})});
  await enqueue(w2.s, {target: 'x', params: {path: '/v1/stats', query: {}}});
  await collect(w2.s, f2.client());
  assert.ok(Math.floor(f2.calls[0].at / 60000) > Math.floor(T0 / 60000), 'waited for a fresh minute');
  // A live game lowers the collector to 2 a minute.
  const w3 = await world();
  await w3.s.run("INSERT INTO basketball_games(id,provider,external_id,league,season,starts_at,status,home_team_id,away_team_id,postseason,payload,updated_at) VALUES('g','balldontlie','1','NBA',2026,0,'LIVE','a','b',0,'{}',0)");
  for (let i = 0; i < 2; i++) await reserveMinute(w3.s);
  const f3 = fake(w3, {'/v1/stats': () => ({status: 200, body: {data: [], meta: {}}})});
  await enqueue(w3.s, {target: 'x', params: {path: '/v1/stats', query: {}}});
  await collect(w3.s, f3.client());
  assert.ok(Math.floor(f3.calls[0].at / 60000) > Math.floor(T0 / 60000), 'live: production keeps 3');
});

test('raw evidence is compressed, checksummed and free of the key; follow-up batches only for settled finished matches', async () => {
  const w = await world();
  const day = 86400000, matches = [
    {id: 1, date: new Date(T0 - 10 * day).toISOString(), status: 'FullTime'},
    {id: 2, date: new Date(T0 - 9 * day).toISOString(), status: 'FullTime'},
    {id: 3, date: new Date(T0 - 2 * 3600000).toISOString(), status: 'FullTime'},   // not settled yet
    {id: 4, date: new Date(T0 + 2 * day).toISOString(), status: 'Scheduled'},      // future
    {id: 5, date: new Date(T0 - 8 * day).toISOString(), status: 'Postponed'},      // not final
  ];
  const f = fake(w, {
    '/laliga/v1/matches': u => ({status: 200, body: u.searchParams.get('cursor') ? {data: matches.slice(3), meta: {}} : {data: matches.slice(0, 3), meta: {next_cursor: 77}}}),
    '/laliga/v1/team_match_stats': u => ({status: 200, body: {data: u.searchParams.getAll('match_ids[]').flatMap(id => [{match_id: Number(id), team_id: 1, corners: 5}, {match_id: Number(id), team_id: 2, corners: null}]), meta: {}}}),
  });
  await enqueue(w.s, BDL_SEEDS.breadth.find(x => x.target === 'laliga-matches-2025'));
  const r1 = await collect(w.s, f.client());
  assert.equal(r1.requests, 2); assert.equal(r1.entities, 5);
  const plan = {league: 'laliga', path: '/laliga/v1/team_match_stats', idParam: 'match_ids', batch: 25, priority: 20};
  const p1 = await planBatches(w.s, plan);
  assert.deepEqual([p1.entities, p1.tasks], [2, 1]);
  assert.deepEqual(await planBatches(w.s, plan), {entities: 0, skippedNotFinal: 1, tasks: 0}, 'planning is idempotent; the postponed match is skipped');
  await collect(w.s, f.client());
  const call = f.calls.at(-1); assert.deepEqual(call.q.getAll('match_ids[]'), ['1', '2']);
  const raw = await w.s.all('SELECT id FROM bdl_raw');
  assert.equal(raw.length, 3);
  for (const {id} of raw) { const x = await readRaw(w.s, id); assert.equal(x.status, 200); assert.ok(x.json.data); }
  const stats = (await readRaw(w.s, (await w.s.one("SELECT raw_id FROM bdl_requests WHERE path='/laliga/v1/team_match_stats'")).raw_id)).json;
  assert.equal(stats.data[1].corners, null, 'missing stays missing in raw');
  const dump = JSON.stringify(await w.s.all('SELECT * FROM bdl_requests')) + JSON.stringify(await w.s.all('SELECT path, params FROM bdl_raw')) + JSON.stringify(await w.s.all('SELECT * FROM bdl_queue'));
  assert.ok(!dump.includes(KEY), 'key never stored');
  await w.s.run("UPDATE bdl_raw SET body_gz=? WHERE id=?", (await w.s.one('SELECT body_gz FROM bdl_raw WHERE id<>? LIMIT 1', raw[0].id)).body_gz, raw[0].id);
  await assert.rejects(readRaw(w.s, raw[0].id), /checksum/);
  // Plans cover both football competitions and NBA odds/lineups for recent seasons only.
  assert.ok(BDL_PLANS.some(p => p.league === 'ucl' && p.path === '/ucl/v1/match_events'));
  assert.ok(BDL_PLANS.filter(p => p.league === 'nba').every(p => p.season >= 2025));
});

test('the first 401 ends collection for good; production free endpoints keep their own limiter; cutoff stops before sending', async () => {
  const w = await world();
  const f = fake(w, {'/nba/v2/stats/advanced': () => ({status: 401, body: {error: 'Unauthorized'}}), '/v1/stats': () => ({status: 200, body: {data: [], meta: {}}})});
  await enqueue(w.s, {target: 'adv', params: {path: '/nba/v2/stats/advanced', query: {seasons: [2025], period: 0}}, priority: 1});
  await enqueue(w.s, {target: 'stats', params: {path: '/v1/stats', query: {}}, priority: 2});
  const r = await collect(w.s, f.client());
  assert.equal(r.stopCode, 'ACCESS_ENDED'); assert.equal(f.calls.length, 1);
  const st = await w.s.one("SELECT state, reason FROM bdl_collect_state WHERE id='trial'");
  assert.equal(st.state, 'stopped'); assert.match(st.reason, /access ended \(401/);
  assert.equal((await w.s.one("SELECT state FROM bdl_queue WHERE id='list:adv'")).state, 'pending', 'task returned to the queue, not lost');
  await assert.rejects(setCollectState(w.s, 'run', null), /cannot be resumed/);
  const again = await collect(w.s, f.client());
  assert.equal(f.calls.length, 1, 'no further requests'); assert.match(again.stoppedBecause, /stopped/);
  w.tick(60000); assert.ok(await reserveMinute(w.s), 'production limiter unaffected');
  // Cutoff: nothing is sent at or after it, and it can only move earlier.
  const w2 = await world();
  assert.equal(Number((await ensureCollectState(w2.s, {cutoffAt: CUTOFF + 86400000, computeCapSeconds: 150 * 3600})).cutoff_at), CUTOFF);
  assert.equal(Number((await ensureCollectState(w2.s, {cutoffAt: CUTOFF - 86400000, computeCapSeconds: 150 * 3600})).cutoff_at), CUTOFF - 86400000);
  w2.at(CUTOFF - 86400000);
  const f2 = fake(w2, {'/v1/stats': () => ({status: 200, body: {data: [], meta: {}}})});
  await enqueue(w2.s, {target: 's', params: {path: '/v1/stats', query: {}}});
  assert.match((await collect(w2.s, f2.client())).stoppedBecause, /cutoff/); assert.equal(f2.calls.length, 0);
});

test('429 backs off at least 30 s and retries; 5xx retries are bounded and the task returns later', async () => {
  const w = await world();
  const f = fake(w, {'/v1/stats': (u, n) => n === 1 ? {status: 429, body: {}} : {status: 200, body: {data: [{id: 1}], meta: {}}}, '/v2/odds': () => ({status: 503, body: {}})});
  await enqueue(w.s, {target: 'a', params: {path: '/v1/stats', query: {}}, priority: 1});
  await enqueue(w.s, {target: 'b', params: {path: '/v2/odds', query: {dates: ['2026-01-01']}}, priority: 2});
  const r = await collect(w.s, f.client());
  assert.ok(f.calls[1].at - f.calls[0].at >= 30000);
  assert.equal((await w.s.one("SELECT state FROM bdl_queue WHERE id='list:a'")).state, 'done');
  const b = await w.s.one("SELECT state, not_before FROM bdl_queue WHERE id='list:b'");
  assert.equal(b.state, 'pending'); assert.ok(Number(b.not_before) > w.s.now());
  assert.equal(f.calls.filter(c => c.path === '/v2/odds').length, 3, 'three attempts, then later');
  const v = await bdlCollectView(w.s);
  assert.equal(v.state.state, 'run'); assert.equal(v.statuses['503'], 3); assert.ok(r.requests === 5);
});

test('football and basketball rotate by weight, so neither waits for the other; inventory reads one page only', async () => {
  const w = await world();
  for (let i = 0; i < 20; i++) await enqueue(w.s, {target: `f${String(i).padStart(2, '0')}`, params: {path: '/laliga/v1/match_events', query: {}}, priority: 1});
  for (let i = 0; i < 20; i++) await enqueue(w.s, {target: `b${String(i).padStart(2, '0')}`, params: {path: '/v1/stats', query: {}}, priority: 99});
  const lanes = [];
  for (let i = 0; i < 20; i++) { const t = await leaseTask(w.s, 'me'); lanes.push(t.lane); }
  const fb = lanes.filter(x => x === 'football').length;
  assert.ok(fb >= 10 && fb <= 12, `football ${fb} of 20 at weight 55:45, despite basketball's lower priority`);
  const w2 = await world();
  const f = fake(w2, {'/wnba/v1/games': (u, n) => ({status: 200, body: {data: [{id: n}], meta: {next_cursor: n + 1}}})});
  await enqueue(w2.s, BDL_SEEDS.breadth.find(x => x.target === 'wnba-inventory-2025'));
  assert.equal((await collect(w2.s, f.client())).requests, 1);
  // Every requested football competition is seeded; nothing undocumented is.
  assert.deepEqual(FOOTBALL_LEAGUES.map(l => l.league).sort(), ['bundesliga', 'epl', 'fifa', 'laliga', 'ligue1', 'mls', 'seriea', 'ucl']);
  assert.ok(!BDL_SEEDS.breadth.concat(BDL_SEEDS.depth).some(x => /europa|conference|caf|africa/i.test(x.params.path)));
});

test('the compute cap persists across restarts and can only shrink', async () => {
  const w = await world();
  assert.equal(await computeAllowance(w.s, 3000), 3000);
  await recordCompute(w.s, 150 * 3600 - 1000);
  assert.equal(await computeAllowance(w.s, 3000), 1000, 'the last run is shortened');
  await ensureCollectState(w.s, {cutoffAt: CUTOFF, computeCapSeconds: 300 * 3600});
  assert.equal(await computeAllowance(w.s, 3000), 1000, 'a restart with a larger cap does not raise it');
  await recordCompute(w.s, 1000);
  assert.equal(await computeAllowance(w.s, 3000), 0);
});

test('a league that ignores the season filter is walked once; each match keeps its own season', async () => {
  const w = await world();
  // Provider ignores seasons[]: every request returns the full list, newest first, two pages.
  const all = [2026, 2025, 2024].flatMap(season => [1, 2].map(i => ({id: season * 10 + i, season, date: `${season}-09-0${i}T15:00:00Z`, status: 'STATUS_FULL_TIME', status_state: 'final'})));
  const f = fake(w, {'/bundesliga/v1/matches': u => u.searchParams.get('cursor') ? {status: 200, body: {data: all.slice(3), meta: {}}} : {status: 200, body: {data: all.slice(0, 3), meta: {next_cursor: 9}}}});
  for (const x of BDL_SEEDS.breadth.filter(x => x.target.startsWith('bundesliga-matches'))) await enqueue(w.s, x);
  const r = await collect(w.s, f.client());
  assert.equal(r.requests, 2, 'one walk of the full list, not one per season');
  const seasons = await w.s.all("SELECT season, COUNT(*) n FROM bdl_entities WHERE league='bundesliga' GROUP BY season ORDER BY season");
  assert.deepEqual(seasons.map(x => [Number(x.season), Number(x.n)]), [[2024, 2], [2025, 2], [2026, 2]]);
  assert.match((await w.s.one("SELECT last_error FROM bdl_queue WHERE id='list:bundesliga-matches-2026'")).last_error ?? '', /covered by bundesliga-matches-2025/);
  // Rebuilding from raw gives the same index without requests.
  await w.s.run('DELETE FROM bdl_entities');
  assert.equal((await reindexEntities(w.s)).entities, 6); assert.equal(f.calls.length, 2);
  assert.equal(Number((await w.s.one("SELECT COUNT(*) n FROM bdl_entities WHERE season=2024")).n), 2);
});
