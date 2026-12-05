// Fixture date and kick-off reconciliation (2026-12-05): published round schedules, linking calendar-only records to
// timed ones (standard abbreviations), date moves without duplicates, timezone boundaries, postponements, bounded and
// resumable runs, and stale identity reviews closed by new evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeSportsEvent} from '../../lib/football/adapters.mjs';
import {reconcileSchedules} from '../../lib/football/schedule-reconcile.mjs';
import {reconcileDateOnly, linkSameSlot} from '../../lib/football/date-reconcile.mjs';
import {matchdayView} from '../../lib/football/recommendations.mjs';
import {applyIdentities} from '../../lib/football/identity-migration.mjs';
import {apiFixture} from '../football-db.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';

const EPL = 'competition:england:premier-league';
async function world(now) {
  const db = database(); let t = Date.parse(now); db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, {}); await service.initialize();
  await db.store.run('INSERT OR IGNORE INTO canonical_entities(id,kind,name,payload,updated_at) VALUES(?,?,?,?,?)', EPL, 'competition', 'Premier League', '{}', 0);
  return {...db, service, at: x => { t = Date.parse(x); }};
}
const ev = (id, date, time, home, away, extra = {}) => ({idEvent: String(id), idLeague: '4328', strLeague: 'English Premier League', strSeason: '2026-2027', strSport: 'Soccer', dateEvent: date, strTime: time, strTimestamp: time ? `${date}T${time}` : null,
  idHomeTeam: `h${home}`, idAwayTeam: `a${away}`, strHomeTeam: home, strAwayTeam: away, strStatus: 'Not Started', intRound: '15', ...extra});
// A provider record built from the standard test fixture, with the given provider, names and date precision; its
// competition maps to the canonical Premier League.
let seq = 0;
async function record(w, provider, n, iso, home, away, {dateOnly = false} = {}) {
  const k = 500 + ++seq, base = normalizeFixture('api-football', apiFixture(k, 'NS', iso, k * 10 + 1, k * 10 + 2));
  const f = {...base, id: `${provider}:${n}`, provider, externalId: String(n), home: {...base.home, name: home}, away: {...base.away, name: away}, ...(dateOnly ? {kickoffPrecision: 'date'} : {})};
  await w.store.run('INSERT INTO entity_aliases(id,canonical_id,provider,provider_id,alias,normalized_alias,verified,source_url) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING', `alias:${base.competition.id}`, EPL, 'api-football', base.competition.id, 'epl', 'epl', 1, 'test');
  await w.service.saveFixtures([f]); return f;
}
const calendar = (w, n, date, home, away) => record(w, 'openfootball', n, `${date}T12:00:00Z`, home, away, {dateOnly: true});
const sports = rounds => ({calls: 0, async nextLeagueEvent() { this.calls++; return {intRound: '15', strSeason: '2026-2027'}; }, async round(id, r, season, counts) { this.calls++; const raw = rounds[r] ?? []; counts.raw = raw.length; return raw.map(e => normalizeSportsEvent(e)).filter(Boolean); }});

