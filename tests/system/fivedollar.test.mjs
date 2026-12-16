// 5DollarFootballAPI adapter: deterministic tests with a mocked network through the real SourceHttp layer.
// Covers status mapping and settlement, the shared per-minute limit, the run budget, Retry-After, the circuit breaker,
// the emergency switch, secret containment, duplicate prevention, cross-provider linking, grading and standings.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';
import {CRON_JOBS} from '../../lib/football/scheduled.mjs';
import {normalizeFdfaFixture, fdfaState, sameTeam, syncFiveDollar, normalizeFdfaStandings, PER_MINUTE} from '../../lib/football/fivedollar.mjs';

const SECRET = 'test-only-fdfa-secret-7f3a9c';
const KICKOFF = Date.parse('2026-11-20T18:00:00Z');
const LEAGUES = [
  {id: 100, name: 'Ghana Premier League', country: {code: 'GH', name: 'Ghana'}, is_popular: true, has_standings: true, seasons: [{season: '2026', current: true}]},
  {id: 200, name: 'Ghana FA Cup', country: {code: 'GH', name: 'Ghana'}, is_popular: false, has_standings: false, seasons: []},
  {id: 300, name: 'Ghana Division Two', country: {code: 'GH', name: 'Ghana'}, is_popular: false, has_standings: false, last_fixture_ts: Date.parse('2024-05-01T00:00:00Z') / 1000, seasons: []},
  {id: 400, name: 'Club Friendlies', country: null, is_popular: false, has_standings: false, seasons: []},
];
const raw = (id, status, extra = {}) => ({
  id, league: {id: 100, name: 'Ghana Premier League'}, teams: {home: {id: 10, name: 'Team 10'}, away: {id: 20, name: 'Team 20'}},
  kickoff_utc: new Date(KICKOFF).toISOString(), kickoff_ts: KICKOFF / 1000, status, status_reason: null, status_code: status === 'finished' ? 'full' : status === 'in_play' ? '27' : null,
  goals: status === 'scheduled' ? {home: null, away: null, half_home: null, half_away: null} : {home: 2, away: 1, half_home: 1, half_away: 0},
  corners: {home: 5, away: 3, half_home: 2, half_away: 1}, cards: {home: {yellow: 2, red: 0}, away: {yellow: 1, red: 1}}, ...extra,
});
const DETAILS = {
  events: [{type: 'goal', minute: 28, team: 'home', count: 1}, {type: 'yellow_card', minute: 40, team: 'away', count: 1}],
  statistics: {attacks: {home: 90, away: 60}, possession: {home: 55, away: 45}, shots_on_target: {home: 6, away: 2}, first_half: {possession: {home: 52, away: 48}}},
  odds: {'1x2': {opening: {home: 1.9, draw: 3.4, away: 4.1}, closing: {home: 1.8, draw: 3.5, away: 4.4}, inplay: null}},
};

async function world({env = {FIVE_DOLLAR_FOOTBALL_API_KEY: SECRET}, start = '2026-11-20T12:00:00Z', respond} = {}) {
  const db = database(); const clock = {now: Date.parse(start)}; db.store.now = () => clock.now;
  await db.store.init();
  let fixtures = [], standings = null;
  const calls = [];
  const fetcher = async (url, init = {}) => {
    const u = new URL(url), headers = new Headers(init.headers), params = Object.fromEntries(u.searchParams);
    calls.push({at: clock.now, path: u.pathname.replace('/v1', ''), params, auth: headers.get('authorization'), href: u.href});
    const custom = respond?.(u, calls.length);
    if (custom) return custom;
    const json = (body, status = 200) => new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json', 'x-ratelimit-limit': '10', 'x-ratelimit-remaining': '5', 'x-ratelimit-reset': String(Math.ceil(clock.now / 60000) * 60)}});
    if (u.pathname === '/v1/leagues') return json({success: 1, data: LEAGUES, pagination: {page: 1, per_page: 100, count: 2, has_more: false}});
    const lf = u.pathname.match(/^\/v1\/leagues\/(\d+)\/fixtures$/);
    if (lf) { const rows = fixtures.filter(f => f.league.id === Number(lf[1]) && f.status === 'finished' && (!params.end_time || f.kickoff_ts < Number(params.end_time))); return json({success: 1, data: rows, pagination: {page: Number(params.page ?? 1), per_page: 100, count: rows.length, has_more: false}}); }
    if (u.pathname === '/v1/standings') return standings ? json({success: 1, data: standings}) : json({success: 0, error: {type: 'invalid_request', code: 'standings_not_available'}}, 404);
    if (u.pathname === '/v1/fixtures') {
      const want = {live: 'in_play', finished: 'finished', scheduled: 'scheduled'}[params.status];
      let rows = fixtures.filter(f => !want || f.status === want);
      if (params.start_time) rows = rows.filter(f => f.kickoff_ts >= Number(params.start_time) && f.kickoff_ts <= Number(params.end_time));
      if (params.include) rows = rows.map(f => ({...f, ...(params.include.includes('events') ? {events: DETAILS.events} : {}), ...(params.include.includes('stats') ? {statistics: DETAILS.statistics} : {}), ...(params.include.includes('odds') ? {odds: DETAILS.odds} : {})}));
      return json({success: 1, data: rows, pagination: {page: Number(params.page ?? 1), per_page: Number(params.per_page), count: rows.length, has_more: false}});
    }
    return json({success: 0, error: {type: 'invalid_request', code: 'not_found'}}, 404);
  };
  const service = new IntelligenceService(db.store, env, {fetcher, sleep: async ms => { clock.now += ms; }});
  await service.initialize();
  return {...db, service, calls, clock, setFixtures: f => { fixtures = f; }, setStandings: t => { standings = t; }, advance: ms => { clock.now += ms; }};
}
const fixtureRow = (store, id) => store.one('SELECT status,home_score,away_score FROM fixtures WHERE id=?', id);

async function dumpContains(sqlite, needle) {
  for (const {name} of sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all())
    for (const row of sqlite.prepare(`SELECT * FROM "${name}"`).all()) if (JSON.stringify(row).includes(needle)) return name;
  return null;
}

