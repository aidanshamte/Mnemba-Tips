// Correctness repair 2026-12-05: every prediction shown is accounted for; every settled result comes from the right
// match and a recorded observation. Shared settlement rule, same-slot identity rule, report headline per sport,
// out-of-order observations, basketball corrections, corrected editions and freshness.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {settleFootballPick, footballScore} from '../../lib/football/settlement.mjs';
import {gradeRecommendations, matchdayView} from '../../lib/football/recommendations.mjs';
import {linkSameSlot} from '../../lib/football/date-reconcile.mjs';
import {buildDigest, renderDigest} from '../../lib/football/daily-digest.mjs';
import {isStaleLive} from '../../lib/football/service.mjs';
import {staleLiveGame, normalizeGame, saveGames} from '../../lib/basketball/balldontlie.mjs';
import {settleBasketball} from '../../lib/basketball/markets.mjs';
import {gradeBasketballFinals} from '../../lib/basketball/service.mjs';
import {dailyReportStage, prepareCorrection, approveCorrection, recipientHash} from '../../lib/football/report-delivery.mjs';
import {digest} from '../../lib/football/digest.mjs';

const over = (line, win = 0.7) => ({market: 'total', selection: 'over', side: 'both', line, probabilities: {win}});
const H = 3600000, T0 = Date.parse('2026-12-04T19:00:00Z');

test('settlement rule: regulation score, extra time/penalties, documented voids, delayed kick-offs, conflicts', () => {
  const f = (status, extra = {}) => ({status, startsAt: T0, homeScore: 1, awayScore: 0, ...extra});
  assert.equal(settleFootballPick(over(0.5), f('FT')).settlement, 'win');
  // Extra time: settled on the separately recorded regulation score (1-1), never on 2-1 after extra time.
  assert.equal(settleFootballPick(over(2.5), f('AET', {homeScore: 2, awayScore: 1, regulationScore: {home: 1, away: 1}})).settlement, 'loss');
  assert.equal(settleFootballPick({market: 'result', selection: 'draw'}, f('PEN', {homeScore: 1, awayScore: 1, regulationScore: {home: 1, away: 1}, penaltyScore: {home: 4, away: 3}})).settlement, 'win');
  const noReg = settleFootballPick(over(1.5), f('AET', {homeScore: 2, awayScore: 1}));
  assert.equal(noReg.settlement, 'unresolved', 'a final after extra time without a regulation score is never inferred');
  assert.equal(footballScore(f('AET', {homeScore: 2, awayScore: 1})).regulation, null);
  for (const [st, why] of [['PST', /Postponed/], ['CANC', /Cancelled/], ['ABD', /Abandoned/], ['AWD', /Awarded/], ['WO', /Walkover/]]) { const r = settleFootballPick(over(0.5), f(st)); assert.equal(r.settlement, 'void'); assert.match(r.reason, why); }
  assert.equal(settleFootballPick(over(0.5), f('SUSP')).settlement, 'pending', 'suspended stays pending until a final or abandonment');
  assert.equal(settleFootballPick(over(0.5), f('2H')).settlement, 'pending', 'never a full-time result from 90 minutes or a live score');
  // Production cases: kick-off 45 and 30 minutes late are the same match, not a reschedule.
  assert.equal(settleFootballPick({market: 'result', selection: 'away'}, f('FT', {startsAt: T0 + 2731000, homeScore: 2, awayScore: 3}), {scheduledKickoff: T0}).settlement, 'win');
  assert.equal(settleFootballPick({market: 'double-chance', selection: 'X2'}, f('FT', {startsAt: T0 + 1794000, homeScore: 0, awayScore: 0}), {scheduledKickoff: T0}).settlement, 'win');
  assert.match(settleFootballPick(over(0.5), f('FT', {startsAt: T0 + 13 * H}), {scheduledKickoff: T0}).reason, /more than 12 hours/);
  assert.equal(settleFootballPick(over(0.5), f('FT'), {savedAt: T0 + 1}).settlement, 'excluded', 'saved after the actual kick-off is not pre-match');
  assert.equal(settleFootballPick(over(0.5), f('FT'), {conflict: true}).settlement, 'unresolved');
  assert.equal(settleFootballPick(over(0.5), f('FT'), {tracked: false}).settlement, 'excluded');
});