test('published round: confirmed times and a date move reach the calendar match; no time is ever guessed', async () => {
  const w = await world('2026-12-05T09:00:00Z');
  try {
    const a = await calendar(w, 1, '2026-12-12', 'Brentford FC', 'Manchester City FC');
    const b = await calendar(w, 2, '2026-12-12', 'Brighton & Hove Albion FC', 'Everton FC');   // moved to 13 Dec
    const c = await calendar(w, 3, '2026-12-12', 'Coventry City FC', 'Aston Villa FC');        // time not yet published
    w.service.sports = sports({15: [ev(901, '2026-12-12', '15:00:00', 'Brentford', 'Man City'), ev(902, '2026-12-13', '14:00:00', 'Brighton and Hove Albion', 'Everton'), ev(903, '2026-12-13', null, 'Coventry City', 'Aston Villa')]});
    const r = await reconcileSchedules(w.service, {budget: 2, leagues: [{id: '4328', canonical: EPL, name: 'English Premier League'}]});
    assert.equal(r.requests, 2); assert.equal(r.rounds, 1);
    assert.equal((await w.store.one("SELECT canonical_id c FROM entity_aliases WHERE provider_id='thesportsdb:4328'")).c, EPL, 'league alias created where none existed');
    const undated = JSON.parse((await w.store.one("SELECT payload FROM fixtures WHERE id='thesportsdb:903'")).payload);
    assert.equal(undated.kickoffPrecision, 'date', 'no published time: date only, never 12:00 or 15:00');
    await reconcileDateOnly(w.service);
    const canon = async id => (await w.store.one('SELECT canonical_id c FROM fixture_identities WHERE fixture_id=?', id)).c;
    assert.equal(await canon(a.id), await canon('thesportsdb:901'), '"Man City" is linked to "Manchester City FC"');
    assert.equal(await canon(b.id), await canon('thesportsdb:902'), 'date move linked');
    const audit = JSON.parse((await w.store.one('SELECT payload FROM football_cache WHERE id=?', `identity:relink:${b.id}`)).payload);
    assert.equal(audit.evidence.dayDifference, 1);
    // Day lists: the moved match appears once, on its confirmed day, in the visitor's timezone.
    const day = async (d, tz) => (await matchdayView(w.service, new URLSearchParams({day: 'date', from: d, to: d, timezone: tz}))).fixtures.map(f => `${f.home.name} v ${f.away.name}`);
    w.at('2026-12-05T09:10:00Z');
    const d12 = await day('2026-12-12', 'Europe/London'), d13 = await day('2026-12-13', 'Europe/London');
    assert.ok(d12.some(x => /Brentford/.test(x)) && !d12.some(x => /Brighton/.test(x)), JSON.stringify(d12));
    assert.equal(d13.filter(x => /Brighton/.test(x)).length, 1, 'moved match listed once, on 13 Dec');
    const kept = (await matchdayView(w.service, new URLSearchParams({day: 'date', from: '2026-12-12', to: '2026-12-12', timezone: 'Europe/London'}))).fixtures.find(f => /Coventry/.test(f.home.name));
    assert.equal(kept?.kickoffPrecision, 'date', 'still "to be confirmed" while no time is published');
  } finally { w.sqlite.close(); }
});

test('bounded and resumable: the request budget is respected and progress survives a restart', async () => {
  const w = await world('2026-12-05T09:00:00Z');
  try {
    w.service.sports = sports({15: [ev(911, '2026-12-12', '15:00:00', 'Fulham', 'Brentford')], 16: [ev(912, '2026-12-19', '15:00:00', 'Leeds United', 'Fulham')], 17: [], 18: []});
    const league = [{id: '4328', canonical: EPL, name: 'English Premier League'}];
    const first = await reconcileSchedules(w.service, {budget: 2, leagues: league});
    assert.equal(first.requests, 2); assert.ok(first.stoppedEarly);
    // "Restart": a new run continues with round 16 instead of repeating the round fetched before.
    w.service.sports = sports({15: [], 16: [ev(912, '2026-12-19', '15:00:00', 'Leeds United', 'Fulham')], 17: [], 18: []});
    const second = await reconcileSchedules(w.service, {budget: 1, leagues: league});
    assert.deepEqual(second.leagues[0].fetched.map(f => f.round), [16], 'resumed at the next due round');
    assert.ok(await w.store.one("SELECT id FROM fixtures WHERE id='thesportsdb:912'"));
    // Within 3 days of kick-off a round is re-checked every 3 h (postponements); otherwise every 12 h.
    w.at('2026-12-05T13:00:00Z'); w.service.sports = sports({15: [ev(911, '2026-12-12', '15:00:00', 'Fulham', 'Brentford', {strPostponed: 'yes', strStatus: 'Match Postponed'})], 16: [], 17: [], 18: []});
    const third = await reconcileSchedules(w.service, {budget: 4, leagues: league});
    assert.ok(!third.leagues[0].fetched.some(f => f.round === 15), 'not due yet (12 h rule)');
    w.at('2026-12-05T22:00:00Z'); await reconcileSchedules(w.service, {budget: 4, leagues: league});
    assert.equal((await w.store.one("SELECT status FROM fixtures WHERE id='thesportsdb:911'")).status, 'PST', 'postponement recorded on re-check');
  } finally { w.sqlite.close(); }
});