test('status mapping settles only an unqualified finished result; cup scores are not treated as regulation', () => {
  const catalog = new Map(LEAGUES.map(l => [l.id, l]));
  const scheduled = normalizeFdfaFixture(raw(1, 'scheduled'), catalog);
  assert.equal(scheduled.status, 'NS'); assert.equal(scheduled.homeScore, null);
  assert.equal(scheduled.seasonId, 'fivedollar:l100:2026');
  assert.equal(scheduled.home.id, 'fivedollar:t10'); assert.equal(scheduled.competition.id, 'fivedollar:l100');
  assert.equal(normalizeFdfaFixture(raw(2, 'in_play'), catalog).status, '1H');
  assert.equal(normalizeFdfaFixture(raw(3, 'in_play', {status_code: 'half'}), catalog).status, 'HT');
  assert.equal(normalizeFdfaFixture(raw(3, 'in_play', {status_code: '67'}), catalog).status, '2H');
  assert.equal(normalizeFdfaFixture(raw(3, 'in_play', {status_code: 'full'}), catalog).status, 'LIVE');
  const final = normalizeFdfaFixture(raw(4, 'finished'), catalog);
  assert.equal(final.status, 'FT'); assert.deepEqual(final.regulationScore, {home: 2, away: 1});
  assert.deepEqual(final.corners, {home: 5, away: 3, halfHome: 2, halfAway: 1}); assert.equal(final.cards.away.red, 1);
  const unconfirmed = normalizeFdfaFixture(raw(5, 'finished', {status_reason: 'result_unconfirmed'}), catalog);
  assert.equal(unconfirmed.status, 'UNKNOWN'); assert.equal(unconfirmed.regulationScore, undefined);
  assert.equal(normalizeFdfaFixture(raw(6, 'unknown'), catalog).status, 'UNKNOWN');
  const cup = normalizeFdfaFixture(raw(7, 'finished', {league: {id: 200, name: 'Ghana FA Cup'}}), catalog);
  assert.equal(cup.status, 'UNKNOWN', 'a cup final score may include extra time');
  assert.equal(final.sourceUrl, 'https://api.5dollarfootballapi.com/v1/fixtures/4');
  assert.throws(() => normalizeFdfaFixture({...raw(8, 'scheduled'), kickoff_ts: null}, catalog), /kickoff/);
});

test('team matching keeps gender, age and reserve sides apart', () => {
  assert.ok(sameTeam('Corinthians', 'SC Corinthians'));
  assert.ok(!sameTeam('Arsenal', 'Arsenal Women'));
  assert.ok(!sameTeam('Flamengo', 'Flamengo U20'));
  assert.ok(!sameTeam('Real Madrid', 'Real Madrid B'));
  assert.ok(!sameTeam('Team 10', 'Team 20'));
});

test('emergency switch and a missing key make no requests and fail safely', async () => {
  assert.deepEqual(fdfaState({}), {enabled: false, reason: 'Provider key not configured'});
  assert.equal(fdfaState({FIVE_DOLLAR_FOOTBALL_API_KEY: SECRET, MNEMBA_FDFA_DISABLED: '1'}).reason, 'Disabled by emergency switch');
  for (const env of [{}, {FIVE_DOLLAR_FOOTBALL_API_KEY: SECRET, MNEMBA_FDFA_DISABLED: '1'}]) {
    const w = await world({env});
    try {
      const result = await w.service.sync('fivedollar');
      assert.equal(result.state, 'disabled'); assert.equal(result.outcome, 'disabled', 'a disabled provider is never recorded as a success');
      assert.equal(w.calls.length, 0);
      const source = await w.store.one("SELECT enabled,disabled_reason FROM source_registry WHERE id='fivedollar'");
      assert.equal(source.enabled, 0);
    } finally { w.sqlite.close(); }
  }
});

test('core sync stores fixtures, respects the shared per-minute limit and never exposes the key', async () => {
  const w = await world();
  try {
    w.setFixtures([raw(11, 'finished', {kickoff_ts: Date.parse('2026-11-20T09:00:00Z') / 1000}), raw(12, 'in_play'), raw(13, 'scheduled', {kickoff_ts: Date.parse('2026-11-21T15:00:00Z') / 1000})]);
    const result = await w.service.sync('fivedollar');
    // The 8-request budget runs out before every window is read, so the stage is accurately incomplete, with no errors.
    assert.equal(result.outcome, result.deferred ? 'incomplete' : 'success', JSON.stringify(result.errors)); assert.equal(result.errors.length, 0);
    assert.equal((await fixtureRow(w.store, 'fivedollar:11')).status, 'FT');
    assert.equal((await fixtureRow(w.store, 'fivedollar:12')).status, '1H');
    assert.equal((await fixtureRow(w.store, 'fivedollar:13')).status, 'NS');
    assert.ok(result.requests <= 8, 'run budget');
    // Authorization header only; never in the URL, the database, the job record or the result.
    for (const c of w.calls) { assert.equal(c.auth, `Bearer ${SECRET}`); assert.ok(!c.href.includes(SECRET)); }
    assert.equal(await dumpContains(w.sqlite, SECRET), null);
    assert.ok(!JSON.stringify(result).includes(SECRET));
    // Shared per-minute cap and minimum gap.
    const perMinute = new Map(); for (const c of w.calls) perMinute.set(Math.floor(c.at / 60000), (perMinute.get(Math.floor(c.at / 60000)) ?? 0) + 1);
    assert.ok(Math.max(...perMinute.values()) <= PER_MINUTE);
    for (let i = 1; i < w.calls.length; i++) assert.ok(w.calls[i].at - w.calls[i - 1].at >= 6500, 'minimum gap between requests');
    // A second run an hour later: no duplicate rows, unchanged records stay unchanged.
    const before = (await w.store.one("SELECT COUNT(*) n FROM fixtures WHERE provider='fivedollar'")).n;
    w.advance(3600000);
    const again = await w.service.sync('fivedollar');
    assert.equal((await w.store.one("SELECT COUNT(*) n FROM fixtures WHERE provider='fivedollar'")).n, before);
    assert.equal(again.inserted, 0);
  } finally { w.sqlite.close(); }
});

test('the run budget defers remaining work to the next run without failing', async () => {
  const w = await world();
  try {
    w.setFixtures([raw(21, 'scheduled')]);
    const {syncFiveDollar: run} = await import('../../lib/football/fivedollar.mjs');
    const first = await run(w.service, {mode: 'core', budget: 2});
    assert.equal(first.requests, 2); assert.match(first.deferred, /budget/);
    assert.equal(first.errors.length, 0);
  } finally { w.sqlite.close(); }
});

