// "What we got wrong: possible reasons to test": questions per wrong estimate, league goal trends and team patterns (miss-review.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {missQuestions, leagueGoalTrends, teamPatterns, missReview, MISS_REVIEW} from '../../lib/football/miss-review.mjs';
import {renderDigest} from '../../lib/football/digest-email.mjs';

test('a wrong estimate raises plain questions from the stored evidence', () => {
  const row = {home: 'Malaga', away: 'Barcelona', final: '0-6', selection: 'Under 3.5 goals', probability: 0.97, strength: 'most-likely'};
  const q = missQuestions(row, {xg: [0.8, 1.9], missing: ['lineups']}, {away: {games: 6, scored: 3.2, conceded: 0.5}});
  assert.match(q[0], /97% chance.*about 1 in 33/);
  assert.ok(q.some(x => /6 goals were scored; we expected about 2\.7\. Barcelona scored far more/.test(x)));
  assert.ok(q.some(x => /Barcelona averaged 3\.2 goals in their last 6 games, but we expected 1\.9/.test(x)));
  assert.ok(q.some(x => /Data missing.*lineups/.test(x)));
  assert.deepEqual(missQuestions({selection: 'Over 1.5 goals', probability: 0.4}, null), ['No clear cause in the stored evidence; counted towards the patterns below.']);
});

const m = (league, home, away, hs, as, xg) => ({league, home, away, hs, as, xg});
test('league trends rank leagues by goals and flag only clear gaps from the model', () => {
  const high = Array.from({length: 20}, (_, i) => m('Goal League', `H${i}`, `A${i}`, 3 + (i % 2), 2, [1.4, 1.1])); // ~5.5 v 2.5 expected
  const even = Array.from({length: 20}, (_, i) => m('Even League', `H${i}`, `A${i}`, i % 3, (i + 1) % 2, [0.9, 0.6]));
  const small = Array.from({length: 5}, (_, i) => m('Tiny League', `H${i}`, `A${i}`, 9, 9, [1, 1]));
  const t = leagueGoalTrends([...high, ...even, ...small]);
  assert.deepEqual(t.map(l => l.league), ['Goal League', 'Even League'], 'fewer than 15 matches is left out');
  assert.equal(t[0].model, 'more goals than the model expects'); assert.equal(t[0].over25, 1);
  assert.equal(t[1].model, 'in line with the model');
});

test('team patterns survive a correction for every team tested; one big game is not a pattern', () => {
  const steady = Array.from({length: 8}, (_, i) => m('L', 'Barcelona', `Opp${i}`, 3 + (i % 2), 0, [1.5, 0.8]));
  const once = [m('L', 'Getafe', 'X', 6, 0, [1, 1]), ...Array.from({length: 7}, (_, i) => m('L', 'Getafe', `Y${i}`, 1, 1, [1, 1]))];
  const {flagged: p, tested} = teamPatterns([...steady, ...once]);
  assert.equal(tested, 4, 'only Barcelona and Getafe have 6+ games: 2 teams x {scoring, conceding}');
  assert.ok(p.some(x => x.team === 'Barcelona' && x.kind === 'scoring' && /Barcelona scored 2 goals a game more than we expected over 8 games\. Is our Barcelona attack rating too low\?/.test(x.question)));
  assert.ok(!p.some(x => x.team === 'Getafe'), 'a single 6-0 inside otherwise ordinary games is not flagged');
});

test('a moderate gap flagged when tested alone is not flagged among 100 teams (multiple-testing correction)', () => {
  // Team T beats its expected goals by 2/3 a game over 6 games: two-sided t-test p ~ 0.025.
  const t = [2, 1, 2, 1, 2, 2].map((g, i) => m('L', 'T', `O${i}`, g, 1, [1, 1]));
  assert.ok(teamPatterns(t).flagged.some(x => x.team === 'T' && x.kind === 'scoring'), 'alone: 2 tests, survives');
  // 99 more teams exactly on expectation (6 games each, paired up).
  const others = Array.from({length: 99}, (_, k) => Array.from({length: 6}, (_, i) => m('L', `N${k}`, `P${k}-${i}`, 1, 1, [1, 1]))).flat();
  const r = teamPatterns([...t, ...others]);
  assert.equal(r.tested, 200); assert.equal(r.flagged.length, 0, 'p ~ 0.025 does not survive 200 tests at a 10% false-discovery rate');
});

