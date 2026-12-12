import test from 'node:test';
import assert from 'node:assert/strict';
import { createStageMeter, memorySnapshot } from '../../lib/football/stage-metrics.mjs';

function fakeDb(rows) {
  const statement = sql => ({
    bind: () => statement(sql),
    all: async () => ({ results: rows }),
    first: async () => rows[0] ?? null,
    raw: async () => rows.map(Object.values),
    run: async () => ({ meta: { changes: 1 } }),
  });
  return { prepare: statement, batch: async s => s };
}

test('memorySnapshot reports whole megabytes', () => {
  const s = memorySnapshot();
  for (const k of ['rssMB', 'heapMB', 'heapTotalMB', 'externalMB', 'arrayBuffersMB']) assert.ok(Number.isInteger(s[k]) && s[k] >= 0, k);
});

test('stage meter counts statements and rows per stage, never parameters', async () => {
  const lines = [];
  let t = 0;
  const meter = createStageMeter({ log: l => lines.push(l), clock: () => (t += 5) });
  const db = meter.wrapDatabase(fakeDb([{ a: 1 }, { a: 2 }, { a: 3 }]));
  meter.begin('models');
  await db.prepare('SELECT a FROM t WHERE secret=?').bind('do-not-log').all();
  await db.prepare('SELECT a FROM t LIMIT 1').first();
  await db.prepare('UPDATE t SET a=1').run();
  const line = meter.end({ processed: 7 });
  assert.equal(line.stage, 'models');
  assert.equal(line.db.statements, 3);
  assert.equal(line.db.rows, 4);
  assert.equal(line.processed, 7);
  assert.equal(line.db.top[0].sql, 'SELECT a FROM t WHERE secret=?');
  assert.ok(!lines.join('\n').includes('do-not-log'));
  // Statements outside a stage are not attributed to any stage.
  await db.prepare('SELECT 1').all();
  meter.begin('next');
  assert.equal(meter.end().db.statements, 0);
  const run = meter.finish();
  assert.ok(run.rssMB > 0);
  assert.ok(lines.some(l => l.startsWith('mnemba_run_mem ')));
  assert.equal(lines.filter(l => l.startsWith('mnemba_stage_mem ')).length, 2);
});

test('end without begin is a no-op', () => {
  const meter = createStageMeter({ log: () => {} });
  assert.equal(meter.end(), null);
  meter.finish();
});