async function world(now) {
  const db = database(); let t = now; db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, {}); await service.initialize();
  return {...db, service, at: x => { t = typeof x === 'string' ? Date.parse(x) : x; }};
}
async function publish(store, at, picks) {
  const sel = picks.map(p => ({fixtureId: p.f.id, canonicalId: p.canonicalId ?? p.f.id, kickoff: p.kickoff ?? p.f.startsAt, tracked: p.tracked ?? true, home: p.f.home.name, away: p.f.away.name, recommendation: {primary: p.o, ruleVersion: 'matchday-preference-2'}, modelVersion: 'poisson-temporal-1', ...(p.experimental ? {experimental: p.experimental} : {})}));
  await store.run('INSERT INTO recommendation_lists(id,scope_key,published_at,rule_version,payload) VALUES(?,?,?,?,?)', 'list-' + at, 's', at, 'matchday-preference-2', JSON.stringify({selection: sel}));
  return 'list-' + at;
}

test('grader: a delayed kick-off is settled, the earlier void stays as a revision, reprocessing adds nothing', async () => {
  const w = await world(Date.parse('2026-12-03T00:00:00Z'));
  try {
    const f = normalizeFixture('api-football', apiFixture(7101, 'NS', '2026-12-04T19:00:00Z', 11, 12));
    await w.service.saveFixtures([f]);
    const list = await publish(w.store, Date.parse('2026-12-03T00:01:00Z'), [{f, o: {market: 'result', selection: 'away', probabilities: {win: 0.61}}}]);
    // The earlier (exact-equality) rule had recorded a void.
    await w.store.run('INSERT INTO recommendation_grades(id,list_id,fixture_id,recorded_at,payload) VALUES(?,?,?,?,?)', 'old', list, f.id, Date.parse('2026-12-04T21:00:00Z'), JSON.stringify({settlement: 'void', reason: 'Cancelled or rescheduled', homeScore: 2, awayScore: 3}));
    w.at('2026-12-04T22:00:00Z');
    await w.service.saveFixtures([{...f, status: 'FT', startsAt: f.startsAt + 2731000, homeScore: 2, awayScore: 3, regulationScore: {home: 2, away: 3}}]);
    await gradeRecommendations(w.service);
    const rows = await w.store.all('SELECT payload FROM recommendation_grades WHERE fixture_id=? ORDER BY recorded_at,rowid', f.id);
    assert.deepEqual(rows.map(r => JSON.parse(r.payload).settlement), ['void', 'win'], 'the revision is appended; the earlier grade is kept');
    await gradeRecommendations(w.service); await gradeRecommendations(w.service);
    assert.equal((await w.store.all('SELECT id FROM recommendation_grades WHERE fixture_id=?', f.id)).length, 2, 'repeated processing never duplicates grades');
  } finally { w.sqlite.close(); }
});

// A provider record saved through the normal path; its identity row is then set to the case under test
// (provider-scoped canonical, the given verified team canonicals and competition canonical).
let slotSeq = 0;
async function slot(w, id, provider, comp, at, home, away, {dateOnly = false} = {}) {
  const n = 8000 + ++slotSeq, base = normalizeFixture('api-football', apiFixture(n, 'NS', at, n * 10 + 1, n * 10 + 2));
  await w.service.saveFixtures([{...base, id, provider, externalId: id.split(':')[1], kickoffPrecision: dateOnly ? 'date' : 'instant', home: {...base.home, name: home[0]}, away: {...base.away, name: away[0]}}]);
  for (const [cid, kind] of [[home[1], 'team'], [away[1], 'team'], [comp, 'competition']]) await w.store.run('INSERT OR IGNORE INTO canonical_entities(id,kind,name,payload,updated_at) VALUES(?,?,?,?,?)', cid, kind, cid, '{}', 0);
  await w.store.run('INSERT INTO fixture_identities(fixture_id,canonical_id,home_canonical,away_canonical,competition_canonical,verification) VALUES(?,?,?,?,?,?) ON CONFLICT(fixture_id) DO UPDATE SET canonical_id=excluded.canonical_id,home_canonical=excluded.home_canonical,away_canonical=excluded.away_canonical,competition_canonical=excluded.competition_canonical,verification=excluded.verification',
    id, `fixture:${id}`, home[1], away[1], comp, 'provider-scoped');
}
const canon = async (store, id) => (await store.one('SELECT canonical_id c FROM fixture_identities WHERE fixture_id=?', id)).c;

