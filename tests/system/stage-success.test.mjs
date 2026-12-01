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
