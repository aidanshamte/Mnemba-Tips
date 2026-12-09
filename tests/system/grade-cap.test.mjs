// Grading writes per pass are capped (2026-12-09) so a rule change touching thousands of past grades cannot burst inside
// the hourly run; new results go first and the backlog drains on later passes. Card settlements are 'unverified'.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';

const H = 3600000, T0 = Date.parse('2026-12-09T03:00:00Z');
test('grading caps writes per pass, grades new results first, and drains the backlog later', async () => {
  const db = database(); db.store.now = () => T0; await db.store.init(); const s = db.store;
  try {
    await s.run("INSERT INTO competitions(id,provider,external_id,name,payload,updated_at) VALUES('cp','fivedollar','1','League','{}',0)");
    await s.run("INSERT INTO seasons(id,competition_id,year,current,coverage,payload,updated_at) VALUES('se','cp',2026,1,'{}','{}',0)");
    for (const x of ['a', 'b']) await s.run("INSERT INTO football_teams(id,provider,external_id,name,payload,updated_at) VALUES(?,'fivedollar',?,?,'{}',0)", x, x, x);
    const cards = {totals: [{line: 3.5, over: 0.5}], home: [], away: []};
    for (let i = 0; i < 6; i++) {
      const at = T0 - (10 - i) * H;
      await s.run('INSERT INTO fixtures(id,provider,external_id,competition_id,season_id,home_team_id,away_team_id,starts_at,status,home_score,away_score,label,payload,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)',
        `f${i}`, 'fivedollar', `f${i}`, 'cp', 'se', 'a', 'b', at, 'FT', 1, 0, 'x', JSON.stringify({id: `f${i}`, status: 'FT', startsAt: at, homeScore: 1, awayScore: 0, cards: {home: {yellow: 2, red: 0}, away: {yellow: 2, red: 1}}}));
      await s.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', `p${i}`, `f${i}`, 'm', at - H, at, at - H - 1, 1, JSON.stringify({probabilities: [0.5, 0.3, 0.2], special: {cards}}), '[]');
      // Four were graded earlier under the old rule (cards 'settled'); two are new results.
      if (i < 4) await s.run('INSERT INTO analysis_grade_audit(id,forecast_id,fixture_id,recorded_at,state,revision,payload) VALUES(?,?,?,?,?,?,?)', `old${i}`, `p${i}`, `f${i}`, T0 - H, 'graded', 'r0', JSON.stringify({special: {cards: {state: 'settled'}}}));
    }
    const lab = new ModelLab({store: s});
    await lab.grade({maxWrites: 3});
    assert.equal(lab.gradeBacklog, 3, 'three left for the next pass');
    const latest = async id => (await s.one('SELECT state, payload FROM analysis_grade_audit WHERE forecast_id=? ORDER BY recorded_at DESC, rowid DESC LIMIT 1', id));
    for (const id of ['p4', 'p5']) assert.equal((await latest(id))?.state, 'graded', 'new results are graded first');
    await lab.grade({maxWrites: 3}); assert.equal(lab.gradeBacklog, 0);
    for (let i = 0; i < 6; i++) assert.equal(JSON.parse((await latest(`p${i}`)).payload).special.cards.state, 'unverified');
    assert.equal((await s.one("SELECT COUNT(*) n FROM analysis_grade_audit WHERE id LIKE 'old%'")).n, 4, 'original grades preserved; the change is appended');
    await lab.grade({maxWrites: 3}); assert.equal(lab.gradeBacklog, 0); assert.equal((await s.one('SELECT COUNT(*) n FROM analysis_grade_audit')).n, 10, 'idempotent');
  } finally { db.sqlite.close(); }
});