test('same-slot identity: one match from two providers is linked by competition, slot and a shared verified team; never by name alone', async () => {
  const w = await world(Date.parse('2026-12-04T12:00:00Z'));
  try {
    const s = w.store, BL = 'competition:germany:bundesliga';
    // Production case: two Bayern entities (both verified), the same verified Paderborn, the same Bundesliga slot.
    await slot(w, 'fivedollar:1', 'fivedollar', BL, '2026-12-04T19:30:00Z', ['Bayern Munich', 'team:bayern-a'], ['Paderborn', 'team:paderborn']);
    await slot(w, 'openligadb:1', 'openligadb', BL, '2026-12-04T19:30:00Z', ['FC Bayern Munchen', 'team:bayern-b'], ['SC Paderborn 07', 'team:paderborn']);
    // Women's team of the shared opponent's slot: markers differ -> not linked.
    await slot(w, 'fivedollar:2', 'fivedollar', 'competition:england:wsl', '2026-12-04T15:00:00Z', ['Arsenal', 'team:arsenal'], ['Chelsea', 'team:chelsea']);
    await slot(w, 'livescore:2', 'livescore', 'competition:england:wsl', '2026-12-04T15:00:00Z', ['Arsenal Women', 'team:arsenal-w'], ['Chelsea', 'team:chelsea']);
    // Reversed orientation -> not linked.
    await slot(w, 'fivedollar:3', 'fivedollar', 'competition:x', '2026-12-04T18:00:00Z', ['A', 'team:a'], ['B', 'team:b']);
    await slot(w, 'livescore:3', 'livescore', 'competition:x', '2026-12-04T18:00:00Z', ['B', 'team:b'], ['A2', 'team:a2']);
    // Two candidates for one slot -> ambiguous, not linked.
    await slot(w, 'fivedollar:4', 'fivedollar', 'competition:y', '2026-12-04T17:00:00Z', ['C', 'team:c'], ['D', 'team:d']);
    await slot(w, 'livescore:4', 'livescore', 'competition:y', '2026-12-04T17:00:00Z', ['C1', 'team:c1'], ['D', 'team:d']);
    await slot(w, 'openligadb:4', 'openligadb', 'competition:y', '2026-12-04T17:10:00Z', ['C2', 'team:c2'], ['D', 'team:d']);
    // Date-only calendar record of a timed match (unverified home alias, the same verified away team).
    await slot(w, 'fivedollar:5', 'fivedollar', 'competition:england:efl-championship', '2026-12-04T20:00:00Z', ['Sheff Utd', 'team:sheff-unverified'], ['West Ham', 'team:west-ham']);
    await slot(w, 'openfootball:5', 'openfootball', 'competition:england:efl-championship', '2026-12-04T12:00:00Z', ['Sheffield United FC', 'team:sheffield'], ['West Ham United FC', 'team:west-ham'], {dateOnly: true});
    const out = await linkSameSlot(w.service);
    assert.equal(await canon(s, 'fivedollar:1'), await canon(s, 'openligadb:1'), 'Bayern v Paderborn linked');
    assert.equal(await canon(s, 'fivedollar:5'), await canon(s, 'openfootball:5'), 'Sheffield v West Ham linked to the timed record');
    assert.notEqual(await canon(s, 'fivedollar:2'), await canon(s, 'livescore:2'), "women's team kept distinct");
    assert.notEqual(await canon(s, 'fivedollar:3'), await canon(s, 'livescore:3'), 'reverse fixture never linked');
    assert.equal(new Set([await canon(s, 'fivedollar:4'), await canon(s, 'livescore:4'), await canon(s, 'openligadb:4')]).size, 3, 'ambiguous slot left for review');
    assert.ok(out.ambiguous >= 1 && out.linked === 2, JSON.stringify(out));
    const audit = JSON.parse((await s.one("SELECT payload FROM football_cache WHERE id='identity:relink:openfootball:5'")).payload);
    assert.equal(audit.rule, 'same-slot-1'); assert.equal(audit.from, 'fixture:openfootball:5'); assert.equal(audit.evidence.sharedTeam, 'team:west-ham');
    assert.equal((await linkSameSlot(w.service)).linked, 0, 'idempotent');
  } finally { w.sqlite.close(); }
});

