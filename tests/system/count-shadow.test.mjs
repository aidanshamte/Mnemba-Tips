// Prospective count-cand-1 shadow records: captured once before kickoff from results already final, never displayed,
// never touching production forecasts; graded afterwards on identical fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {captureCountShadow, countShadowStage, gradeCountShadow} from '../../lib/football/count-shadow.mjs';
import {CRON_JOBS, BEST_EFFORT} from '../../lib/football/scheduled.mjs';

const H = 3600000, T0 = Date.parse('2026-12-06T12:00:00Z');
async function world() {
  const db = database(); let t = T0; db.store.now = () => t; await db.store.init();
  const s = db.store, run = (sql, ...a) => s.run(sql, ...a);
  await run("INSERT INTO competitions(id,provider,external_id,name,payload,updated_at) VALUES('cp','fivedollar','1','League','{}',0)");
  await run("INSERT INTO seasons(id,competition_id,year,current,coverage,payload,updated_at) VALUES('se','cp',2026,1,'{}','{}',0)");
  for (const x of ['a', 'b', 'c', 'd']) await run("INSERT INTO football_teams(id,provider,external_id,name,payload,updated_at) VALUES(?,'fivedollar',?,?,'{}',0)", x, x, x);
  let n = 0;
  const fixture = (home, away, at, status, score, corners) => run('INSERT INTO fixtures(id,provider,external_id,competition_id,season_id,home_team_id,away_team_id,starts_at,status,home_score,away_score,label,payload,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)',
    `fd${++n}`, 'fivedollar', `fd${n}`, 'cp', 'se', home, away, at, status, score?.[0] ?? null, score?.[1] ?? null, 'x', JSON.stringify({home: {id: home}, away: {id: away}, ...(corners ? {corners: {home: corners[0], away: corners[1]}} : {})}));
  const pairs = [['a', 'c'], ['d', 'b'], ['c', 'b'], ['a', 'd'], ['b', 'a'], ['c', 'd']];
  for (let i = 0; i < 48; i++) { const [h, a] = pairs[i % 6]; await fixture(h, a, T0 - (60 - i) * 24 * H, 'FT', [i % 3, (i + 1) % 2], [4 + (i % 5), 3 + (i % 4)]); }
  return {...db, s, fixture, at: x => { t = x; }, tick: ms => { t += ms; }};
}

test('due fixtures are captured once, before kickoff, from finals known at capture time; production forecasts untouched', async () => {
  const w = await world();
  await w.fixture('a', 'b', T0 + 2 * H, 'NS');          // due
  await w.fixture('c', 'd', T0 + 10 * 60000, 'NS');     // kicks off within 15 minutes: not captured
  await w.fixture('a', 'c', T0 + 9 * H, 'NS');          // beyond the 6 h horizon: not yet
  const forecastsBefore = (await w.s.one('SELECT COUNT(*) n FROM analysis_forecasts')).n;
  const r = await captureCountShadow(w.s);
  assert.deepEqual([r.due, r.captured], [1, 1]);
  const row = await w.s.one('SELECT * FROM count_shadow_predictions');
  assert.ok(row.captured_at < row.kickoff_at && row.history_through <= row.captured_at);
  const p = JSON.parse(row.payload);
  for (const fam of ['corners', 'goals']) for (const m of ['base', 'special', 'cand']) assert.ok(p[fam][m]['total>2.5'] > 0 || p[fam][m]['total>7.5'] > 0, `${fam} ${m}`);
  assert.ok('total>0.5' in p.goals.cand, 'Over 0.5 recorded');
  // Insert-once: a later capture neither duplicates nor rewrites it.
  w.tick(H); assert.equal((await captureCountShadow(w.s)).captured, 0);
  assert.equal((await w.s.one('SELECT captured_at FROM count_shadow_predictions')).captured_at, T0);
  assert.equal((await w.s.one('SELECT COUNT(*) n FROM analysis_forecasts')).n, forecastsBefore);
  // Grading after the final: identical fixtures for all three models.
  await w.s.run("UPDATE fixtures SET status='FT', home_score=2, away_score=1, payload=? WHERE id='fd49'", JSON.stringify({home: {id: 'a'}, away: {id: 'b'}, corners: {home: 6, away: 5}}));
  const g = await gradeCountShadow(w.s);
  assert.equal(g.settled, 1);
  for (const fam of ['corners', 'goals']) assert.deepEqual(['base', 'special', 'cand'].map(m => g.families[fam][m].n), [1, 1, 1]);
});

test('the stage is research-only, best effort, time-boxed and outside the hourly forecasting run', async () => {
  assert.ok(!CRON_JOBS['0 * * * *'].includes('count-shadow'));
  const three = CRON_JOBS['20 */3 * * *'];
  assert.ok(three.includes('count-shadow') && three.indexOf('count-shadow') < three.indexOf('fivedollar'));
  assert.ok(three.indexOf('count-shadow') <= 3, 'runs among the first stages, so slower stages cannot crowd it out');
  assert.ok(BEST_EFFORT.has('count-shadow'));
  const w = await world();
  assert.equal((await countShadowStage({store: w.s, runDeadline: T0 + 30000})).state, 'deferred');
});
