// BALLDONTLIE evidence normalisation: verified finals only, regulation separated from overtime, missing is not zero,
// inconsistent rows quarantined with a reason, latest fetch wins, idempotent re-runs, no provider calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {saveRaw} from '../../lib/basketball/bdl-collect.mjs';
import {footballMatch, nbaGame, footballTeamStats, nbaTeamBox, normalizeBdl, leagueOf, goalEvents} from '../../lib/basketball/bdl-normalize.mjs';

const fm = (o = {}) => ({id: 1, season: 2025, home_team_id: 5, away_team_id: 14, date: '2026-05-24T15:00:00.000Z', status: 'STATUS_FULL_TIME', status_state: 'final', status_detail: 'FT', home_score: 0, away_score: 3, first_half_home_score: 0, first_half_away_score: 2, ...o});
const ng = (o = {}) => ({id: 9, season: 2025, datetime: '2025-10-21T23:30:00.000Z', status: 'Final', status_state: 'final', period: 6, postseason: false, postponed: false, home_team_score: 125, visitor_team_score: 124,
  home_q1: 27, home_q2: 24, home_q3: 24, home_q4: 29, home_ot1: 11, home_ot2: 10, home_ot3: null, visitor_q1: 30, visitor_q2: 27, visitor_q3: 22, visitor_q4: 25, visitor_ot1: 11, visitor_ot2: 9, visitor_ot3: null,
  home_team: {id: 21}, visitor_team: {id: 11}, ...o});

test('leagues by path; NBA v1 and v2 are one league', () => {
  assert.equal(leagueOf('/v1/games'), 'nba'); assert.equal(leagueOf('/nba/v2/stats/advanced'), 'nba'); assert.equal(leagueOf('/v2/odds'), 'nba', 'NBA odds are basketball, not a league called v2'); assert.equal(leagueOf('/epl/v2/matches'), 'epl'); assert.equal(leagueOf('/fifa/worldcup/v1/matches'), 'fifa');
});

test('football matches: verified finals only; void and scheduled are not validated; impossible scores quarantined', () => {
  const ok = footballMatch('epl', fm()); assert.equal(ok.state, 'ok'); assert.deepEqual([ok.reg_home, ok.reg_away, ok.ht_home, ok.ht_away], [0, 3, 0, 2]);
  assert.equal(footballMatch('epl', fm({status_state: 'scheduled', status: 'STATUS_SCHEDULED'})).state, 'not-final');
  assert.equal(footballMatch('ligue1', fm({status: 'STATUS_CANCELED', status_state: 'post'})).state, 'void');
  assert.equal(footballMatch('epl', fm({first_half_away_score: 4})).state, 'quarantined');
  assert.equal(footballMatch('epl', fm({home_score: null})).state, 'quarantined');
  // FIFA endpoint shape: nested teams and season, separate extra time and penalties.
  const wc = {id: 1, datetime: '2026-06-11T19:00:00.000Z', status: 'completed', status_state: 'final', season: {id: 1, year: 2026}, home_team: {id: 1}, away_team: {id: 2}, home_score: 2, away_score: 0, first_half_home_score: 1, first_half_away_score: 0, second_half_home_score: 1, second_half_away_score: 0, extra_time_home_score: null, extra_time_away_score: null, home_score_penalties: null};
  const w1 = footballMatch('fifa', wc); assert.equal(w1.state, 'ok'); assert.deepEqual([w1.season, w1.home_team_id, w1.reg_home, w1.reg_away, w1.ot_periods], [2026, 1, 2, 0, 0]);
  const w2 = footballMatch('fifa', {...wc, home_score: 3, away_score: 2, second_half_away_score: 2, extra_time_home_score: 1, extra_time_away_score: 0, home_score_penalties: 4});
  assert.equal(w2.state, 'ok'); assert.deepEqual([w2.reg_home, w2.reg_away, w2.ot_periods], [2, 2, 1], 'regulation from halves; extra time separate; penalties ignored');
  assert.equal(footballMatch('fifa', {...wc, home_score: 5}).state, 'quarantined', 'halves must reconcile with the final');
  const aet = footballMatch('ucl', fm({status_detail: 'AET'})); assert.equal(aet.state, 'ok'); assert.equal(aet.reg_home, null, 'extra time: regulation score unknown, not assumed');
});

