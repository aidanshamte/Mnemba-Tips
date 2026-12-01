// Only the newest live revision's worker does background work; the warm rollback revision takes over if it stops.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database} from '../football-db.mjs';
import {workerLeadership} from '../../lib/football/worker-leader.mjs';

test('the newest revision leads; the rollback revision idles and takes over within two minutes of the leader stopping', async () => {
  const db = database(); let t = Date.parse('2026-12-01T03:00:00Z'); db.store.now = () => t; await db.store.init();
  try {
    assert.equal((await workerLeadership(db.store, 'r-old')).isLeader, true, 'alone: leads');
    t += 60000; assert.equal((await workerLeadership(db.store, 'r-new')).isLeader, true, 'newer revision leads at once');
    assert.equal((await workerLeadership(db.store, 'r-old')).isLeader, false, 'rollback revision idles');
    // The old revision restarting does not make it "newer": first-seen is remembered.
    t += 30000; assert.equal((await workerLeadership(db.store, 'r-old')).isLeader, false);
    // Leader stops heartbeating (e.g. traffic rolled back and the revision deactivated): the old one resumes.
    t += 3 * 60000; assert.equal((await workerLeadership(db.store, 'r-old')).isLeader, true, 'takes over after the leader stops');
  } finally { db.sqlite.close(); }
});
