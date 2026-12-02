// Forecast coverage is independent of recommendation qualification: queue fairness, a versioned eligibility funnel
// with reasons, and a same-capture paired comparison that reports one-model-only matches.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';
import {coverageFunnel, COVERAGE_ELIGIBILITY} from '../../lib/football/coverage.mjs';
import {buildDigest} from '../../lib/football/daily-digest.mjs';

async function world(start) { const db = database(); let t = Date.parse(start); db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, {}); await service.initialize(); return {...db, service, advance: ms => { t += ms; }, now: () => t}; }

test('queue: fixtures that cannot be forecast yet no longer starve a newly imported match', async () => {
  const w = await world('2026-09-10T12:00:00Z');
  try {
    await w.service.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(9100 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    // Ten upcoming matches between teams without history (each attempt abstains), at 01-06 h and 08-11 h.
    const hours = [1, 2, 3, 4, 5, 6, 8, 9, 10, 11];
    await w.service.saveFixtures(hours.map((h, i) => normalizeFixture('api-football', apiFixture(9200 + i, 'NS', `2026-09-11T${String(h).padStart(2, '0')}:00:00Z`, 300 + i, 400 + i))));
    const lab = new ModelLab(w.service); await lab.update({pageSize: 4}); w.advance(3 * 3600000); await lab.update({pageSize: 4});
    // Imported after the batch cursor has passed its kickoff (07:00): only the urgent queue can reach it.
    const late = normalizeFixture('api-football', apiFixture(9300, 'NS', '2026-09-11T07:00:00Z')); await w.service.saveFixtures([late]);
    w.advance(3 * 3600000); await lab.update({pageSize: 4});
    assert.ok(await w.store.one("SELECT id FROM analysis_forecasts WHERE fixture_id=? AND model_version='poisson-temporal-1'", late.id), 'the newly imported, forecastable match is captured on the next run');
    const cov = await coverageFunnel(w.store, Date.parse('2026-09-11T00:00:00Z'), Date.parse('2026-09-12T00:00:00Z'));
    assert.equal(cov.eligibilityVersion, COVERAGE_ELIGIBILITY); assert.equal(cov.discovered, 11); assert.equal(cov.eligible, 11);
    assert.equal(cov.forecastBeforeKickoff, 1); assert.equal(cov.pending, 10, 'future unforecast matches are pending, not missed');
    w.advance(2 * 86400000);
    const after = await coverageFunnel(w.store, Date.parse('2026-09-11T00:00:00Z'), Date.parse('2026-09-12T00:00:00Z'));
    assert.equal(after.pending, 0); assert.equal(Object.values(after.missed).reduce((a, b) => a + b, 0), 10);
    assert.ok(Object.keys(after.missed).every(k => /abstained: .*results/i.test(k)), JSON.stringify(after.missed));
  } finally { w.sqlite.close(); }
});

test('paired comparison uses the same capture and reports matches graded for only one model', async () => {
  const w = await world('2026-12-01T13:00:00Z');
  try {
    const a = normalizeFixture('api-football', apiFixture(9401, 'FT', '2026-11-29T12:00:00Z')), b = normalizeFixture('api-football', apiFixture(9402, 'FT', '2026-11-29T15:00:00Z', 11, 21));
    await w.service.saveFixtures([a, b]);
    const put = async (f, mv, asOf) => { const id = `${f.id}-${mv}-${asOf}`; await w.store.run('INSERT INTO analysis_forecasts(id,fixture_id,model_version,as_of,kickoff_at,max_known_at,training_allowed,payload,evidence_ids) VALUES(?,?,?,?,?,?,?,?,?)', id, f.id, mv, asOf, f.startsAt, asOf, 1, JSON.stringify({probabilities: [0.5, 0.3, 0.2]}), '{}'); await w.store.run('INSERT INTO analysis_grades(id,fixture_id,result_known_at,outcome,payload) VALUES(?,?,?,?,?)', id, f.id, f.startsAt + 7200000, 0, '{}'); };
    await put(a, 'poisson-temporal-1', a.startsAt - 7200000); await put(a, 'stat-features-1', a.startsAt - 7200000);
    await put(a, 'poisson-temporal-1', a.startsAt - 3600000); // later production-only capture: not mixed with the earlier candidate
    await put(b, 'poisson-temporal-1', b.startsAt - 3600000);
    const d = await buildDigest(w.service, '2026-11-30');
    assert.equal(d.improvement.statCandidate.pairedMatches, 1); assert.equal(d.improvement.statCandidate.onlyProduction, 1); assert.equal(d.improvement.statCandidate.onlyCandidate, 0);
    assert.ok(d.operations.coverage && d.operations.coverage.eligibilityVersion === COVERAGE_ELIGIBILITY);
  } finally { w.sqlite.close(); }
});

test('starvation: date-only exploratory work is capped and not repeated; the batch window stays bounded; discovery precedes optional stages', async () => {
  const {CRON_JOBS} = await import('../../lib/football/scheduled.mjs');
  const hourly = CRON_JOBS['0 * * * *'], at = j => hourly.indexOf(j);
  assert.ok(at('models') < at('fivedollar') && ['ai-shadow', 'media', 'basketball', 'snapshots'].every(j => at('fivedollar') < at(j)), 'upcoming-fixture discovery runs before optional stages');
  const w = await world('2026-09-10T12:00:00Z');
  try {
    await w.service.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(9500 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const dated = Array.from({length: 30}, (_, i) => ({...normalizeFixture('api-football', apiFixture(9600 + i, 'NS', `2026-09-11T${String(10 + (i % 12)).padStart(2, '0')}:00:00Z`, 500 + i, 600 + i)), kickoffPrecision: 'date'}));
    const far = normalizeFixture('api-football', apiFixture(9700, 'NS', '2028-05-01T12:00:00Z', 700, 701));
    await w.service.saveFixtures([...dated, far]);
    const lab = new ModelLab(w.service), first = await lab.update({pageSize: 50});
    assert.ok(first.exploratory <= 10 && first.deferred >= 20, `at most 10 exploratory estimates per run (got ${first.exploratory}, deferred ${first.deferred})`);
    const batch = await w.store.one('SELECT window_end FROM analysis_batches ORDER BY updated_at DESC LIMIT 1');
    assert.ok(Number(batch.window_end) <= w.now() + 8 * 86400000 + 1, 'a far-future fixture no longer stretches the batch window');
    w.advance(3600000);
    const ids = (await w.store.all("SELECT fixture_id FROM analysis_processing WHERE state='exploratory'")).map(r => r.fixture_id);
    await lab.update({pageSize: 50});
    const again = await w.store.all(`SELECT fixture_id FROM analysis_processing WHERE state='exploratory' AND attempted_at>? AND fixture_id IN (${ids.map(() => '?').join(',') || "''"})`, w.now() - 1000, ...ids);
    assert.equal(again.length, 0, 'an unchanged date-only fixture is not re-estimated within 24 h');
  } finally { w.sqlite.close(); }
});