test('NBA games: regulation = Q1..Q4, overtime counted separately, quarters must reconcile with the final', () => {
  const g = nbaGame(ng()); assert.equal(g.state, 'ok'); assert.deepEqual([g.reg_home, g.reg_away, g.ot_periods, g.ht_home, g.ht_away], [104, 104, 2, 51, 57]);
  assert.equal(nbaGame(ng({home_ot2: 9})).state, 'quarantined', 'scores that do not add up are not trusted');
  assert.equal(nbaGame(ng({home_q3: null})).state, 'quarantined');
  assert.equal(nbaGame(ng({home_ot1: null, home_ot2: null, visitor_ot1: null, visitor_ot2: null, home_team_score: 104, visitor_team_score: 104, period: 4})).state, 'quarantined', 'a tie with no overtime is impossible');
  assert.equal(nbaGame(ng({status_state: 'in', status: '3rd Qtr'})).state, 'not-final');
  assert.equal(nbaGame(ng({postponed: true})).state, 'void');
});

test('football team statistics: missing stays null; inconsistent rows quarantined; a single team is incomplete', () => {
  const match = {...footballMatch('epl', fm()), league: 'epl'};
  const a = {match_id: 1, team_id: 5, shots: 10, shots_on_target: 3, corners: 7, yellow_cards: 2, red_cards: 0, fouls: 10, expected_goals: 1.7, possession_pct: 38.8};
  const b = {match_id: 1, team_id: 14, shots: 19, shots_on_target: 10, corners: null, yellow_cards: 1, red_cards: 0, fouls: 7, expected_goals: 2.21, possession_pct: 61.2};
  const ok = footballTeamStats(match, [a, b]); assert.deepEqual(ok.map(x => [x.side, x.state]), [['home', 'ok'], ['away', 'ok']]); assert.equal(ok[1].corners, null, 'missing is not zero');
  assert.equal(footballTeamStats(match, [{...a, shots_on_target: 11}, b])[0].state, 'quarantined');
  assert.ok(footballTeamStats(match, [a, {...b, possession_pct: 70}]).every(x => x.state === 'quarantined'), 'possession must sum to about 100');
  assert.equal(footballTeamStats(match, [{...a, team_id: 99}, b])[0].reason, 'team not in this match');
  assert.equal(footballTeamStats(match, [a])[0].state, 'incomplete');
  assert.equal(footballTeamStats(undefined, [a])[0].state, 'quarantined');
});

test('NBA team box: complete only when player points equal the team score; missing pages are incomplete', () => {
  const game = nbaGame(ng({id: 9})), p = (id, team, pts) => ({id, team: {id: team}, game: {id: 9}, pts, fga: 10, fgm: 5, fg3a: 3, fta: 2, oreb: 1, dreb: 3, turnover: 1});
  const rows = nbaTeamBox(game, [p(1, 21, 100), p(2, 21, 25), p(3, 11, 100)]);
  assert.deepEqual(rows.map(r => [r.team_id, r.side, r.state]), [[21, 'home', 'ok'], [11, 'away', 'incomplete']]);
  assert.equal(nbaTeamBox(game, [p(1, 21, 130)])[0].state, 'quarantined', 'more points than the team scored');
});

test('normalizeBdl reads stored evidence only, keeps the latest fetch, and is idempotent', async () => {
  const db = database(); let t = Date.parse('2026-12-08T12:00:00Z'); db.store.now = () => t;
  try {
    await db.store.init(); const s = db.store;
    const put = async (path, data, params = 'x') => { const id = await saveRaw(s, {path, params, status: 200, body: JSON.stringify({data})}); await s.run('INSERT INTO bdl_requests(id,ordinal,worker,path,params,reserved_at,status,raw_id) VALUES(?,?,?,?,?,?,?,?)', `r${t}${path}${params}`, 1, 'w', path, params, t, 200, id); t += 1000; };
    await put('/epl/v2/matches', [fm({id: 1, home_score: 9})], 'old');
    await put('/epl/v2/matches', [fm({id: 1}), fm({id: 2, status_state: 'scheduled', status: 'STATUS_SCHEDULED'})], 'new');
    await put('/epl/v2/team_match_stats', [{match_id: 1, team_id: 5, shots: 10, shots_on_target: 3, possession_pct: 40}, {match_id: 1, team_id: 14, shots: 19, shots_on_target: 10, possession_pct: 60}]);
    await put('/v1/games', [ng({id: 9})]);
    await put('/v1/stats', [{id: 1, team: {id: 21}, game: {id: 9}, pts: 125, fga: 1, fgm: 1, fg3a: 0, fta: 0, oreb: 0, dreb: 0, turnover: 0}, {id: 2, team: {id: 11}, game: {id: 9}, pts: 124, fga: 1, fgm: 1, fg3a: 0, fta: 0, oreb: 0, dreb: 0, turnover: 0}]);
    const first = await normalizeBdl(s);
    assert.deepEqual(first.byLeague.epl, {'matches:ok': 1, 'matches:not-final': 1, 'teamStats:ok': 2, requests: 3, validatedRecords: 3, validatedPerRequest: 1});
    assert.equal(first.byLeague.nba['teamStats:ok'], 2); assert.equal(first.byLeague.nba['matches:ok'], 1);
    assert.equal((await s.one("SELECT home_score FROM bdl_matches WHERE league='epl' AND ext_id=1")).home_score, 0, 'latest fetch wins');
    const n = async () => (await s.one('SELECT COUNT(*) n FROM bdl_team_stats')).n;
    const before = await n(); t += 1000; await normalizeBdl(s); assert.equal(await n(), before, 're-run adds nothing');
    assert.equal((await s.one('SELECT COUNT(*) n FROM bdl_requests')).n, 5, 'no provider requests were made');
    const {improvementPipeline, pipelineLines} = await import('../../lib/football/improvement-pipeline.mjs');
    const text = pipelineLines(await improvementPipeline(s, {start: 0, end: t + 1})).join(' | ');
    assert.match(text, /epl 3 valid\/0 held back \(1 per request\)/); assert.match(text, /nba 3 valid/);
  } finally { db.sqlite.close(); }
});

