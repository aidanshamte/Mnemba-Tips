// Late discovery (2026-12-02: 88 of 152 matches were first listed 0-10 minutes before kickoff, after the last hourly
// forecasting run, so none had a pre-match forecast). The live worker forecasts them with the production model; it
// never forecasts within a minute of kickoff or twice for one kickoff.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {ModelLab, lateForecastTick, RATINGS_CACHE} from '../../lib/football/model-lab.mjs';
import {originalAnalysis} from '../../lib/football/temporal.mjs';

test('late discovery: worker forecast equals the production model on the same evidence; once per kickoff; never at kickoff', async () => {
  const {store, sqlite} = database(); let now = Date.parse('2026-09-20T12:00:00Z'); store.now = () => now;
  try {
    await store.init(); const service = new IntelligenceService(store); await service.initialize();
    await service.saveFixtures(Array.from({length: 40}, (_, i) => normalizeFixture('api-football', apiFixture(1200 + i, 'FT', `2026-09-${String(1 + (i % 18)).padStart(2, '0')}T12:00:00Z`))));
    assert.equal((await lateForecastTick(service)).state, 'idle', 'nothing upcoming');
    const a = normalizeFixture('api-football', apiFixture(1300, 'NS', '2026-09-20T12:20:00Z')), b = normalizeFixture('api-football', apiFixture(1301, 'NS', '2026-09-20T12:30:00Z'));
    await service.saveFixtures([a, b]);
    now += 60000; assert.equal((await lateForecastTick(service)).state, 'not-due', 'at most one step every two minutes');
    now += 60000; assert.equal((await lateForecastTick(service)).state, 'no-snapshot', 'without the hourly Elo snapshot nothing is forecast');
    const lab = new ModelLab(service); await lab.saveRatingSnapshot(now); delete service._ratingSnap;
    now += 120000; const r = await lateForecastTick(service);
    assert.equal(r.captured, 2, JSON.stringify(r));
    const row = await store.one("SELECT as_of,kickoff_at,payload FROM analysis_forecasts WHERE fixture_id=? AND model_version='poisson-temporal-1'", a.id), late = JSON.parse(row.payload);
    assert.equal(late.path, 'late-discovery'); assert.ok(Number(row.as_of) < Number(row.kickoff_at));
    // Same evidence through the full-history path (hourly run): identical probabilities.
    const memo = await lab.captureMemo(now), ref = originalAnalysis(a, memo.history, {asOf: Number(row.as_of)});
    late.probabilities.forEach((p, i) => assert.ok(Math.abs(p - ref.probabilities[i]) < 1e-9, `outcome ${i}: ${p} vs ${ref.probabilities[i]}`));
    now += 120000; assert.equal((await lateForecastTick(service)).state, 'idle', 'already forecast: not repeated');
    assert.equal(Number((await store.one("SELECT COUNT(*) n FROM analysis_forecasts WHERE fixture_id=? AND model_version='poisson-temporal-1'", a.id)).n), 1);
    const snap = (await store.cache(RATINGS_CACHE)).data, c = normalizeFixture('api-football', apiFixture(1302, 'NS', new Date(now + 30000).toISOString()));
    await service.saveFixtures([c]);
    assert.equal((await lab.captureLate(c, snap)).state, 'skipped', 'within a minute of kickoff: no capture');
    now += 120000; assert.equal((await lateForecastTick(service)).state, 'idle', 'started fixture is never forecast afterwards');
    assert.equal(await store.one('SELECT id FROM analysis_forecasts WHERE fixture_id=?', c.id) ?? null, null);
  } finally { sqlite.close(); }
});

test('late discovery: a batch of 20 matches first listed 3 minutes before kickoff is attempted in one tick (2026-12-08 19:42)', async () => {
  const {store, sqlite} = database(); let now = Date.parse('2026-09-20T19:42:00Z'); store.now = () => now;
  try {
    await store.init(); const service = new IntelligenceService(store); await service.initialize();
    await service.saveFixtures(Array.from({length: 40}, (_, i) => normalizeFixture('api-football', apiFixture(1200 + i, 'FT', `2026-09-${String(1 + (i % 18)).padStart(2, '0')}T12:00:00Z`))));
    await new ModelLab(service).saveRatingSnapshot(now); delete service._ratingSnap;
    await service.saveFixtures(Array.from({length: 20}, (_, i) => normalizeFixture('api-football', apiFixture(1400 + i, 'NS', '2026-09-20T19:45:00Z'))));
    const r = await lateForecastTick(service);
    assert.equal(r.due, 20, JSON.stringify(r)); assert.equal(r.captured + r.abstained + r.skipped + r.error, 20, 'every listed match attempted before kickoff');
    const attempts = Number((await store.one("SELECT COUNT(*) n FROM analysis_processing WHERE batch_id='late-discovery'")).n);
    assert.equal(attempts, 20, 'each attempt recorded with its outcome');
  } finally { sqlite.close(); }
});
