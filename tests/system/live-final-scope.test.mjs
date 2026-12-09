import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';

const KICKOFF = Date.parse('2026-12-08T18:00:00Z');

async function setup() {
  const w = database();
  w.store.now = () => KICKOFF + 3 * 3600000;
  await w.store.init();
  const service = new IntelligenceService(w.store, {}, {fetcher: async () => { throw Error('No network in this test'); }});
  await service.initialize();
  const fixtures = [101, 102, 103].map((id, i) => normalizeFixture('api-football', apiFixture(id,
    id === 102 ? '2H' : 'FT', new Date(KICKOFF).toISOString(), 10 + i * 2, 11 + i * 2)));
  await service.saveFixtures(fixtures, {liveOnly: true});
  const canonical = (await w.store.one('SELECT canonical_id FROM fixture_identities WHERE fixture_id=?', fixtures[0].id)).canonical_id;
  await w.store.run('UPDATE fixture_identities SET canonical_id=? WHERE fixture_id=?', canonical, fixtures[1].id);
  for (const f of fixtures) await w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)',
    `forecast:${f.id}`, f.id, 'test-model', KICKOFF - 3600000, KICKOFF, KICKOFF - 3600000, 1, JSON.stringify({probabilities: [0.6, 0.25, 0.15]}), '[]');
  return {...w, service, fixtures, lab: new ModelLab(service)};
}

test('live final grading reads only requested and linked matches; corrections remain audited', async () => {
  const w = await setup();
  try {
    const [finished, linked, unrelated] = w.fixtures, {store, lab} = w;
    // Give the unrelated match an existing audit as well: neither its forecast nor its audit should be loaded.
    await lab.grade({fixtureIds: [unrelated.id]});
    const all = store.all.bind(store), read = [];
    store.all = async (sql, ...args) => {
      const rows = await all(sql, ...args);
      if (/FROM analysis_forecasts p|FROM analysis_grade_audit a/.test(sql)) read.push({sql, rows});
      return rows;
    };
    const before = await store.one('SELECT COUNT(*) n FROM analysis_grade_audit');
    assert.equal(await lab.grade({fixtureIds: [finished.id, finished.id]}), 2);
    assert.ok(read.length >= 3, 'forecast, latest audit and linked final lookups are exercised');
    assert.ok(read.every(q => q.rows.every(r => r.fixture_id !== unrelated.id && r.forecast_id !== `forecast:${unrelated.id}`)),
      'unrelated forecast and audit payloads never enter the live process');
    assert.equal((await store.one('SELECT COUNT(*) n FROM analysis_grade_audit')).n, before.n + 2);
    assert.equal((await store.one('SELECT outcome FROM analysis_grades WHERE fixture_id=?', linked.id)).outcome, 0,
      'a stale linked provider record uses the verified final for the same match');
    assert.equal(await lab.grade({fixtureIds: [finished.id]}), 0, 'repeating a final is idempotent');

    const forecastBefore = await store.all('SELECT id,payload FROM analysis_forecasts ORDER BY id');
    const corrected = {...finished, homeScore: 0, awayScore: 1};
    await w.service.saveFixtures([corrected], {liveOnly: true});
    assert.equal(await lab.grade({fixtureIds: [finished.id]}), 2);
    for (const f of [finished, linked]) {
      assert.equal((await store.one('SELECT outcome FROM analysis_grades WHERE fixture_id=?', f.id)).outcome, 2);
      assert.equal((await store.one('SELECT COUNT(*) n FROM analysis_grade_audit WHERE fixture_id=?', f.id)).n, 2,
        'a corrected result appends a grade; the previous grade survives');
    }
    assert.deepEqual(await store.all('SELECT id,payload FROM analysis_forecasts ORDER BY id'), forecastBefore);
    assert.equal((await store.one('SELECT COUNT(*) n FROM analysis_grade_audit WHERE fixture_id=?', unrelated.id)).n, 1);
    assert.equal(await lab.grade(), 0, 'the full scheduled audit agrees with the targeted path');
  } finally { w.sqlite.close(); }
});

test('empty live final scope is a no-op, never an archive-wide grading pass', async () => {
  const w = await setup();
  try {
    w.store.all = async () => { assert.fail('an empty final batch must not load any rows'); };
    assert.equal(await w.lab.grade({fixtureIds: []}), 0);
  } finally { w.sqlite.close(); }
});
