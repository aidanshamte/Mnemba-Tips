// Production 2026-12-01: 8,904 LiveScore matches were stuck in play. The live-only discovery feed drops a match at full
// time, an empty feed ({Ts, Nav}) was treated as a contract failure (backoff, which also stopped scoreboard polls),
// and busy days pushed earlier kickoffs out of the 100-row polling window, leaving them at 85-90'.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {normalizeLiveScore, liveScoreStages} from '../../lib/football/livescore.mjs';
import {liveTick} from '../../lib/football/live.mjs';

const board = JSON.parse(readFileSync(new URL('../fixtures/livescore/scoreboard.json', import.meta.url)));
async function world(now, fetcher) {
  const db = database(); let t = now; db.store.now = () => t; await db.store.init();
  const service = new IntelligenceService(db.store, {MNEMBA_LIVESCORE_ENABLED: '1'}, {fetcher, sleep: async () => {}}); await service.initialize();
  return {...db, service, advance: ms => { t += ms; }};
}

test('an empty live feed is an empty list, not a contract failure; unknown shapes still fail', () => {
  assert.deepEqual(liveScoreStages({Ts: 0, Nav: {}}), []);
  assert.throws(() => liveScoreStages({unexpected: true}), /Unverified/);
  assert.throws(() => liveScoreStages(null), /Unverified/);
});

for (const [label, reply, expected] of [['provider scoreboard says FT', {Eps: 'FT', Esid: 6, Tr1: '2', Tr2: '1'}, 'FT'], ['still in stoppage time', {Eps: "90+4'", Esid: 3, Tr1: '2', Tr2: '1'}, '2H']]) {
  test(`final check of a match outside the busy polling window: ${label}`, async () => {
    const stuckKickoff = Date.parse('2026-11-29T18:00:00Z'), now = stuckKickoff + 2 * 3600000;
    let calls = 0; const fetcher = async url => { calls++; assert.match(String(url), /scoreboard\/soccer\/1894365$/); return Response.json({...board, ...reply}); };
    const w = await world(stuckKickoff + 88 * 60000, fetcher);
    try {
      const stuck = {...normalizeLiveScore(board, board.Stg, {compactTimestampTimezone: 'UTC'}), startsAt: stuckKickoff, status: '2H', elapsed: 88};
      await w.service.saveFixtures([stuck]);
      // 120 later kickoffs fill the 100 most recent rows the scheduler reads.
      await w.service.saveFixtures(Array.from({length: 120}, (_, i) => ({...normalizeFixture('api-football', apiFixture(70000 + i, 'NS', new Date(now - 60 * 60000 + i * 60000).toISOString(), 300 + i, 500 + i)), provider: 'livescore', id: 'livescore:9' + i, externalId: '9' + i})));
      w.advance(now - (stuckKickoff + 88 * 60000));
      await w.store.putCache('live:discovery:livescore', {count: 0}, 86400000);
      const r = await liveTick(w.service, {cadenceMs: 60000});
      assert.equal(r.state, 'success', JSON.stringify(r)); assert.equal(r.fixtureId, stuck.id, 'the stale in-play match is polled first'); assert.equal(calls, 1);
      assert.equal((await w.store.one('SELECT status FROM fixtures WHERE id=?', stuck.id)).status, expected, 'status comes only from the provider scoreboard');
    } finally { w.sqlite.close(); }
  });
}

test('reconciliation now reaches matches stuck 4-24 hours (formerly skipped) and up to 30 days', async () => {
  const kickoff = Date.parse('2026-11-29T10:00:00Z');
  let calls = 0; const w = await world(kickoff + 6 * 3600000, async () => { calls++; return Response.json({...board, Eps: 'FT', Esid: 6, Tr1: '1', Tr2: '0'}); });
  try {
    const stuck = {...normalizeLiveScore(board, board.Stg, {compactTimestampTimezone: 'UTC'}), startsAt: kickoff, status: '2H'};
    await w.service.saveFixtures([stuck]);
    // The stale-final check covers the last 6 h; make the record recently touched so only reconciliation can pick it.
    await w.store.run('UPDATE fixtures SET updated_at=? WHERE id=?', kickoff + 6 * 3600000, stuck.id);
    await w.store.putCache('live:discovery:livescore', {count: 0}, 86400000);
    w.advance(3600000);
    const r = await liveTick(w.service, {cadenceMs: 60000});
    assert.equal(r.fixtureId, stuck.id, JSON.stringify(r)); assert.equal(calls, 1);
    assert.equal((await w.store.one('SELECT status FROM fixtures WHERE id=?', stuck.id)).status, 'FT');
  } finally { w.sqlite.close(); }
});
