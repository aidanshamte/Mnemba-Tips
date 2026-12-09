// Adaptive team profiles: both teams learn after each verified final; duplicates teach nothing twice; corrections replace
// (not add) a contribution; delayed/missing corners and cards; score-before-learning; no future leakage; immutable
// forecasts; coherent basketball markets with overtime and pushes; homepage basketball counts and filters; scheduling.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {normalizeGame, saveGames} from '../../lib/basketball/balldontlie.mjs';
import {processProfiles, teamProfile, footballForecast, footballProfileEvaluation, profileTick, teamProfilesStage, profileReport, PROFILE_RULES, basketballForecast} from '../../lib/football/team-profiles.mjs';
import {basketballMarkets, settleBasketball, selectBasketball} from '../../lib/basketball/markets.mjs';
import {basketballDay} from '../../lib/basketball/service.mjs';
import {CRON_JOBS, BEST_EFFORT} from '../../lib/football/scheduled.mjs';

const H = 3600000;
async function world(start) { const db = database(); let t = Date.parse(start); db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, {}); await service.initialize(); return {...db, service, set: x => { t = x; }, now: () => t}; }
async function final(w, id, iso, h, a, hs, as, extra = {}) {
  const f = normalizeFixture('api-football', apiFixture(id, 'FT', iso, h, a)); Object.assign(f, {homeScore: hs, awayScore: as, ...extra}); await w.service.saveFixtures([f]);
  await w.store.run('UPDATE fixtures SET home_score=?,away_score=?,payload=?,updated_at=? WHERE id=?', hs, as, JSON.stringify(f), w.now(), f.id); return f;
}
const prof = async (w, id) => teamProfile(w.store, 'football', (await w.store.one('SELECT canonical_id FROM entity_aliases WHERE provider_id=?', id))?.canonical_id ?? id);

test('both teams learn from a verified final; the forecast is scored before learning; duplicates teach once', async () => {
  const w = await world('2026-11-20T00:00:00Z');
  try {
    const f = await final(w, 1, '2026-11-19T12:00:00Z', 10, 20, 3, 0);
    const before = (await w.store.all('SELECT id,payload FROM analysis_forecasts')).map(r => r.id + r.payload).join();
    const r = await processProfiles(w.service);
    assert.equal(r.football.applied, 1);
    const [h, a] = [await prof(w, f.home.id), await prof(w, f.away.id)];
    assert.equal(h.matches, 1); assert.equal(a.matches, 1);
    assert.ok(h.att > 0 && a.con > 0, 'scorer attack up, opponent defence weaker');
    assert.ok(a.att < 0 && h.con < 0, 'blanked side attack down, clean sheet improves defence');
    const u = await w.store.one("SELECT payload,observed_at,applied_at,rule_version FROM profile_updates WHERE family='score'"), p = JSON.parse(u.payload);
    assert.equal(u.rule_version, PROFILE_RULES.football);
    assert.deepEqual(p.prior.home, {att: 0, con: 0, n: 0}, 'previous state recorded');
    const fresh = footballForecast({att: 0, con: 0, n: 0, form: {att: 0, con: 0}, last: []}, {att: 0, con: 0, n: 0, form: {att: 0, con: 0}, last: []}, {muH: 1.45, muA: 1.15, n: 0});
    assert.deepEqual(p.preResult.probabilities, fresh.probabilities.map(x => Math.round(x * 1e4) / 1e4), 'scored from the state before the result');
    // Duplicate delivery: same record re-saved, processed again.
    await w.store.run('UPDATE fixtures SET updated_at=? WHERE id=?', w.now() + 1, f.id);
    w.set(w.now() + 10 * 60000); const again = await processProfiles(w.service);
    assert.equal(again.football.applied, 0); assert.equal((await prof(w, f.home.id)).matches, 1, 'a duplicate never teaches twice');
    assert.equal(Number((await w.store.one('SELECT COUNT(*) n FROM profile_updates WHERE family=\'score\'')).n), 1);
    assert.equal((await w.store.all('SELECT id,payload FROM analysis_forecasts')).map(r => r.id + r.payload).join(), before, 'historical forecasts untouched');
  } finally { w.sqlite.close(); }
});