test('Retry-After defers the run; repeated failures and authentication errors open the circuit', async () => {
  let mode = '429';
  const w = await world({respond: () => {
    if (mode === '429') return new Response('{"success":0,"error":{"code":"rate_limited"}}', {status: 429, headers: {'retry-after': '120'}});
    if (mode === '401') return new Response('{"success":0,"error":{"type":"authentication_error","code":"invalid_api_key"}}', {status: 401});
    return null;
  }});
  try {
    const limited = await syncFiveDollar(w.service, {mode: 'core'});
    assert.match(limited.deferred, /429/); assert.equal(w.calls.length, 1, 'no retry inside the Retry-After window');
    const registry = await w.store.one("SELECT next_allowed_at FROM source_registry WHERE id='fivedollar'");
    assert.ok(registry.next_allowed_at >= w.clock.now + 110000, 'Retry-After respected');
    w.advance(10 * 60000); mode = '401';
    const denied = await syncFiveDollar(w.service, {mode: 'core'});
    assert.match(denied.deferred, /401/);
    assert.ok(!JSON.stringify(denied).includes(SECRET));
    const calls = w.calls.length; w.advance(60 * 60000); mode = 'ok';
    const blocked = await syncFiveDollar(w.service, {mode: 'core'});
    assert.match(blocked.deferred, /Circuit open/); assert.equal(w.calls.length, calls, 'open circuit makes no requests');
    w.advance(6 * 3600000);
    const recovered = await syncFiveDollar(w.service, {mode: 'core'});
    assert.ok(w.calls.length > calls, 'circuit closes after the hold period'); assert.equal(recovered.errors.length, 0);
  } finally { w.sqlite.close(); }
});

test('linked records cross-check another provider: one forecast, graded from the confirmed result, stale data ignored', async () => {
  const w = await world({start: '2026-11-01T12:00:00Z'});
  try {
    await w.service.saveFixtures([1, 2, 3, 4].map(i => normalizeFixture('api-football', apiFixture(5100 + i, 'FT', `2026-10-0${i}T12:00:00Z`))));
    const own = normalizeFixture('api-football', apiFixture(5200, 'NS', new Date(KICKOFF).toISOString()));
    await w.service.saveFixtures([own]);
    const lab = new ModelLab(w.service);
    assert.ok((await lab.capture(own)).forecasts > 0);
    // Same kickoff and teams from 5DollarFootballAPI; a women's fixture at the same time must not link.
    w.setFixtures([raw(31, 'scheduled'), raw(32, 'scheduled', {teams: {home: {id: 11, name: 'Team 10 Women'}, away: {id: 21, name: 'Team 20 Women'}}})]);
    w.clock.now = KICKOFF - 6 * 3600000;
    const linked = await syncFiveDollar(w.service, {mode: 'core'});
    assert.equal(linked.links.linked, 1, JSON.stringify(linked.links));
    const canonical = id => w.store.one('SELECT canonical_id FROM fixture_identities WHERE fixture_id=?', id);
    assert.equal((await canonical('fivedollar:31')).canonical_id, (await canonical(own.id)).canonical_id);
    assert.notEqual((await canonical('fivedollar:32')).canonical_id, (await canonical(own.id)).canonical_id);
    const fdfa = JSON.parse((await w.store.one("SELECT payload FROM fixtures WHERE id='fivedollar:31'")).payload);
    assert.equal((await lab.capture(fdfa)).state, 'skipped', 'no second forecast for the same match');
    // The result arrives from 5DollarFootballAPI only; the api-football forecast is graded from it.
    w.clock.now = KICKOFF + 3 * 3600000;
    w.setFixtures([raw(31, 'finished')]);
    await syncFiveDollar(w.service, {mode: 'core'});
    await lab.grade();
    const grades = await w.store.all('SELECT payload FROM analysis_grades WHERE fixture_id=?', own.id);
    assert.ok(grades.length > 0);
    for (const g of grades) { const p = JSON.parse(g.payload); assert.equal(p.homeScore, 2); assert.equal(p.resultSource, 'fivedollar'); }
    // A later stale in-play observation cannot replace the confirmed result.
    w.advance(3600000); w.setFixtures([raw(31, 'in_play')]);
    await syncFiveDollar(w.service, {mode: 'core'});
    assert.equal((await fixtureRow(w.store, 'fivedollar:31')).status, 'FT');
  } finally { w.sqlite.close(); }
});

test('details sync stores events, statistics with corners and cards, odds and provider standings', async () => {
  const w = await world();
  try {
    w.setFixtures([raw(41, 'finished', {kickoff_ts: Date.parse('2026-11-19T15:00:00Z') / 1000})]);
    await syncFiveDollar(w.service, {mode: 'core'});
    w.setStandings({league_id: 100, season: '2026', league_season_id: 9, type: 'total', round: 12, source: 'feed', table: [
      {position: 1, team: {id: 10, name: 'Team 10'}, played: 12, win: 9, draw: 2, lose: 1, goals_for: 25, goals_against: 8, goal_difference: 17, points: 29}]});
    w.advance(3 * 3600000);
    const result = await syncFiveDollar(w.service, {mode: 'details'});
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    const events = JSON.parse((await w.store.one("SELECT payload FROM fixture_events WHERE fixture_id='fivedollar:41'")).payload);
    assert.equal(events.length, 2); assert.equal(events[0].type, 'Goal'); assert.equal(events[0].team.id, 'fivedollar:t10');
    const stats = JSON.parse((await w.store.one("SELECT payload FROM fixture_statistics WHERE fixture_id='fivedollar:41'")).payload);
    const home = Object.fromEntries(stats[0].statistics.map(s => [s.type, s.value]));
    assert.equal(home['Corner Kicks'], 5); assert.equal(home['Yellow Cards'], 2); assert.equal(home['Ball Possession'], '55%');
    assert.ok((await w.store.cache('odds:fivedollar:41')).data.markets['1x2']);
    assert.equal(result.standings, 1);
    const table = JSON.parse((await w.store.one("SELECT payload FROM standings WHERE season_id='fivedollar:l100:2026'")).payload);
    assert.equal(table.rows[0].points, 29); assert.equal(table.rows[0].team.id, 'fivedollar:t10');
    assert.equal(await dumpContains(w.sqlite, SECRET), null);
  } finally { w.sqlite.close(); }
});

