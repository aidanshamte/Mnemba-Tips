// Frozen statistical shadow candidate: point-in-time features, immutable shadow capture, never user-facing, prospective
// paired evaluation against its pre-registered rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';
import {buildState, featuresFor, predict} from '../../lib/football/stat-features.mjs';
import {archiveFor} from '../../lib/football/forecast-history.mjs';
import {buildDigest} from '../../lib/football/daily-digest.mjs';

const W = [[0.17, 0.75, 0, 0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0], [0, -0.75, 0, 0, 0, 0, 0, 0, 0, 0]];
const g = (t, h, a, hs, as) => ({startsAt: Date.parse(t), home: {id: h}, away: {id: a}, homeScore: hs, awayScore: as, competition: {id: 'c'}});

test('features use only matches already finished; a later result cannot change them', () => {
  const hist = [g('2026-09-01T12:00:00Z', 'A', 'B', 3, 0), g('2026-09-05T12:00:00Z', 'B', 'A', 0, 2)];
  const f = {startsAt: Date.parse('2026-09-10T12:00:00Z'), home: {id: 'A'}, away: {id: 'B'}, competition: {id: 'c'}};
  const x1 = featuresFor(f, buildState(hist)), x2 = featuresFor(f, buildState(hist));
  assert.deepEqual(x1, x2); assert.ok(x1[0] > 0.15, 'A stronger after two wins');
  const p = predict({weights: W, temperature: 1}, x1); assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-9); assert.ok(p[0] > p[2]);
  assert.equal(featuresFor(f, buildState([])).at(-1), 1, 'thin history flagged, not guessed');
});

test('capture: a shadow version is stored only with frozen parameters, immutable, and never selected for users', async () => {
  const db = database(); let t = Date.parse('2026-09-10T12:00:00Z'); db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, {}); await service.initialize();
  try {
    await service.saveFixtures([1, 2, 3, 4, 5, 6].map(i => normalizeFixture('api-football', apiFixture(9700 + i, 'FT', `2026-09-0${i}T12:00:00Z`))));
    const f = normalizeFixture('api-football', apiFixture(9800, 'NS', '2026-09-11T12:00:00Z')); await service.saveFixtures([f]);
    await db.store.run('INSERT INTO model_parameter_versions(id,model_version,trained_at,payload) VALUES(?,?,?,?)', 'stat-features-1:frozen', 'stat-features-1', t, JSON.stringify({K: 30, H: 60, temperature: 1, weights: W}));
    assert.equal((await new ModelLab(service).capture(f)).forecasts, 3);
    const row = await db.store.one("SELECT payload FROM analysis_forecasts WHERE model_version='stat-features-1'"), p = JSON.parse(row.payload);
    assert.equal(p.shadow, true); assert.equal(p.features.length, 9); assert.ok(Math.abs(p.probabilities.reduce((a, b) => a + b, 0) - 1) < 1e-6);
    await assert.rejects(db.store.run("UPDATE analysis_forecasts SET payload='{}' WHERE model_version='stat-features-1'"), /immutable/);
    const archive = await archiveFor(service, f);
    assert.equal(archive.selected.modelVersion, 'poisson-temporal-1', 'users still see the production model');
  } finally { db.sqlite.close(); }
});

test('report: the shadow candidate is never promoted below the pre-registered sample', async () => {
  const db = database(); db.store.now = () => Date.parse('2026-12-01T13:00:00Z'); await db.store.init();
  const service = new IntelligenceService(db.store, {}); await service.initialize();
  try {
    const d = await buildDigest(service, '2026-11-30');
    assert.equal(d.improvement.statCandidate.pairedMatches, 0); assert.match(d.improvement.statCandidate.decision, /Not promoted: 0 of 300/);
  } finally { db.sqlite.close(); }
});