test('opponent strength matters: four goals against a strong defence move attack more than against a weak one', async () => {
  const w = await world('2026-11-25T00:00:00Z');
  try {
    // Team 31 concedes a lot (weak), team 32 concedes nothing (strong), over the same opponents.
    for (let i = 0; i < 6; i++) { await final(w, 100 + i, `2026-11-0${1 + i}T12:00:00Z`, 40 + i, 31, 4, 0); await final(w, 200 + i, `2026-11-0${1 + i}T15:00:00Z`, 50 + i, 32, 0, 0); }
    await final(w, 300, '2026-11-20T12:00:00Z', 60, 31, 4, 0); await final(w, 301, '2026-11-20T15:00:00Z', 61, 32, 4, 0);
    await processProfiles(w.service);
    const vsWeak = (await prof(w, normalizeFixture('api-football', apiFixture(300, 'FT', '2026-11-20T12:00:00Z', 60, 31)).home.id)).att;
    const vsStrong = (await prof(w, normalizeFixture('api-football', apiFixture(301, 'FT', '2026-11-20T15:00:00Z', 61, 32)).home.id)).att;
    assert.ok(vsStrong > vsWeak + 0.02, `${vsStrong} vs ${vsWeak}`);
  } finally { w.sqlite.close(); }
});

test('a corrected final replaces its earlier contribution (superseded + replay), never adds a match', async () => {
  const w = await world('2026-11-20T00:00:00Z');
  try {
    const f = await final(w, 2, '2026-11-19T12:00:00Z', 11, 21, 5, 0); await processProfiles(w.service);
    w.set(w.now() + H); await final(w, 2, '2026-11-19T12:00:00Z', 11, 21, 1, 0);   // provider correction
    w.set(w.now() + H); const r = await processProfiles(w.service);
    assert.equal(r.football.corrections, 1);
    const rows = await w.store.all("SELECT state,payload FROM profile_updates WHERE family='score' ORDER BY applied_at");
    assert.deepEqual(rows.map(x => x.state), ['superseded', 'applied'], 'the old record is kept for audit and marked superseded');
    const h = await prof(w, f.home.id); assert.equal(h.matches, 1, 'still one match');
    const w2 = await world('2026-11-20T00:00:00Z'); try { await final(w2, 2, '2026-11-19T12:00:00Z', 11, 21, 1, 0); await processProfiles(w2.service); assert.equal((await prof(w2, f.home.id)).att, h.att, 'identical to learning the corrected score once'); } finally { w2.sqlite.close(); }
  } finally { w.sqlite.close(); }
});

test('corners and cards update later when they arrive; missing statistics never block goals and are recorded as missing', async () => {
  const w = await world('2026-11-20T00:00:00Z');
  try {
    const f = await final(w, 3, '2026-11-19T12:00:00Z', 12, 22, 2, 1);
    const g = await final(w, 4, '2026-11-19T15:00:00Z', 13, 23, 0, 0);
    await processProfiles(w.service);
    assert.equal((await prof(w, f.home.id)).matches, 1, 'goals learned without statistics'); assert.equal((await prof(w, f.home.id)).corners ?? null, null, 'missing is not zero');
    w.set(w.now() + 2 * H); await final(w, 3, '2026-11-19T12:00:00Z', 12, 22, 2, 1, {corners: {home: 7, away: 3}, cards: {home: 2, away: 4}});
    await processProfiles(w.service);
    const h = await prof(w, f.home.id); assert.deepEqual([h.corners.for, h.corners.against, h.corners.n, h.cards.for], [7, 3, 1, 2]); assert.equal(h.matches, 1, 'statistics do not count as another match');
    w.set(Date.parse('2026-11-23T00:00:00Z')); await processProfiles(w.service);
    const miss = await w.store.all("SELECT family,payload FROM profile_updates WHERE state='missing' ORDER BY family"); void g;
    assert.deepEqual(miss.map(r => r.family), ['cards', 'corners'], 'each statistic is recorded missing on its own, never as zero');
    assert.equal(JSON.parse(miss[0].payload).value, null);
  } finally { w.sqlite.close(); }
});