test('missReview reads graded forecasts of the public goals model and recent form from the store', async () => {
  const db = database(); let now = Date.parse('2026-12-13T12:00:00Z'); db.store.now = () => now; await db.store.init();
  const service = new IntelligenceService(db.store, {}); await service.initialize();
  try {
    const ko = d => `2026-12-${String(d).padStart(2, '0')}T15:00:00Z`;
    const fx = [1, 3, 5, 7, 9, 12].map((d, i) => normalizeFixture('api-football', apiFixture(9100 + i, 'FT', ko(d), 10, 20 + i)));
    await service.saveFixtures(fx);
    const target = fx[5];
    for (const [i, f] of fx.entries()) {
      const id = `fc-${i}`, final = i === 5 ? [0, 6] : [1, 1];
      await db.store.run('UPDATE fixtures SET home_score=?, away_score=? WHERE id=?', final[0], final[1], f.id);
      await db.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', id, f.id, MISS_REVIEW.model, f.startsAt - 3600000, f.startsAt, f.startsAt - 7200000, 1, JSON.stringify({expectedGoals: [1.6, 0.8], missing: i === 5 ? ['lineups'] : []}), '[]');
      await db.store.run('INSERT INTO analysis_grades(id,fixture_id,result_known_at,outcome,payload) VALUES(?,?,?,?,?)', id, f.id, f.startsAt + 7200000, final[0] > final[1] ? 0 : final[0] === final[1] ? 1 : 2, JSON.stringify({status: 'FT', homeScore: final[0], awayScore: final[1]}));
    }
    const row = {matchId: target.id, canonicalId: target.id, league: 'L', home: target.home.name, away: target.away.name, final: '0-6', selection: 'Under 3.5 goals', probability: 0.97, outcome: 'incorrect', kickoff: target.startsAt};
    const r = await missReview(db.store, [row, {...row, matchId: 'x', outcome: 'correct'}], {start: target.startsAt - 3600000, end: target.startsAt + 86400000});
    assert.equal(r.misses.length, 1, 'only wrong estimates are reviewed');
    assert.ok(r.misses[0].questions.some(q => /6 goals were scored; we expected about 2\.4/.test(q)));
    assert.ok(r.misses[0].questions.some(q => /Data missing when the forecast was made: lineups/.test(q)));
    assert.equal(r.matches, 6);
  } finally { db.sqlite.close(); }
});

test('the email shows the review sections, and is unchanged when the review is missing or failed', () => {
  const base = {date: '2026-12-14', timezone: 'America/New_York', overview: {correct: 1, incorrect: 1, pending: 0, decisive: 2, hitRate: 0.5, push: 0, void: 0, excluded: 0, unresolved: 0, matchesWithForecast: 2, distinctMatches: 2, matchesWithPrimaryPick: 0}, rows: []};
  const review = {windowDays: 30, misses: [{league: 'LaLiga', home: 'Malaga', away: 'Barcelona', final: '0-6', selection: 'Under 3.5 goals', probability: 0.97, questions: ['6 goals were scored; we expected about 2.7.']}],
    leagues: {highest: [{league: 'Bundesliga', matches: 18, goalsPerMatch: 3.7, expectedPerMatch: 3, over25: 0.78, btts: 0.78, model: 'in line with the model'}], lowest: [{league: 'Serie B', matches: 20, goalsPerMatch: 2.1, expectedPerMatch: 2.6, over25: 0.35, btts: 0.4, model: 'fewer goals than the model expects'}], offModel: []},
    teams: [{team: 'Barcelona', league: 'LaLiga', question: 'Is our Barcelona attack rating too low?'}], teamsFlagged: 1, note: 'Patterns use every graded match.'};
  const mail = renderDigest({...base, review});
  for (const re of [/What we got wrong: possible reasons to test · 1/, /hypotheses from the stored evidence, not proven causes/, /Goals by league · last 30 days/, /Questions we are testing · 1/, /Is our Barcelona attack rating too low\?/, /Serie B/]) assert.match(mail.html, re);
  assert.match(mail.text, /WHAT WE GOT WRONG: POSSIBLE REASONS TO TEST \(1; hypotheses, not proven causes\)[\s\S]*6 goals were scored/); assert.match(mail.text, /▼ Serie B: 2\.1 goals a match \(model expected 2\.6\)/);
  for (const d of [base, {...base, review: {error: 'boom'}}]) { const x = renderDigest(d); assert.doesNotMatch(x.html, /What we got wrong/); assert.doesNotMatch(x.text, /WHAT WE GOT WRONG/); }
});
