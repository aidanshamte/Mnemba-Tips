import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../../lib/football/store.mjs';
import { boundedDatabase } from '../../lib/football/scheduled.mjs';
import { createStageMeter } from '../../lib/football/stage-metrics.mjs';

const rows = Array.from({ length: 12345 }, (_, i) => ({ id: `r${(i * 7919) % 12345}` }));   // deliberately unsorted
const plain = { prepare: () => ({ bind() { return this; }, all: async () => ({ results: rows }) }), batch: async () => [] };

test('iterate without a cursor backend yields every row in all() order, in pages', async () => {
  const pages = []; for await (const p of new Store(plain).iterate('SELECT id FROM t')) pages.push(p);
  assert.deepEqual(pages.map(p => p.length), [5000, 5000, 2345]);
  assert.deepEqual(pages.flat(), rows);
});

test('a cursor backend is used through the deadline wrapper and the meter, order preserved, deadline checked per page', async () => {
  let checks = 0, closed = false;
  const cursor = { ...plain, async *iterate(sql, args, size) { try { for (let i = 0; i < rows.length; i += size) yield rows.slice(i, i + size); } finally { closed = true; } } };
  const meter = createStageMeter({ log: () => {} });
  const store = new Store(boundedDatabase(meter.wrapDatabase(cursor), () => { checks++; }));
  meter.begin('s'); const got = []; for await (const p of store.iterate('SELECT id FROM t')) got.push(...p);
  assert.deepEqual(got, rows); assert.ok(checks >= 3); assert.ok(closed);
  assert.equal(meter.end().db.rows, rows.length);
  // Deadline mid-stream: the wrapper throws and the backend's cleanup (cursor close) still runs.
  closed = false; let n = 0;
  const late = new Store(boundedDatabase(cursor, () => { if (++n > 2) throw new Error('Scheduled run deadline exceeded'); }));
  await assert.rejects(async () => { for await (const _ of late.iterate('SELECT id FROM t')) { /* consume */ } }, /deadline/);
  assert.ok(closed);
});