test('no leakage: a final within 2 h of kickoff is not learned yet; evaluation uses only results known before each forecast', async () => {
  const w = await world('2026-11-20T13:00:00Z');
  try {
    await final(w, 5, '2026-11-20T12:00:00Z', 14, 24, 2, 0);
    assert.equal((await processProfiles(w.service)).football.applied, 0);
    // Evaluation: a graded production forecast made BEFORE an earlier-kickoff result became known must not see it.
    for (let i = 0; i < 4; i++) await final(w, 400 + i, `2026-11-1${i}T12:00:00Z`, 70, 71, 3, 0);
    const x = normalizeFixture('api-football', apiFixture(410, 'FT', '2026-11-15T12:00:00Z', 70, 71)); x.homeScore = 0; x.awayScore = 0; await w.service.saveFixtures([x]);
    // Forecast captured on the 12th at 13:00 (one hour after match 402's kickoff, so 402 must be excluded).
    await w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', 'fz', x.id, 'poisson-temporal-1', Date.parse('2026-11-12T13:00:00Z'), x.startsAt, Date.parse('2026-11-12T13:00:00Z'), 1, JSON.stringify({probabilities: [0.4, 0.3, 0.3], expectedGoals: [1.3, 1.1]}), '{}');
    await w.store.run("INSERT INTO analysis_grades(id,fixture_id,result_known_at,outcome,payload) VALUES('fz',?,?,1,'{\"homeScore\":0,\"awayScore\":0}')", x.id, x.startsAt + 2 * H);
    const ev = await footballProfileEvaluation(w.store, {since: 0});
    assert.equal(ev.matches, 1); assert.equal(ev.sparseExcluded, 1, 'only two prior results were known (402 and 403 were not), so it is sparse and excluded');
  } finally { w.sqlite.close(); }
});

test('basketball markets are coherent; overtime counts for winner and totals; integer lines push', () => {
  const pred = {winner: {home: 0.64}, margin: {expected: 4.2}, total: {expected: 226}};
  const m = basketballMarkets(pred, {marginSd: 13, totalSd: 18, teamSd: 11}, {total: 228.5}, {home: 'A', away: 'B'});
  const get = (k, s) => m.find(x => x.key === k && x.selection === s);
  assert.ok(Math.abs(get('winner', 'home').probability + get('winner', 'away').probability - 1) < 1e-3);
  assert.ok(Math.abs(get('total', 'over').probability + get('total', 'under').probability - 1) < 1e-3);
  assert.ok(get('spread-7.5', 'home').probability < get('spread-3.5', 'home').probability && get('spread-3.5', 'home').probability < get('spread3.5', 'home').probability && get('spread3.5', 'home').probability < get('spread7.5', 'home').probability, 'handicap coverage monotone in the line');
  assert.match(get('winner', 'home').label, /overtime/);
  // 112-110 after overtime: winner and total include OT.
  const ot = {homeScore: 112, awayScore: 110, period: 5};
  assert.equal(settleBasketball(get('winner', 'home'), ot), 'correct');
  assert.equal(settleBasketball({key: 'total', selection: 'over', line: 222}, ot), 'push', 'integer total line pushes');
  assert.equal(settleBasketball({key: 'spread-2', selection: 'home', line: -2}, ot), 'push', 'integer spread pushes');
  assert.equal(settleBasketball({key: 'spread-3.5', selection: 'home', line: -3.5}, ot), 'incorrect');
  assert.equal(settleBasketball({key: 'team-away', selection: 'over', line: 109.5}, ot), 'correct');
  assert.equal(selectBasketball(m, {qualified: []}).state, 'not-qualifying', 'no forced pick without validated markets');
  assert.equal(selectBasketball(m, {qualified: ['winner']}).pick.key, 'winner');
  // Ranked by edge over each selection's usual rate, not raw probability: an easy +7.5 line does not win by default.
  const easy = [{key: 'spread7.5', selection: 'home', line: 7.5, probability: 0.85}, {key: 'winner', selection: 'home', probability: 0.75}];
  assert.equal(selectBasketball(easy, {qualified: ['spread7.5', 'winner'], baseRates: {'spread7.5': 0.72, winner: 0.51}}).pick.key, 'winner');
  assert.equal(selectBasketball(easy, {qualified: ['spread7.5'], baseRates: {'spread7.5': 0.83}}).state, 'not-qualifying', 'no edge over the usual rate, no pick');
  assert.match(selectBasketball(easy, {qualified: ['winner'], baseRates: {winner: 0.51}, policyGate: {passed: false, reason: 'Selection policy overconfident on later games (61% correct vs 75% stated): estimates only'}}).reason, /overconfident/, 'a policy that failed its calibration gate publishes estimates only');
  const bf = basketballForecast({off: 2, def: -1, n: 9}, {off: 0, def: 0, n: 9}, {L: 113, hca: 2.5, varM: 169, varT: 324, n: 900});
  assert.ok(bf.pOvertime > 0 && bf.total > 226, 'expected overtime points are added to full-game totals');
});