test('standings normalization validates the envelope; jobs are scheduled hourly and three-hourly', () => {
  assert.throws(() => normalizeFdfaStandings({season: '2026'}), /envelope/);
  assert.ok(CRON_JOBS['0 * * * *'].includes('fivedollar'));
  assert.ok(CRON_JOBS['20 */3 * * *'].includes('fivedollar-details'));
  const hourly = CRON_JOBS['0 * * * *'];
  assert.deepEqual(hourly.slice(hourly.indexOf('models'), hourly.indexOf('models') + 3), ['models', 'analysis-states', 'fivedollar'], 'upcoming-fixture discovery follows forecasting and its 45 s analysis-states box (it ran last and was starved, 2026-12-02)'); assert.ok(['snapshots', 'ai-shadow', 'media'].every(j => hourly.indexOf(j) > hourly.indexOf('fivedollar')), 'before every optional stage');
  for (const stage of ['fixtures', 'results']) assert.ok(hourly.indexOf(stage) < hourly.indexOf('research'), `fresh ${stage} precede paid research`);
  for (const stage of ['models', 'media', 'basketball', 'analysis-states', 'fivedollar']) assert.ok(hourly.indexOf('research') < hourly.indexOf(stage), `bounded research runs before the elastic ${stage} stage, which would otherwise use its start window`);
  const three = CRON_JOBS['20 */3 * * *'];
  for (const stage of ['team-identities', 'wikidata-match']) assert.ok(three.indexOf('ai-explain') < three.indexOf(stage), `bounded ai-explain runs before the elastic ${stage} stage`);
  for (const [cron, stage] of [['20 */3 * * *', 'fivedollar-details']]) assert.equal(CRON_JOBS[cron].at(-1), stage, 'provider stages run last so they cannot starve existing stages');
  assert.deepEqual(CRON_JOBS['20 */3 * * *'].slice(-2), ['fivedollar', 'fivedollar-details'], 'three-hourly slot after every existing stage');
});

test('the competition page prefers the provider league table over the reconstructed one', async () => {
  const w = await world();
  try {
    w.setFixtures([raw(51, 'finished', {kickoff_ts: Date.parse('2026-11-19T15:00:00Z') / 1000})]);
    await syncFiveDollar(w.service, {mode: 'core'});
    const reconstructed = await w.service.competitionView('fivedollar:l100');
    assert.match(reconstructed.standings.label, /Reconstructed/);
    w.setStandings({league_id: 100, season: '2026', type: 'total', round: 12, table: [{position: 1, team: {id: 10, name: 'Team 10'}, played: 12, win: 9, draw: 2, lose: 1, goals_for: 25, goals_against: 8, goal_difference: 17, points: 29}]});
    w.advance(3 * 3600000);
    await syncFiveDollar(w.service, {mode: 'details'});
    const view = await w.service.competitionView('fivedollar:l100');
    assert.equal(view.standings.source, 'provider'); assert.equal(view.standings.season, '2026');
    assert.match(view.standings.label, /as published by the data provider \(Data from 5DollarFootballAPI\)/); assert.doesNotMatch(view.standings.label, /round/, 'the provider round counter is not games played');
    assert.deepEqual({w: view.standings.rows[0].wins, d: view.standings.rows[0].draws, l: view.standings.rows[0].losses, pts: view.standings.rows[0].points}, {w: 9, d: 2, l: 1, pts: 29});
  } finally { w.sqlite.close(); }
});

test('the live league catalog is mapped dynamically; unmapped provider leagues stay out of the public catalog', async () => {
  const {catalogCompetitions} = await import('../../lib/football/identity-migration.mjs');
  const w = await world();
  try {
    w.setFixtures([raw(61, 'finished', {kickoff_ts: Date.parse('2026-11-20T09:00:00Z') / 1000})]);
    const first = await syncFiveDollar(w.service, {mode: 'core'});
    assert.equal(first.catalog.total, LEAGUES.length, 'count comes from the provider response');
    const map = async () => new Map((await w.store.cache('fdfa:catalog-map')).data.rows.map(r => [r.providerLeagueId, r]));
    let rows = await map();
    assert.equal(rows.get(100).status, 'awaiting-identity-run');
    assert.equal(rows.get(200).status, 'awaiting-fixtures');
    assert.equal(rows.get(300).status, 'retired');
    for (const r of rows.values()) for (const k of ['providerLeagueId', 'providerName', 'country', 'available', 'lastObservedAt', 'status']) assert.ok(k in r, k);
    assert.ok(!(await catalogCompetitions(w.store)).some(c => c.providerIds.includes('fivedollar:l100')), 'not public before mapping');
    await w.service.sync('competition-identities');
    w.advance(3600000);
    const second = await syncFiveDollar(w.service, {mode: 'core'});
    rows = await map();
    assert.equal(rows.get(100).status, 'mapped-auto'); assert.match(rows.get(100).canonicalId, /^competition:/);
    assert.equal(second.catalog.mappedAuto, 1);
    assert.ok((await catalogCompetitions(w.store)).some(c => c.providerIds.includes('fivedollar:l100')), 'public once mapped');
    // An open identity review keeps the league out of the public catalog.
    await w.store.run("INSERT INTO verification_queue(id,kind,entity_id,source_url,payload,status,created_at) VALUES('identity:competition-merge:fivedollar:l100','competition-merge','fivedollar:l100','https://example.invalid','{}','pending',0)");
    assert.ok(!(await catalogCompetitions(w.store)).some(c => c.providerIds.includes('fivedollar:l100')), 'ambiguous stays private');
  } finally { w.sqlite.close(); }
});

test('a network error that echoes the Authorization header is sanitized before it reaches results, logs or the database', async () => {
  const w = await world({respond: () => { throw Object.assign(new Error(`connect failed; request headers: Authorization: Bearer ${SECRET}`), {headers: {authorization: `Bearer ${SECRET}`}}); }});
  const logged = [], original = console.log; console.log = (...a) => { logged.push(a.join(' ')); };
  try {
    const result = await syncFiveDollar(w.service, {mode: 'core'});
    console.log = original;
    assert.ok(result.deferred, 'the run stops instead of throwing');
    assert.ok(!JSON.stringify(result).includes(SECRET));
    assert.ok(!logged.some(l => l.includes(SECRET)));
    assert.equal(await dumpContains(w.sqlite, SECRET), null);
  } finally { console.log = original; w.sqlite.close(); }
});

test('the stage time box stops before the next request and never runs within 45 s of the run deadline', async () => {
  const w = await world();
  try {
    w.setFixtures([raw(71, 'scheduled')]);
    // Each request is spaced 6.5 s by SourceHttp; a 15 s box allows at most three.
    const boxed = await syncFiveDollar(w.service, {mode: 'core', timeLimitMs: 15000});
    assert.match(boxed.deferred, /time limit/); assert.ok(boxed.requests <= 3, String(boxed.requests));
    assert.equal(boxed.errors.length, 0);
    // A scheduled run with 40 s left: no provider request at all.
    w.service.runDeadline = w.clock.now + 40000;
    const calls = w.calls.length;
    const late = await syncFiveDollar(w.service, {mode: 'core'});
    assert.match(late.deferred, /time limit/); assert.equal(w.calls.length, calls);
  } finally { w.sqlite.close(); }
});