test('out-of-order observations: football by phase and minute, basketball by period and clock; corrections still apply', async () => {
  const st = (status, elapsed) => ({status, payload: JSON.stringify({elapsed})});
  assert.equal(isStaleLive(st('2H', 60), {status: '1H', elapsed: 30}), true);
  assert.equal(isStaleLive(st('2H', 60), {status: '2H', elapsed: 55}), true);
  assert.equal(isStaleLive(st('2H', 60), {status: '2H', elapsed: 61, homeScore: 0}), false, 'a lower corrected score at a later minute applies');
  assert.equal(isStaleLive(st('NS', null), {status: '1H', elapsed: 2}), false);
  const g = (status, period, clock) => ({status, payload: JSON.stringify({period, clock})});
  assert.equal(staleLiveGame(g('LIVE', 3, '5:12'), g('LIVE', 2, '1:00')), true);
  assert.equal(staleLiveGame(g('LIVE', 3, '5:12'), g('LIVE', 3, '7:40')), true, 'more time left in the same quarter is older');
  assert.equal(staleLiveGame(g('LIVE', 3, '5:12'), g('LIVE', 3, '4:59')), false);
  assert.equal(staleLiveGame(g('LIVE', 4, '0:00'), g('NS', 0, '')), true);
  const w = await world(Date.parse('2026-12-04T20:00:00Z'));
  try {
    const f = normalizeFixture('api-football', apiFixture(7201, '2H', '2026-12-04T19:00:00Z', 21, 22));
    await w.service.saveFixtures([{...f, elapsed: 60, homeScore: 1, awayScore: 1}], {liveOnly: true});
    await w.service.saveFixtures([{...f, status: '1H', elapsed: 30, homeScore: 1, awayScore: 0}], {liveOnly: true});
    assert.equal((await w.store.one('SELECT status,home_score h FROM fixtures WHERE id=?', f.id)).status, '2H', 'older live response rejected');
    await w.service.saveFixtures([{...f, elapsed: 62, homeScore: 0, awayScore: 1}], {liveOnly: true});
    assert.equal(Number((await w.store.one('SELECT home_score h FROM fixtures WHERE id=?', f.id)).h), 0, 'corrected (lower) score applies');
  } finally { w.sqlite.close(); }
});

const team = (id, name) => ({id, full_name: name, name, abbreviation: name.slice(0, 3).toUpperCase(), city: name, conference: 'East', division: 'Atlantic'});
const bdl = (id, iso, hs, as, {final = true, period = 4} = {}) => ({id, date: iso.slice(0, 10), datetime: iso, season: 2026, status: final ? 'Final' : '3rd Qtr', period, time: final ? 'Final' : '5:12', postseason: false, home_team_score: hs, visitor_team_score: as, home_team: team(id * 10 + 1, `Home${id}`), visitor_team: team(id * 10 + 2, `Away${id}`)});