const team = (id, name, abbr) => ({id, full_name: name, name, abbreviation: abbr, city: name, conference: 'East', division: 'Atlantic'});
const bdl = (id, iso, h, a, hs, as, status = 'Final', period = 4) => ({id, date: iso.slice(0, 10), datetime: iso, season: 2026, status: hs == null ? iso : status, period: hs == null ? 0 : period, time: status === 'Final' ? 'Final' : '5:00', postseason: false,
  home_team_score: hs ?? 0, visitor_team_score: as ?? 0, home_team: team(h, `T${h}`, `T${h}`), visitor_team: team(a, `T${a}`, `T${a}`)});

test('basketball: profiles learn after finals (overtime normalised) and the homepage day view counts each game once', async () => {
  const w = await world('2026-11-28T03:00:00Z');
  try {
    await saveGames(w.store, [bdl(1, '2026-11-27T00:30:00Z', 1, 2, 120, 118, 'Final', 5), bdl(2, '2026-11-28T00:00:00Z', 3, 4, 101, 99, '4th Qtr', 4), bdl(3, '2026-11-28T23:30:00Z', 1, 3)].map(g => normalizeGame(g, w.now())));
    const r = await processProfiles(w.service, {sports: ['basketball']}); assert.equal(r.basketball.applied, 1);
    const u = JSON.parse((await w.store.one("SELECT payload FROM profile_updates WHERE sport='basketball'")).payload);
    assert.equal(u.overtimePeriods, 1); assert.ok(u.expected48.length === 2);
    const day = await basketballDay(w.service, new URLSearchParams({day: 'custom', from: '2026-11-27', to: '2026-11-28', timezone: 'UTC'}));
    assert.equal(day.counts.games, 3); assert.equal(day.counts.finished + day.counts.live + day.counts.upcoming, 3);
    assert.equal(day.games.find(g => g.status === 'LIVE').period, 4);
    assert.ok(day.games.find(g => g.phase === 'upcoming').limitation, 'an unforecast game states its limitation');
    const live = await basketballDay(w.service, new URLSearchParams({day: 'custom', from: '2026-11-27', to: '2026-11-28', timezone: 'UTC', status: 'live'}));
    assert.equal(live.counts.games, 1);
    const q = await basketballDay(w.service, new URLSearchParams({day: 'custom', from: '2026-11-27', to: '2026-11-28', timezone: 'UTC', q: 't3'}));
    assert.equal(q.counts.games, 2);
  } finally { w.sqlite.close(); }
});

test('learning runs without visitors: hourly stage after results, live-worker tick once caught up, report section', async () => {
  assert.ok(CRON_JOBS['0 * * * *'].indexOf('team-profiles') === CRON_JOBS['0 * * * *'].indexOf('results') + 1);
  assert.ok(BEST_EFFORT.has('team-profiles') && BEST_EFFORT.has('priority-import') && CRON_JOBS['40 3 * * *'].includes('profile-evaluation'));
  assert.match(readFileSync('scripts/azure/live-worker.mjs', 'utf8'), /profileTick\(service\)/);
  const w = await world('2026-11-20T00:00:00Z');
  try {
    assert.equal((await profileTick(w.service)).state, 'backlog', 'no live-worker learning until the history is processed in order');
    await final(w, 7, '2026-11-19T12:00:00Z', 15, 25, 1, 1);
    const st = await teamProfilesStage(w.service); assert.equal(st.football.applied, 1); assert.equal(st.backlog, 0);
    w.set(w.now() + 3 * H); await final(w, 8, '2026-11-20T00:00:00Z', 15, 26, 2, 2);
    const t = await profileTick(w.service); assert.equal(t.state, 'success'); assert.equal(t.football.applied, 1); assert.ok(t.latency.medianMin >= 0, 'latency measured');
    const rep = await profileReport(w.store, 0); assert.equal(rep.football.updates, 2); assert.match(rep.numericUse, /Shadow only/);
    // The public football model in the text is read from model_runtime at report time (no stale hard-coded name).
    await w.store.run("INSERT INTO model_runtime(id,model_version,parameter_id,updated_at) VALUES('primary','sf1-pt2-1',NULL,?) ON CONFLICT(id) DO UPDATE SET model_version=excluded.model_version,updated_at=excluded.updated_at", Date.parse('2026-12-08T15:10:27Z'));
    const rep2 = await profileReport(w.store, 0); assert.match(rep2.numericUse, /public model sf1-pt2-1 since 2026-12-08: home.draw.away from stat-features-1, goal markets from poisson-temporal-2/); assert.doesNotMatch(rep2.numericUse, /since 2026-12-03/);
    assert.equal(st.scope, 'full'); w.set(w.now() + H); await final(w, 9, '2026-11-20T01:00:00Z', 25, 15, 0, 3);
    const st2 = await teamProfilesStage(w.service); assert.equal(st2.scope, 'recent', 'hourly runs scan recent finals once caught up'); assert.equal(st2.football.applied, 1);
    // A corrected final is still found through the recent-window corrections query.
    w.set(w.now() + 60000); await final(w, 9, '2026-11-20T01:00:00Z', 25, 15, 4, 3); w.set(w.now() + 60000);
    const st3 = await teamProfilesStage(w.service); assert.equal(st3.football.corrections, 1);
  } finally { w.sqlite.close(); }
});