test('provider ingestion takes the cheap path: no grading or prediction recomputation inside the provider stage', async () => {
  const w = await world();
  try {
    const seen = [];
    const original = w.service.saveFixtures.bind(w.service);
    w.service.saveFixtures = (fixtures, options = {}) => { seen.push(options.liveOnly === true); return original(fixtures, options); };
    w.setFixtures([raw(81, 'finished', {kickoff_ts: Date.parse('2026-11-20T09:00:00Z') / 1000}), raw(82, 'scheduled', {kickoff_ts: Date.parse('2026-11-21T15:00:00Z') / 1000})]);
    await syncFiveDollar(w.service, {mode: 'core'});
    w.advance(3 * 3600000);
    await syncFiveDollar(w.service, {mode: 'details'});
    assert.ok(seen.length > 0 && seen.every(Boolean), JSON.stringify(seen));
  } finally { w.sqlite.close(); }
});

test('substitution, period and score details from provider events are kept; both standings field spellings are accepted', async () => {
  const {fdfaDetails} = await import('../../lib/football/fivedollar.mjs');
  const catalog = new Map(LEAGUES.map(l => [l.id, l])), f = normalizeFdfaFixture(raw(91, 'finished'), catalog);
  const d = fdfaDetails({events: [{type: 'substitution', minute: 60, team: 'home', player_in: 'R. Lewis', player_out: 'J. Cole'}, {type: 'period_score', period: 'first_half', score: {home: 1, away: 0}}]}, f);
  assert.deepEqual([d.events[0].player, d.events[0].playerOut, d.events[0].type], ['R. Lewis', 'J. Cole', 'Substitution']);
  assert.deepEqual([d.events[1].detail, d.events[1].score], ['first_half', {home: 1, away: 0}]);
  const documented = normalizeFdfaStandings({season: '26/27', table: [{position: 1, team: {id: 1, name: 'A'}, played: 3, points: 9, total_for: 7, total_against: 2}]});
  assert.deepEqual([documented.rows[0].goalsFor, documented.rows[0].goalsAgainst, documented.rows[0].goalDifference], [7, 2, 5]);
});

test('history backfill gives provider-only teams the three results a forecast needs, once per league', async () => {
  const w = await world({start: '2026-11-20T08:00:00Z'});
  try {
    const past = [1, 2, 3, 4].map(i => raw(100 + i, 'finished', {kickoff_ts: Date.parse(`2026-10-0${i}T15:00:00Z`) / 1000}));
    const upcoming = raw(110, 'scheduled', {kickoff_ts: Date.parse('2026-11-22T15:00:00Z') / 1000});
    w.setFixtures([...past, upcoming]);
    const first = await syncFiveDollar(w.service, {mode: 'core', budget: 20, timeLimitMs: 600000});
    assert.equal(first.history.leagues, 1, JSON.stringify(first.history)); assert.ok(first.history.inserted >= 4);
    const history = await w.service.history('fivedollar:t10', 'fivedollar:t20', Date.parse('2026-11-22T15:00:00Z'));
    assert.ok(history.length >= 4, 'team results recorded before kickoff');
    const calls = w.calls.filter(c => /\/leagues\/100\/fixtures/.test(c.path)).length;
    assert.ok(calls >= 1, 'history endpoint was called');
    w.advance(3600000);
    await syncFiveDollar(w.service, {mode: 'core', budget: 20, timeLimitMs: 600000});
    assert.equal(w.calls.filter(c => /\/leagues\/100\/fixtures/.test(c.path)).length, calls, 'not repeated within 7 days');
  } finally { w.sqlite.close(); }
});

test('a provider stage that reaches its time limit is recorded as incomplete, never as success', async () => {
  const w = await world();
  try {
    w.setFixtures([raw(201, 'scheduled')]);
    w.service.runDeadline = w.clock.now + 40000;           // under the 45 s floor: the stage stops immediately
    const stopped = await w.service.sync('fivedollar');
    assert.equal(stopped.outcome, 'incomplete');
    const job = await w.store.one("SELECT state,last_success FROM update_jobs WHERE id='fivedollar'");
    assert.equal(job.state, 'incomplete'); assert.equal(job.last_success, null, 'not recorded as a successful completion');
    w.service.runDeadline = undefined; w.advance(3600000);
    const full = await w.service.sync('fivedollar', '');
    assert.ok(['success', 'incomplete'].includes(full.outcome));
    const {runScheduled} = await import('../../lib/football/scheduled.mjs');
    const ran = [];
    const r = await runScheduled({cron: '0 * * * *', scheduledTime: 7}, {DB: w.db}, {service: {initialize: async () => {}, sync: async job => { ran.push(job); return {outcome: job === 'fivedollar' ? 'incomplete' : 'success'}; }}});
    assert.equal(r.state, 'success', 'an incomplete provider stage does not fail the run');
    assert.equal(r.results.find(x => x.job === 'fivedollar').state, 'incomplete', 'but cron_runs records it accurately');
  } finally { w.sqlite.close(); }
});

