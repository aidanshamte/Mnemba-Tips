// A stage with work left is incomplete: its last_success must not advance (production: models advanced it while
// every hourly run left a backlog).
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {ModelLab} from '../../lib/football/model-lab.mjs';

test('models with remaining backlog is incomplete and keeps the previous last_success', async () => {
  const db = database(); let t = Date.parse('2026-12-01T03:00:00Z'); db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, {}); await service.initialize();
  const original = ModelLab.prototype.update;
  try {
    ModelLab.prototype.update = async () => ({complete: true, processed: 3, captured: 3});
    await service.sync('models');
    const first = await db.store.one("SELECT state,last_success FROM update_jobs WHERE id='models'");
    assert.equal(first.state, 'success'); assert.equal(Number(first.last_success), t);
    t += 3600000; ModelLab.prototype.update = async () => ({complete: false, processed: 75, captured: 27});
    await service.sync('models');
    const second = await db.store.one("SELECT state,last_success FROM update_jobs WHERE id='models'");
    assert.equal(second.state, 'incomplete'); assert.equal(Number(second.last_success), t - 3600000, 'last_success unchanged');
  } finally { ModelLab.prototype.update = original; db.sqlite.close(); }
});

test('analysis states are kept after kickoff for audit and recomputed by age, not by expiry', async () => {
  const {computeAnalysisStates, analysisStates} = await import('../../lib/football/analysis-states.mjs');
  const {normalizeFixture} = await import('../../lib/football/providers.mjs');
  const {apiFixture} = await import('../football-db.mjs');
  const db = database(); let t = Date.parse('2026-12-01T00:00:00Z'); db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, {}); await service.initialize();
  try {
    const f = normalizeFixture('api-football', apiFixture(9900, 'NS', '2026-12-01T20:00:00Z', 1, 2)); await service.saveFixtures([f]);
    const a = await computeAnalysisStates(service); assert.equal(a.computed, 1);
    t += 2 * 3600000; assert.equal((await computeAnalysisStates(service)).computed, 0, 'not recomputed within 6 h while far from kickoff');
    t = Date.parse('2026-12-01T16:00:00Z'); assert.equal((await computeAnalysisStates(service)).computed, 1, 'hourly once within 6 h of kickoff');
    t = Date.parse('2026-12-03T12:00:00Z');
    assert.equal((await analysisStates(db.store, [f.id])).get(f.id)?.state, 'waiting', 'classification still readable two days after kickoff');
  } finally { db.sqlite.close(); }
});