test('basketball: overtime included, integer lines push, a corrected final re-grades with the earlier grade kept', async () => {
  assert.equal(settleBasketball({key: 'total', selection: 'over', line: 220}, {homeScore: 112, awayScore: 108}), 'push');
  assert.equal(settleBasketball({key: 'winner', selection: 'away'}, {homeScore: 120, awayScore: 121}), 'correct', 'overtime final decides the winner market');
  const w = await world(Date.parse('2026-12-05T06:00:00Z'));
  try {
    const tip = '2026-12-05T02:30:00Z';
    await saveGames(w.store, [normalizeGame(bdl(9, tip, 70, 66, {final: false, period: 3}), w.store.now())]);
    const id = (await w.store.one('SELECT id FROM basketball_games')).id;
    await saveGames(w.store, [normalizeGame(bdl(9, tip, 60, 60, {final: false, period: 2}), w.store.now())]);
    assert.equal(JSON.parse((await w.store.one('SELECT payload FROM basketball_games')).payload).period, 3, 'older live observation rejected');
    await w.store.run('INSERT INTO basketball_predictions(id,game_id,model_version,created_at,starts_at,payload) VALUES(?,?,?,?,?,?)', 'p9', id, 'bball-elo-2', Date.parse('2026-12-04T20:00:00Z'), Date.parse(tip),
      JSON.stringify({winner: {home: 0.6, away: 0.4}, total: {expected: 220}, margin: {expected: 3}, selection: {state: 'qualifying', pick: {key: 'total', selection: 'over', line: 190.5, label: 'Over 190.5', probability: 0.6}}}));
    w.at('2026-12-05T06:10:00Z'); await saveGames(w.store, [normalizeGame(bdl(9, tip, 101, 97, {period: 5}), w.store.now())]);
    await gradeBasketballFinals(w.store);
    let g = JSON.parse((await w.store.one('SELECT payload FROM basketball_grades')).payload);
    assert.equal(g.winnerCorrect, true); assert.equal(g.overtime, 1); assert.equal(g.selection.result, 'correct');
    await gradeBasketballFinals(w.store); assert.equal((await w.store.all('SELECT * FROM basketball_grades')).length, 1, 'no duplicate grade');
    // Provider correction (lower score, different winner): re-graded, earlier grade kept.
    w.at('2026-12-05T09:00:00Z'); await saveGames(w.store, [normalizeGame(bdl(9, tip, 97, 101, {period: 5}), w.store.now())]);
    await gradeBasketballFinals(w.store);
    g = JSON.parse((await w.store.one('SELECT payload FROM basketball_grades')).payload);
    assert.equal(g.winnerCorrect, false); assert.equal(g.revisions.length, 1); assert.deepEqual(g.revisions[0].final, {home: 101, away: 97});
    await gradeBasketballFinals(w.store); assert.equal(JSON.parse((await w.store.one('SELECT payload FROM basketball_grades')).payload).revisions.length, 1, 'stable after the correction');
  } finally { w.sqlite.close(); }
});

// Report: zero qualifying picks but shown estimates; counts reconcile with rows; one match per canonical identity.
async function reportWorld() {
  const w = await world(Date.parse('2026-12-04T12:00:00Z'));
  const past = [], game = (id, home, away, day) => normalizeFixture('api-football', apiFixture(id, 'FT', `2026-11-${String(day).padStart(2, '0')}T15:00:00Z`, home, away));
  for (let i = 1; i <= 9; i++) past.push(game(3000 + i, 10, 100 + i, i), game(3100 + i, 20, 200 + i, i));
  await w.service.saveFixtures(past);
  const full = normalizeFixture('api-football', apiFixture(4001, 'NS', '2026-12-04T19:00:00Z', 10, 20)), none = normalizeFixture('api-football', apiFixture(4002, 'NS', '2026-12-04T20:00:00Z', 60, 70));
  await w.service.saveFixtures([full, none]);
  const {ModelLab} = await import('../../lib/football/model-lab.mjs');
  assert.equal((await new ModelLab(w.service).capture(full)).state, 'captured');
  return {...w, full, none};
}

