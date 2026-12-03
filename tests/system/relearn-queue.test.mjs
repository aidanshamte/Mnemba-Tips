// Learning loop (football): an upcoming fixture whose latest forecast predates a newly learned verified result of either
// team is queued for re-forecasting in the next hourly run, instead of waiting for the daily forward batch.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';

test('relearn queue: re-forecast after a team result; not before, not twice, never for date-only or unforecast fixtures', async () => {
  const db = database(); let t = Date.parse('2026-12-03T06:00:00Z'); db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, {}); await service.initialize();
  try {
    const f = normalizeFixture('api-football', apiFixture(501, 'NS', '2026-12-04T19:00:00Z', 10, 20)), other = normalizeFixture('api-football', apiFixture(502, 'NS', '2026-12-04T19:00:00Z', 30, 40));
    await service.saveFixtures([f, other]);
    const forecast = (id, asOf) => db.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', `fc-${id}-${asOf}`, id, 'poisson-temporal-1', asOf, f.startsAt, asOf, 1, '{}', '{}');
    const learned = (team, at) => db.store.run('INSERT INTO profile_updates(id,sport,match_key,family,rule_version,seq,kickoff_at,observed_at,applied_at,result_hash,state,payload) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', `u-${team}-${at}`, 'football', `m-${at}`, 'score', 'team-profile-football-1', 1, at - 7200000, at, at, 'h', 'applied', JSON.stringify({home: team, away: 'someone-else'}));
    await forecast(f.id, t - 3 * 3600000); await forecast(other.id, t - 3 * 3600000);
    const lab = new ModelLab(service), q = async () => (await lab.relearnQueue(t)).map(r => r.id);
    assert.deepEqual(await q(), [], 'no new result: nothing queued');
    await learned(f.away.id, t - 3600000);
    assert.deepEqual(await q(), [f.id], 'the away team played after the forecast was recorded');
    await forecast(f.id, t - 600000);
    assert.deepEqual(await q(), [], 'already re-forecast after the result');
    await learned(f.home.id, t - 4 * 3600000);
    assert.deepEqual(await q(), [], 'a result learned before the latest forecast changes nothing');
  } finally { db.sqlite.close(); }
});