test('history backfill checkpoints per page, resumes after a stop, and continues when the page cap grows', async () => {
  const {backfillHistory, FiveDollarClient, FdfaStop} = await import('../../lib/football/fivedollar.mjs');
  const pagesSeen = [];
  const w = await world({respond: u => {
    const m = u.pathname.match(/^\/v1\/leagues\/(\d+)\/fixtures$/); if (!m || m[1] !== '100') return null;
    const page = Number(u.searchParams.get('page') ?? 1); pagesSeen.push(page);
    const rows = [raw(5000 + page, 'finished', {kickoff_ts: Date.parse(`2026-10-0${page}T15:00:00Z`) / 1000})];
    return new Response(JSON.stringify({success: 1, data: rows, pagination: {page, per_page: 100, count: 1, has_more: page < 3}}), {headers: {'content-type': 'application/json'}});
  }});
  try {
    w.setFixtures([raw(5100, 'scheduled', {kickoff_ts: Date.parse('2026-11-22T15:00:00Z') / 1000})]);
    await syncFiveDollar(w.service, {mode: 'core', budget: 0}).catch(() => {});
    const catalog = new Map(LEAGUES.map(l => [l.id, l]));
    const save = (f) => w.service.saveFixtures([f], {liveOnly: true});
    await save(normalizeFdfaFixture(raw(5100, 'scheduled', {kickoff_ts: Date.parse('2026-11-22T15:00:00Z') / 1000}), catalog));
    const summary = () => ({history: {leagues: 0, pages: 0, fixtures: 0, inserted: 0, rejected: 0}});
    // First run: the time box stops it after one page.
    const c1 = new FiveDollarClient(w.service, {budget: Infinity, stopAt: Infinity}); c1.checkTime = function () { if (this.requests >= 1) throw new FdfaStop('Stage time limit reached'); };
    await assert.rejects(backfillHistory(w.service, c1, catalog, summary(), {maxPages: 2, upcomingOnly: false}), /time limit/);
    assert.deepEqual(pagesSeen, [1]);
    assert.equal((await w.store.cache('fdfa:history:100')).data.page, 2, 'checkpoint saved');
    // Second run resumes at page 2 and finishes at the cap of 2 pages.
    w.advance(60000);
    await backfillHistory(w.service, new FiveDollarClient(w.service, {budget: Infinity}), catalog, summary(), {maxPages: 2, upcomingOnly: false});
    assert.deepEqual(pagesSeen, [1, 2], 'resumed, not restarted');
    // A later run with a larger cap continues from page 3 instead of repeating pages 1-2.
    w.advance(60000);
    const s3 = summary();
    await backfillHistory(w.service, new FiveDollarClient(w.service, {budget: Infinity}), catalog, s3, {maxPages: 12, upcomingOnly: false});
    assert.deepEqual(pagesSeen, [1, 2, 3]);
    assert.equal((await w.store.cache('fdfa:history:100')).data.done, true);
    const rows = await w.store.one("SELECT COUNT(*) n FROM fixtures WHERE id IN ('fivedollar:5001','fivedollar:5002','fivedollar:5003')");
    assert.equal(rows.n, 3, 'each page stored exactly once');
    assert.equal((await w.store.one("SELECT COUNT(*) n FROM analysis_forecasts WHERE fixture_id IN ('fivedollar:5001','fivedollar:5002','fivedollar:5003')")).n, 0, 'no forecast for a finished historical match');
  } finally { w.sqlite.close(); }
});

test('live tick: one batched request per interval, only changes published, finals fetched when a match leaves the live list', async () => {
  const {fdfaLiveTick, LIVE_INTERVAL_MS} = await import('../../lib/football/fivedollar.mjs');
  const {liveSnapshot, publishLive} = await import('../../lib/football/live.mjs');
  const w = await world({start: '2026-11-20T18:20:00Z'});
  try {
    const inPlay = raw(301, 'in_play', {status_code: '20', goals: {home: 1, away: 0, half_home: null, half_away: null}});
    w.setFixtures([inPlay]);
    const published = [];
    const publish = id => { published.push(id); return publishLive(w.service, id); };
    const first = await fdfaLiveTick(w.service, {publish});
    assert.equal(first.state, 'success'); assert.equal(first.live, 1); assert.equal(first.requests, 1, 'one batched request');
    assert.ok(w.calls.at(-1).params.include.includes('events'), 'events and statistics in the same request');
    assert.deepEqual(published, ['fivedollar:301']);
    assert.equal((await fixtureRow(w.store, 'fivedollar:301')).status, '1H');
    assert.equal((await fdfaLiveTick(w.service, {publish})).state, 'not-due', 'cadence holds within the interval');
    // Same observation a minute later: nothing written or published.
    w.advance(LIVE_INTERVAL_MS); published.length = 0;
    const same = await fdfaLiveTick(w.service, {publish});
    assert.equal(same.changed, 0); assert.deepEqual(published, []);
    // A goal: the change is written and published; the live state carries the new score.
    w.advance(LIVE_INTERVAL_MS);
    w.setFixtures([{...inPlay, status_code: '55', goals: {home: 2, away: 0, half_home: 1, half_away: 0}}]);
    await fdfaLiveTick(w.service, {publish});
    const state = await liveSnapshot(w.store, 'fivedollar:301');
    assert.equal(state.fixture.homeScore, 2); assert.equal(state.fixture.status, '2H');
    // Full time: the match leaves the live list; its final is fetched in the same tick.
    w.advance(LIVE_INTERVAL_MS);
    w.setFixtures([raw(301, 'finished', {goals: {home: 2, away: 1, half_home: 1, half_away: 0}})]);
    const done = await fdfaLiveTick(w.service, {publish});
    assert.equal(done.finals, 1);
    assert.deepEqual({...await fixtureRow(w.store, 'fivedollar:301')}, {status: 'FT', home_score: 2, away_score: 1});
    // A late, stale in-play observation never replaces the final.
    w.advance(LIVE_INTERVAL_MS);
    w.setFixtures([{...inPlay, status_code: '88'}]);
    await fdfaLiveTick(w.service, {publish});
    assert.equal((await fixtureRow(w.store, 'fivedollar:301')).status, 'FT');
    assert.equal(await dumpContains(w.sqlite, SECRET), null);
  } finally { w.sqlite.close(); }
});

test('live finals use lightweight ingestion and grade the finished match without scanning the forecast archive', async () => {
  const {fdfaLiveTick, LIVE_INTERVAL_MS} = await import('../../lib/football/fivedollar.mjs');
  const w = await world({start: '2026-11-20T18:20:00Z'});
  try {
    w.setFixtures([raw(302, 'in_play', {status_code: '88'})]);
    await fdfaLiveTick(w.service);
    const f = JSON.parse((await w.store.one('SELECT payload FROM fixtures WHERE id=?', 'fivedollar:302')).payload);
    await w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)',
      'live-final-forecast', f.id, 'test-model', f.startsAt - 60000, f.startsAt, f.startsAt - 60000, 1, JSON.stringify({probabilities: [0.6, 0.25, 0.15]}), '[]');
    await w.store.run('INSERT INTO model_predictions(id,fixture_id,model_version,created_at,kickoff_at,label,payload) VALUES(?,?,?,?,?,?,?)',
      'legacy-live-final', f.id, 'football-elo-poisson-1', f.startsAt - 60000, f.startsAt, 'Test', JSON.stringify({probabilities: [0.6, 0.25, 0.15]}));
    const modes = [], reads = [], save = w.service.saveFixtures.bind(w.service), all = w.store.all.bind(w.store);
    w.service.saveFixtures = (fixtures, options = {}) => { modes.push(options.liveOnly); return save(fixtures, options); };
    w.store.all = (sql, ...args) => { if (/FROM analysis_forecasts p|FROM analysis_grade_audit a/.test(sql)) reads.push({sql, args}); return all(sql, ...args); };
    w.advance(LIVE_INTERVAL_MS);
    w.setFixtures([raw(302, 'finished', {goals: {home: 2, away: 1, half_home: 1, half_away: 0}})]);
    const done = await fdfaLiveTick(w.service);
    assert.equal(done.state, 'success');
    assert.ok(modes.length && modes.every(v => v === true), 'a final must not trigger prediction recomputation or archive grading');
    assert.equal(done.graded, 1, 'the pre-match forecast is still graded in this live tick');
    assert.equal((await w.store.one('SELECT outcome FROM analysis_grades WHERE id=?', 'live-final-forecast')).outcome, 0);
    assert.equal((await w.store.one('SELECT correct FROM prediction_results WHERE id=?', 'legacy-live-final')).correct, 1,
      'legacy match-local grading remains intact');
    assert.ok(reads.length >= 3 && reads.every(q => q.args.includes(f.id)), 'all forecast/audit reads are scoped to the finished match');
  } finally { w.sqlite.close(); }
});