test('half-score inconsistency: a final reproduced by goal events stands (field not used); otherwise quarantined', async () => {
  const H = 1, A = 2, g = (team, time, period, extra = {}) => ({event_type: 'goal', team_id: team, event_time: time, period, ...extra}), other = {event_type: 'substitution', team_id: H, event_time: 60, period: 2};
  const m = (over = {}) => ({id: 9, season: 2025, date: '2025-09-01T12:00:00Z', status: 'STATUS_FULL_TIME', status_state: 'final', home_team_id: H, away_team_id: A, home_score: 4, away_score: 0, first_half_home_score: 2, first_half_away_score: 0, second_half_home_score: 1, second_half_away_score: 0, ...over});
  // Production case bundesliga 2238: second-half field omits a stoppage-time goal (event minute 90).
  const ev = [g(H, 14, 1), g(H, 23, 1), g(H, 81, 2), g(H, 90, 2), other];
  const ok = footballMatch('bundesliga', m(), ev);
  assert.equal(ok.state, 'ok'); assert.deepEqual([ok.reg_home, ok.reg_away, ok.ht_home, ok.ht_away], [4, 0, 2, 0]); assert.match(ok.reason, /final verified by goal events; second-half field not used$/);
  assert.equal(footballMatch('bundesliga', m()).state, 'quarantined', 'no events: still quarantined');
  assert.match(footballMatch('bundesliga', m()).reason, /no goal events to check the final/);
  // Events agree with the halves, not the final (epl 3818207): the conflict is kept.
  const bad = footballMatch('epl', m({home_score: 2, away_score: 2, first_half_home_score: 0, first_half_away_score: 0, second_half_home_score: 1, second_half_away_score: 2}), [g(A, 46, 2), g(H, 83, 2), g(A, 88, 2), other]);
  assert.equal(bad.state, 'quarantined'); assert.match(bad.reason, /goal events do not confirm the final/);
  // Own goals are credited to team_id (the benefiting team); half-time not confirmed by events is dropped, not guessed.
  const og = footballMatch('epl', m({home_score: 1, away_score: 1, first_half_home_score: 1, first_half_away_score: 0, second_half_home_score: 0, second_half_away_score: 0}), [g(A, 30, 1, {is_own_goal: true}), g(H, 90, 2), other]);
  assert.equal(og.state, 'ok'); assert.equal(og.ht_home, null); assert.match(og.reason, /half-time not verified/);
  // AET without extra-time fields (ucl 487925): extra time from period 3-4 goal events; regulation from the halves.
  const aet = footballMatch('ucl', m({status: 'STATUS_FINAL_AET', status_detail: 'AET', home_score: 3, away_score: 2, first_half_home_score: 1, first_half_away_score: 0, second_half_home_score: 2, second_half_away_score: 0}),
    [g(H, 37, 1), g(H, 70, 2), g(H, 82, 2), g(A, 105, 3), g(A, 119, 4), other]);
  assert.equal(aet.state, 'ok'); assert.deepEqual([aet.reg_home, aet.reg_away, aet.ot_periods], [3, 0, 1]); assert.match(aet.reason, /extra-time score from goal events/);
  // Shoot-out goals never count; a goal for an unknown team voids the check.
  assert.deepEqual(goalEvents([g(H, 10, 1), g(A, 120, 'penalties'), g(A, 121, 5), other], H, A).reg, [1, 0]);
  assert.equal(goalEvents([g(99, 10, 1), other, other], H, A), null);
});