test('report headline: what was shown and what happened, per sport, reconciled with its rows; forecasts unchanged', async () => {
  const w = await reportWorld();
  try {
    const forecasts = JSON.stringify(await w.store.all('SELECT * FROM analysis_forecasts ORDER BY id'));
    // A second provider record of the same match, linked to the same canonical identity: never a second match.
    const twin = {...w.full, id: 'fivedollar:4001', provider: 'fivedollar', externalId: '4001'};
    await w.service.saveFixtures([twin]);
    await w.store.run('UPDATE fixture_identities SET canonical_id=(SELECT canonical_id FROM fixture_identities WHERE fixture_id=?) WHERE fixture_id=?', w.full.id, twin.id);
    // A stale publication canonical id (published before the identity link) must not create a second experimental row.
    const pub = Date.parse('2026-12-04T13:00:00Z');
    await publish(w.store, pub, [{f: w.full, o: over(1.5), tracked: false, experimental: 'Not qualified: test'}, {f: twin, canonicalId: 'fixture:stale', o: over(2.5), experimental: 'Not qualified: test'}]);
    w.at('2026-12-04T22:00:00Z'); await w.service.saveFixtures([{...w.full, status: 'FT', homeScore: 2, awayScore: 1}, {...w.none, status: 'FT', homeScore: 0, awayScore: 0}]);
    w.at('2026-12-05T05:00:30Z');
    const d = await buildDigest(w.service, '2026-12-04', {zone: 'America/New_York'}), x = d.shown.football;
    assert.equal(d.overview.matchesWithPrimaryPick, 0, 'zero qualifying picks...');
    assert.equal(x.matches, 2, 'two matches, the twin record counted once'); assert.equal(x.shown, 1); assert.ok(x.correct + x.incorrect === 1, '...but the shown estimate is graded');
    assert.equal(x.rows.filter(r => r.card !== 'duplicate').length, x.matches);
    assert.equal(x.shown + Object.values(x.withoutEstimate).reduce((a, b) => a + b, 0), x.matches, 'shown + without an estimate = matches');
    assert.equal(['correct', 'incorrect', 'push', 'void', 'pending', 'unresolved', 'excluded'].reduce((n, k) => n + x[k], 0), x.shown, 'outcomes add up to the shown estimates');
    assert.equal(x.decisive, x.correct + x.incorrect); assert.equal(x.hitRate, x.decisive ? x.correct / x.decisive : null);
    assert.equal(d.experimentalRows.length, 1, 'one experimental row per current canonical match');
    assert.equal(d.experimentalRows[0].matchId, twin.id, 'the tracked record wins over an earlier date-only listing (fixed before kick-off)');
    assert.equal(d.experimentalMerged[0].fixtureId, w.full.id); assert.equal(d.experimentalMerged.length, 1);
    assert.equal(d.overview.distinctMatches, x.matches, 'overview uses the same population');
    assert.equal(d.operations.coverage.forecastBeforeKickoff, x.withSavedForecast, 'coverage section uses the headline forecast set');
    const {text, html} = renderDigest(d);
    assert.match(text, /WHAT MNEMBA SHOWED, AND WHAT HAPPENED\nFOOTBALL: 2 matches · 1 with a forecast saved before kick-off · 1 estimates shown/);
    assert.match(text, /NBA: 0 games/); assert.match(text, /QUALIFYING PICKS \(validated selection policy\): 0/);
    assert.match(html, /Football · what Mnemba showed/); assert.match(html, /NBA · what Mnemba showed/);
    assert.equal(JSON.stringify(await w.store.all('SELECT * FROM analysis_forecasts ORDER BY id')), forecasts, 'saved forecasts are never modified by grading or reporting');
  } finally { w.sqlite.close(); }
});