test('live tick makes no request when disabled, and a linked page reads the freshest live state', async () => {
  const {fdfaLiveTick} = await import('../../lib/football/fivedollar.mjs');
  const {liveSnapshot} = await import('../../lib/football/live.mjs');
  const off = await world({env: {FIVE_DOLLAR_FOOTBALL_API_KEY: SECRET, MNEMBA_FDFA_DISABLED: '1'}});
  try { assert.equal((await fdfaLiveTick(off.service)).state, 'disabled'); assert.equal(off.calls.length, 0); } finally { off.sqlite.close(); }
  const w = await world();
  try {
    const catalog = new Map(LEAGUES.map(l => [l.id, l]));
    const ours = normalizeFdfaFixture(raw(9, 'in_play'), catalog);
    const theirs = {...ours, id: 'livescore:9', provider: 'livescore', externalId: '9', home: {...ours.home, id: 'livescore:t10', provider: 'livescore'}, away: {...ours.away, id: 'livescore:t20', provider: 'livescore'}, competition: {...ours.competition, id: 'livescore:100', provider: 'livescore', seasons: [{...ours.competition.seasons[0], id: 'livescore:100:2026', competitionId: 'livescore:100'}]}, seasonId: 'livescore:100:2026'};
    await w.service.saveFixtures([theirs, ours], {liveOnly: true});
    const c = (await w.store.one("SELECT canonical_id FROM fixture_identities WHERE fixture_id='livescore:9'")).canonical_id;
    await w.store.run("UPDATE fixture_identities SET canonical_id=?,verification='provider-match' WHERE fixture_id='fivedollar:9'", c);
    await w.store.putCache('live:state:livescore:9', {fixture: {homeScore: 0}, updatedAt: w.store.now() + 1000, revision: 'old'}, 86400000);
    await w.store.putCache('live:state:fivedollar:9', {fixture: {homeScore: 1}, updatedAt: w.store.now() + 2000, revision: 'new'}, 86400000);
    const s = await liveSnapshot(w.store, 'livescore:9');
    assert.equal(s.fixture.homeScore, 1, 'freshest linked state'); assert.equal(s.resolvedFor, 'livescore:9');
  } finally { w.sqlite.close(); }
});

test('a backfill client fills at most its share of the shared minute window, leaving room for live updates', async () => {
  const {FiveDollarClient} = await import('../../lib/football/fivedollar.mjs');
  const w = await world();
  try {
    const backfill = new FiveDollarClient(w.service, {budget: Infinity, perMinute: 5});
    const minute = () => Math.floor(w.clock.now / 60000);
    for (let i = 0; i < 7; i++) await backfill.get('/leagues', {page: i});
    const perMinute = new Map(); for (const c of w.calls) perMinute.set(Math.floor(c.at / 60000), (perMinute.get(Math.floor(c.at / 60000)) ?? 0) + 1);
    assert.ok(Math.max(...perMinute.values()) <= 5, JSON.stringify([...perMinute]));
    // Within the same minute a live client still has room.
    const m = minute(), used = (await w.store.one("SELECT used FROM source_request_usage WHERE source_id='fivedollar' AND day=?", `m:${String(m).padStart(10, '0')}`))?.used ?? 0;
    assert.ok(Number(used) <= 5);
    assert.ok(9 - Number(used) >= 4, 'at least 4 of the 9 slots remain for live updates, jobs and grading');
  } finally { w.sqlite.close(); }
});

test('a frozen provider never hides a linked final: list representative and live read both prefer it', async () => {
  const {liveSnapshot, publishLive} = await import('../../lib/football/live.mjs');
  const w = await world();
  try {
    const catalog = new Map(LEAGUES.map(l => [l.id, l]));
    const ours = normalizeFdfaFixture(raw(77, 'finished', {goals: {home: 2, away: 1, half_home: 1, half_away: 0}}), catalog);
    const frozen = {...ours, id: 'livescore:77', provider: 'livescore', externalId: '77', status: '2H', elapsed: 90, homeScore: 1, awayScore: 0, label: 'Live', regulationScore: undefined,
      home: {...ours.home, id: 'livescore:t10', provider: 'livescore'}, away: {...ours.away, id: 'livescore:t20', provider: 'livescore'},
      competition: {...ours.competition, id: 'livescore:100', provider: 'livescore', seasons: [{...ours.competition.seasons[0], id: 'livescore:100:2026', competitionId: 'livescore:100'}]}, seasonId: 'livescore:100:2026'};
    await w.service.saveFixtures([frozen], {liveOnly: true});
    await publishLive(w.service, 'livescore:77');                       // LiveScore's last state before its backoff
    w.advance(3600000);
    await w.service.saveFixtures([ours], {liveOnly: true});           // the provider's final, never published live
    const c = (await w.store.one("SELECT canonical_id FROM fixture_identities WHERE fixture_id='livescore:77'")).canonical_id;
    await w.store.run("UPDATE fixture_identities SET canonical_id=?,verification='provider-match' WHERE fixture_id='fivedollar:77'", c);
    const state = await liveSnapshot(w.store, 'livescore:77');
    assert.equal(state.fixture.status, 'FT'); assert.equal(state.fixture.homeScore, 2); assert.equal(state.derived, 'stored-observation');
    const rows = (await w.store.all("SELECT payload FROM fixtures WHERE id IN ('livescore:77','fivedollar:77')")).map(r => JSON.parse(r.payload));
    const [shown] = await w.service.deduplicateFixtures(rows);
    assert.equal(shown.status, 'FT', 'the final represents the match'); assert.equal(shown.sourceClaims.length, 2, 'both claims kept');
  } finally { w.sqlite.close(); }
});