test('two timed providers: both teams by name within 15 minutes link; ambiguous or distant slots do not', async () => {
  const w = await world('2026-12-05T09:00:00Z');
  try {
    w.service.sports = sports({15: [ev(921, '2026-12-06', '14:00:00', 'Newcastle United', 'Sunderland'), ev(922, '2026-12-06', '16:30:00', 'Tottenham Hotspur', 'Arsenal')]});
    await reconcileSchedules(w.service, {budget: 2, leagues: [{id: '4328', canonical: EPL, name: 'English Premier League'}]});
    await record(w, 'livescore', 1, '2026-12-06T14:05:00Z', 'Newcastle', 'Sunderland'); await record(w, 'livescore', 2, '2026-12-06T20:00:00Z', 'Tottenham', 'Arsenal');
    const out = await linkSameSlot(w.service);
    const canon = async id => (await w.store.one('SELECT canonical_id c FROM fixture_identities WHERE fixture_id=?', id)).c;
    assert.equal(await canon('livescore:1'), await canon('thesportsdb:921'), 'same teams, same sides, 5 minutes apart');
    assert.notEqual(await canon('livescore:2'), await canon('thesportsdb:922'), '3.5 h apart: kept apart (conflict, not a guess)');
    assert.ok(out.linked >= 1);
  } finally { w.sqlite.close(); }
});

test('a merge review is closed when the plan now accepts the record; reviews still raised stay open', async () => {
  const w = await world('2026-12-05T09:00:00Z');
  try {
    for (const [id, entity] of [['identity:competition-merge:fivedollar:l1', 'fivedollar:l1'], ['identity:competition-merge:fivedollar:l2', 'fivedollar:l2']])
      await w.store.run('INSERT INTO verification_queue(id,kind,entity_id,source_url,payload,status,created_at) VALUES(?,?,?,?,?,?,?)', id, 'competition-merge', entity, 'test', JSON.stringify({kind: 'competition-merge', providerId: entity, evidence: {shared: 1, teams: 2}}), 'pending', 0);
    const plan = {groups: [], memberships: [{providerId: 'fivedollar:l1', canonicalId: EPL, evidence: {basis: 'team-overlap', shared: 18, ratio: 0.9, teams: 20}}],
      reviews: [{kind: 'competition-merge', canonicalId: EPL, providerId: 'fivedollar:l2', reason: 'insufficient team overlap', evidence: {shared: 1, teams: 2}}]};
    const changed = await applyIdentities(w.store, plan);
    assert.equal(changed.resolved, 1);
    const q = id => w.store.one('SELECT status,payload FROM verification_queue WHERE id=?', id);
    const one = await q('identity:competition-merge:fivedollar:l1');
    assert.equal(one.status, 'resolved'); assert.equal(JSON.parse(one.payload).resolution.evidence.shared, 18);
    assert.equal((await q('identity:competition-merge:fivedollar:l2')).status, 'pending');
  } finally { w.sqlite.close(); }
});

test('the TheSportsDB schedule stage is off unless explicitly enabled (free key: development and testing only)', async () => {
  const w = await world('2026-12-05T09:00:00Z');
  try {
    let called = 0; w.service.sports = {nextLeagueEvent: async () => { called++; return null; }, round: async () => { called++; return []; }};
    const r = await w.service.sync('schedule-reconcile');
    assert.equal(r.state, 'disabled'); assert.match(r.reason, /approved plan/); assert.equal(called, 0, 'no provider request');
  } finally { w.sqlite.close(); }
});

test('one stage run: two timed listings are linked first, so the calendar record of the same match is not ambiguous', async () => {
  const w = await world('2026-12-05T09:00:00Z');
  try {
    const cal = await calendar(w, 31, '2026-12-05', 'Brentford FC', 'Manchester City FC');
    const t1 = await record(w, 'fivedollar', 31, '2026-12-05T20:00:00Z', 'Brentford', 'Man City'), t2 = await record(w, 'thesportsdb', 31, '2026-12-05T20:00:00Z', 'Brentford', 'Manchester City');
    const r = await w.service.sync('date-reconcile');
    assert.equal(r.sameSlot.linked, 1, 'timed twins linked first');
    const canon = async id => (await w.store.one('SELECT canonical_id c FROM fixture_identities WHERE fixture_id=?', id)).c;
    assert.equal(new Set([await canon(cal.id), await canon(t1.id), await canon(t2.id)]).size, 1, 'one match');
  } finally { w.sqlite.close(); }
});