test('matchday freshness: a score carries its source observation time, never the time the view was rebuilt', async () => {
  const w = await reportWorld();
  try {
    w.at('2026-12-04T21:00:00Z'); await w.service.saveFixtures([{...w.full, status: 'FT', homeScore: 1, awayScore: 0}]);
    w.at('2026-12-04T23:30:00Z');
    const v = await matchdayView(w.service, new URLSearchParams({day: 'date', from: '2026-12-04', to: '2026-12-04', timezone: 'UTC'}));
    const f = v.fixtures.find(x => x.id === w.full.id), n = v.fixtures.find(x => x.id === w.none.id);
    assert.equal(f.observedAt, Date.parse('2026-12-04T21:00:00Z')); assert.equal(n.observedAt, null, 'not started: no score observation');
    assert.ok(v.updatedAt > f.observedAt, 'the rebuilt view is newer than the observation it shows');
  } finally { w.sqlite.close(); }
});

const ENV = {MNEMBA_REPORT_RECIPIENTS: 'a@example.com,b@example.com', MNEMBA_EMAIL_ENDPOINT: 'https://mnemba.unitedstates.communication.azure.com', MNEMBA_EMAIL_SENDER: 'DoNotReply@example.com', MNEMBA_INTERNAL_TOKEN: 'x'.repeat(40), IDENTITY_ENDPOINT: 'http://identity.local/token', IDENTITY_HEADER: 'h', MNEMBA_EMAIL_POLL_MS: '1'};
function acs() {
  const calls = {send: []};
  return {calls, fetcher: async (url, init = {}) => {
    if (String(url).startsWith('http://identity.local')) return Response.json({access_token: 't'});
    if (String(url).includes('/emails:send')) { const b = JSON.parse(init.body); calls.send.push({op: init.headers['Operation-Id'], to: b.recipients.to[0].address, subject: b.content.subject}); return Response.json({id: init.headers['Operation-Id'], status: 'Running'}, {status: 202}); }
    if (String(url).includes('/emails/operations/')) return Response.json({status: 'Succeeded'});
    throw Error('unexpected ' + url);
  }};
}

test('corrected edition: a new immutable version, sent once after approval under a distinct correction-delivery id; the original stays', async () => {
  const w = await reportWorld();
  try {
    w.service.env = ENV; w.at('2026-12-05T05:00:20Z');
    const first = acs(), orig = await dailyReportStage(w.service, {fetcher: first.fetcher});
    assert.equal(first.calls.send.length, 2);
    const before = JSON.stringify(await w.store.all('SELECT * FROM report_deliveries ORDER BY id'));
    w.at('2026-12-05T10:00:00Z');
    const c = await prepareCorrection(w.service, '2026-12-04', 'Delayed kick-offs were voided and duplicate listings counted twice');
    assert.equal(c.version, 2); assert.equal(c.digest.correction.supersedes, orig.reportId);
    const run1 = acs(); await dailyReportStage(w.service, {fetcher: run1.fetcher}); assert.equal(run1.calls.send.length, 0, 'nothing is sent before approval');
    await approveCorrection(w.service, c.id);
    w.at('2026-12-05T11:00:00Z'); const run2 = acs(), r2 = await dailyReportStage(w.service, {fetcher: run2.fetcher});
    assert.equal(run2.calls.send.length, 2); assert.ok(run2.calls.send.every(m => /^Corrected: Mnemba Tips daily report/.test(m.subject)));
    const ids = await Promise.all(['a@example.com', 'b@example.com'].map(async to => digest(['correction-delivery', c.id, recipientHash(to)])));
    assert.deepEqual((await w.store.all('SELECT id FROM report_deliveries WHERE report_id=? ORDER BY id', c.id)).map(r => r.id).sort(), ids.sort(), 'distinct correction-delivery identifiers');
    assert.equal(JSON.stringify(await w.store.all('SELECT * FROM report_deliveries WHERE report_id=? ORDER BY id', orig.reportId)), before, 'original receipts untouched');
    assert.equal(r2.corrections[0].version, 2);
    w.at('2026-12-05T12:00:00Z'); const run3 = acs(); await dailyReportStage(w.service, {fetcher: run3.fetcher}); assert.equal(run3.calls.send.length, 0, 'sent once');
    assert.equal(JSON.parse((await w.store.one('SELECT payload FROM daily_reports WHERE id=?', orig.reportId)).payload).correction, undefined, 'original report unchanged');
  } finally { w.sqlite.close(); }
});
