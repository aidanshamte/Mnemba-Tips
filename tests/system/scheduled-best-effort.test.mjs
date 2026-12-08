// The hourly run: a best-effort stage that runs out of time is recorded as incomplete and does not fail the execution.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {runScheduled, BEST_EFFORT} from '../../lib/football/scheduled.mjs';

test('snapshots past the run deadline is incomplete (resumes next run); a non-best-effort error still fails the run', async () => {
  const {db, store} = database(); await store.init();
  const run = (failing, at) => runScheduled({cron: '0 * * * *', scheduledTime: at}, {DB: db}, {service: {initialize: async () => {}, sync: async job => { if (job === failing) throw new Error('Scheduled run deadline exceeded'); return {outcome: 'success'}; }}});
  assert.ok(BEST_EFFORT.has('snapshots'));
  const r = await run('snapshots', 1);
  assert.equal(r.state, 'success', JSON.stringify(r.results.filter(x => x.state !== 'success')));
  assert.equal(r.results.find(x => x.job === 'snapshots').state, 'incomplete', 'recorded accurately in cron_runs');
  const r2 = await run('results', 2);
  assert.equal(r2.state, 'partial', 'results is not best-effort: running out of time there still fails the run');
});