test('a linked final stored before a frozen live state was published still wins', async () => {
  const {liveSnapshot, publishLive} = await import('../../lib/football/live.mjs');
  const w = await world();
  try {
    const catalog = new Map(LEAGUES.map(l => [l.id, l]));
    const ours = normalizeFdfaFixture(raw(78, 'finished', {goals: {home: 3, away: 1, half_home: 1, half_away: 0}}), catalog);
    await w.service.saveFixtures([ours], {liveOnly: true});           // final stored first
    w.advance(180000);
    const frozen = {...ours, id: 'livescore:78', provider: 'livescore', externalId: '78', status: '2H', elapsed: 90, homeScore: 3, awayScore: 0, label: 'Live', regulationScore: undefined,
      home: {...ours.home, id: 'livescore:t10', provider: 'livescore'}, away: {...ours.away, id: 'livescore:t20', provider: 'livescore'},
      competition: {...ours.competition, id: 'livescore:100', provider: 'livescore', seasons: [{...ours.competition.seasons[0], id: 'livescore:100:2026', competitionId: 'livescore:100'}]}, seasonId: 'livescore:100:2026'};
    await w.service.saveFixtures([frozen], {liveOnly: true});
    await publishLive(w.service, 'livescore:78');                     // frozen live state published later
    const c = (await w.store.one("SELECT canonical_id FROM fixture_identities WHERE fixture_id='livescore:78'")).canonical_id;
    await w.store.run("UPDATE fixture_identities SET canonical_id=?,verification='provider-match' WHERE fixture_id='fivedollar:78'", c);
    const state = await liveSnapshot(w.store, 'livescore:78');
    assert.equal(state.fixture.status, 'FT'); assert.equal(state.fixture.awayScore, 1);
  } finally { w.sqlite.close(); }
});

test('records sharing a canonical fixture through unified identities supply the final, whatever their verification label', async () => {
  const {liveSnapshot, publishLive} = await import('../../lib/football/live.mjs');
  const w = await world();
  try {
    const catalog = new Map(LEAGUES.map(l => [l.id, l]));
    const ours = normalizeFdfaFixture(raw(79, 'finished', {goals: {home: 2, away: 0, half_home: 1, half_away: 0}}), catalog);
    const frozen = {...ours, id: 'livescore:79', provider: 'livescore', externalId: '79', status: '2H', elapsed: 90, homeScore: 1, awayScore: 0, label: 'Live', regulationScore: undefined,
      home: {...ours.home, id: 'livescore:t10', provider: 'livescore'}, away: {...ours.away, id: 'livescore:t20', provider: 'livescore'},
      competition: {...ours.competition, id: 'livescore:100', provider: 'livescore', seasons: [{...ours.competition.seasons[0], id: 'livescore:100:2026', competitionId: 'livescore:100'}]}, seasonId: 'livescore:100:2026'};
    await w.service.saveFixtures([frozen], {liveOnly: true}); await publishLive(w.service, 'livescore:79');
    w.advance(3600000); await w.service.saveFixtures([ours], {liveOnly: true});
    const c = (await w.store.one("SELECT canonical_id FROM fixture_identities WHERE fixture_id='livescore:79'")).canonical_id;
    await w.store.run("UPDATE fixture_identities SET canonical_id=?,verification='provider-scoped' WHERE fixture_id='fivedollar:79'", c);
    const state = await liveSnapshot(w.store, 'livescore:79');
    assert.deepEqual([state.fixture.status, state.fixture.homeScore, state.fixture.awayScore], ['FT', 2, 0]);
  } finally { w.sqlite.close(); }
});

test('late live-provider record links to the already imported upcoming fixture (one public match); look-alikes stay separate', async () => {
  const {relinkNearbyFdfa} = await import('../../lib/football/fivedollar.mjs');
  const w = await world({start: '2026-11-20T17:00:00Z'});
  try {
    const catalog = new Map(LEAGUES.map(l => [l.id, l]));
    const ours = normalizeFdfaFixture(raw(11, 'scheduled'), catalog);
    const women = normalizeFdfaFixture(raw(12, 'scheduled', {teams: {home: {id: 30, name: 'Accra Lions'}, away: {id: 40, name: 'Hearts of Oak'}}}), catalog);
    await w.service.saveFixtures([ours, women]);   // imported days ahead by the 7-day download
    const asLive = (f, id, home, away) => ({...f, id: `livescore:${id}`, provider: 'livescore', externalId: String(id), status: 'NS',
      home: {...f.home, id: `livescore:t${id}h`, provider: 'livescore', name: home}, away: {...f.away, id: `livescore:t${id}a`, provider: 'livescore', name: away},
      competition: {...f.competition, id: 'livescore:100', provider: 'livescore', seasons: [{...f.competition.seasons[0], id: 'livescore:100:2026', competitionId: 'livescore:100'}]}, seasonId: 'livescore:100:2026'});
    const late = asLive(ours, 51, 'Team 10', 'Team 20'), lookalike = asLive(women, 52, 'Accra Lions Women', 'Hearts of Oak Women');
    await w.service.saveFixtures([late, lookalike]);   // live-only discovery, minutes before kickoff
    const canon = async id => (await w.store.one('SELECT canonical_id FROM fixture_identities WHERE fixture_id=?', id)).canonical_id;
    const r = await relinkNearbyFdfa(w.service);
    assert.equal(r.linked, 1, JSON.stringify(r));
    assert.equal(await canon(ours.id), await canon(late.id), 'the late record joins the imported fixture');
    assert.notEqual(await canon(women.id), await canon(lookalike.id), "women's team record is not merged with the men's fixture");
    const rows = (await w.store.all('SELECT payload FROM fixtures WHERE id IN (?,?)', ours.id, late.id)).map(x => JSON.parse(x.payload));
    assert.equal((await w.service.deduplicateFixtures(rows)).length, 1, 'one public match');
    assert.ok(await w.store.one('SELECT id FROM fixtures WHERE id=?', late.id), 'the original provider record is kept');
    assert.equal((await relinkNearbyFdfa(w.service)).linked, 0, 'idempotent');
  } finally { w.sqlite.close(); }
});