test('processable-backlog gate: finals held for a missing regulation score are kept and counted apart, and do not block live learning', async () => {
  const w = await world('2026-12-05T00:00:00Z');
  try {
    // 60 extra-time finals whose providers gave no regulation score (the 82 held in production were of this kind).
    for (let i = 0; i < 60; i++) {
      const f = normalizeFixture('api-football', apiFixture(5000 + i, 'AET', `2026-11-${String(1 + (i % 28)).padStart(2, '0')}T${String(10 + (i % 10)).padStart(2, '0')}:00:00Z`, 600 + i, 700 + i));
      Object.assign(f, {homeScore: 2, awayScore: 1}); delete f.regulationScore; await w.service.saveFixtures([f]);
      await w.store.run('UPDATE fixtures SET status=?,home_score=?,away_score=?,payload=?,updated_at=? WHERE id=?', 'AET', 2, 1, JSON.stringify(f), w.now(), f.id);
    }
    await final(w, 5999, '2026-12-04T12:00:00Z', 15, 25, 1, 0);
    const st = await teamProfilesStage(w.service);
    assert.equal(st.football.applied, 1, 'the processable final is learned');
    assert.equal(st.football.conflicts, 60, 'every extra-time final without a regulation score is held');
    assert.equal(st.backlog, 0); assert.equal(st.unresolved, 60, 'held finals reported separately, not dropped');
    const state = (await w.store.cache('profiles:state')).data; assert.equal(state.caughtUp, true); assert.equal(state.unresolved, 60);
    assert.equal(Number((await w.store.one("SELECT COUNT(*) n FROM profile_updates WHERE family='score'")).n), 1, 'no score invented for a held final');
    const held = (await w.store.cache(`profiles:held:${(await w.store.one('SELECT COALESCE(i.canonical_id,f.id) mk FROM fixtures f LEFT JOIN fixture_identities i ON i.fixture_id=f.id WHERE f.status=?', 'AET')).mk}`))?.data;
    assert.equal(held?.state, 'invalid'); assert.match(held.reason, /regulation score/);
    // Live learning is open again for a fresh final.
    w.set(w.now() + 3 * H); await final(w, 6000, '2026-12-05T00:00:00Z', 15, 26, 2, 2);
    const t = await profileTick(w.service); assert.equal(t.state, 'success'); assert.equal(t.football.applied, 1);
    // A processable final that has not been tried yet still counts as backlog.
    await final(w, 6001, '2026-11-30T12:00:00Z', 27, 28, 0, 0);
    const n = Number((await w.store.one(`SELECT COUNT(*) n FROM fixtures f LEFT JOIN fixture_identities i ON i.fixture_id=f.id WHERE f.status IN ('FT','FINISHED','AET','PEN') AND NOT EXISTS (SELECT 1 FROM profile_updates u WHERE u.sport='football' AND u.match_key=COALESCE(i.canonical_id,f.id) AND u.family='score') AND NOT EXISTS (SELECT 1 FROM football_cache h WHERE h.id='profiles:held:'||COALESCE(i.canonical_id,f.id) AND h.expires_at>?)`, w.now())).n);
    assert.equal(n, 1, 'an untried final is not hidden by the held rule');
    // When the held results expire unprocessed, they are counted again (the gate never forgets them).
    w.set(w.now() + 8 * 24 * H);
    const later = Number((await w.store.one(`SELECT COUNT(*) n FROM football_cache WHERE id LIKE 'profiles:held:%' AND expires_at>?`, w.now())).n);
    assert.equal(later, 0, 'held markers expire, so the next full scan re-checks them');
  } finally { w.sqlite.close(); }
});
