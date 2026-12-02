// Regression tests for team-profile integrity failures reproduced against the first implementation:
//  A. corners first, cards later: the later cards were never applied and a corrected corner count was ignored;
//  B. a crash after the profile writes but before the audit entry made a retry teach the same result twice;
//  C. a correction A -> B -> A left wrong counts and no active score record;
//  plus the single-writer lease (scheduled stage, live worker and retries never interleave).
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {processProfiles, teamProfile, replaySport} from '../../lib/football/team-profiles.mjs';

const H = 3600000;
async function world(start) { const db = database(); let t = Date.parse(start); db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, {}); await service.initialize(); return {...db, service, set: x => { t = x; }, now: () => t}; }
async function final(w, id, iso, h, a, hs, as, extra = {}) {
  const f = normalizeFixture('api-football', apiFixture(id, 'FT', iso, h, a)); Object.assign(f, {homeScore: hs, awayScore: as, ...extra}); await w.service.saveFixtures([f]);
  await w.store.run('UPDATE fixtures SET home_score=?,away_score=?,payload=?,updated_at=? WHERE id=?', hs, as, JSON.stringify(f), w.now(), f.id); return f;
}
const key = async (w, id) => (await w.store.one('SELECT canonical_id FROM entity_aliases WHERE provider_id=?', id))?.canonical_id ?? id;
const prof = async (w, id) => teamProfile(w.store, 'football', await key(w, id));
const step = w => w.set(w.now() + 10 * 60000);

test('A: corners first, cards later, then a corrected corner count; a missing marker never blocks later evidence', async () => {
  const w = await world('2026-11-20T00:00:00Z');
  try {
    const f = await final(w, 31, '2026-11-19T12:00:00Z', 41, 51, 1, 0, {corners: {home: 7, away: 3}});
    await processProfiles(w.service);
    let h = await prof(w, f.home.id); assert.deepEqual([h.corners.for, h.corners.n, h.cards ?? null], [7, 1, null], 'corners learned, cards unknown (not zero)');
    step(w); await final(w, 31, '2026-11-19T12:00:00Z', 41, 51, 1, 0, {corners: {home: 7, away: 3}, cards: {home: 2, away: 5}});
    await processProfiles(w.service);
    h = await prof(w, f.home.id); assert.deepEqual([h.cards?.for, h.cards?.against, h.cards?.n], [2, 5, 1], 'cards arriving later are applied');
    assert.equal(h.corners.n, 1, 'corners are not applied twice');
    step(w); await final(w, 31, '2026-11-19T12:00:00Z', 41, 51, 1, 0, {corners: {home: 8, away: 3}, cards: {home: 2, away: 5}});
    const r = await processProfiles(w.service); assert.ok(r.football.replay, 'a corrected count rebuilds the profiles');
    h = await prof(w, f.home.id); assert.deepEqual([h.corners.for, h.corners.n, h.cards.for, h.cards.n, h.matches], [8, 1, 2, 1, 1], 'corrected corners replace the earlier count');
    const active = await w.store.all("SELECT family,payload FROM profile_updates WHERE family IN ('corners','cards') AND state='applied' ORDER BY family");
    assert.deepEqual(active.map(x => [x.family, JSON.parse(x.payload).value]), [['cards', [2, 5]], ['corners', [8, 3]]]);
    assert.equal((await w.store.one("SELECT COUNT(*) n FROM profile_updates WHERE family='corners' AND state='superseded'")).n, 1, 'the earlier count is kept, superseded');
    // Missing marker after 72 h, then the statistic arrives: it is applied.
    const g = await final(w, 32, '2026-11-19T15:00:00Z', 42, 52, 0, 0);
    await processProfiles(w.service); w.set(Date.parse('2026-11-23T12:00:00Z')); await processProfiles(w.service);
    assert.equal((await w.store.all("SELECT 1 FROM profile_updates WHERE family IN ('corners','cards') AND state='missing'")).length, 2);
    step(w); await final(w, 32, '2026-11-19T15:00:00Z', 42, 52, 0, 0, {cards: {home: 3, away: 1}});
    await processProfiles(w.service);
    const gh = await prof(w, g.home.id); assert.deepEqual([gh.cards?.for, gh.cards?.n], [3, 1], 'late evidence supersedes the missing marker');
    assert.equal((await w.store.all("SELECT 1 FROM profile_updates WHERE family='cards' AND state='missing'")).length, 0);
  } finally { w.sqlite.close(); }
});

test('B: a crash between the profile writes and the audit entry cannot make a retry teach the result twice', async () => {
  const w = await world('2026-11-20T00:00:00Z');
  try {
    const f = await final(w, 33, '2026-11-19T12:00:00Z', 43, 53, 3, 1);
    const batch = w.store.batch.bind(w.store); let crashes = 1;
    // The failure is injected inside the same transaction, after the profile writes and before the audit row commits.
    w.store.batch = async statements => { if (crashes && statements.some(x => /team_profiles/.test(x[0])) && statements.some(x => /profile_updates/.test(x[0]))) { crashes--; return batch([...statements.slice(0, -1), ['INSERT INTO no_such_table VALUES(1)']]); } return batch(statements); };
    await assert.rejects(processProfiles(w.service), /no_such_table/);
    assert.equal(await prof(w, f.home.id), null, 'nothing was written: the profile update rolled back with the audit row');
    assert.equal((await w.store.all('SELECT 1 FROM profile_updates')).length, 0);
    assert.equal((await w.store.one("SELECT COUNT(*) n FROM sync_locks WHERE id='profiles'")).n, 0, 'the lease is released after a failure');
    await processProfiles(w.service); await processProfiles(w.service);
    assert.equal((await prof(w, f.home.id)).matches, 1, 'retried twice, learned once');
  } finally { w.sqlite.close(); }
});

test('C: a correction A -> B -> A leaves exactly one active score record and the same profile as A alone', async () => {
  const w = await world('2026-11-20T00:00:00Z'), ref = await world('2026-11-20T00:00:00Z');
  try {
    const f = await final(w, 34, '2026-11-19T12:00:00Z', 44, 54, 2, 1); await processProfiles(w.service);
    step(w); await final(w, 34, '2026-11-19T12:00:00Z', 44, 54, 3, 1); assert.equal((await processProfiles(w.service)).football.corrections, 1);
    step(w); await final(w, 34, '2026-11-19T12:00:00Z', 44, 54, 2, 1); assert.equal((await processProfiles(w.service)).football.corrections, 1);
    const rows = await w.store.all("SELECT state,payload FROM profile_updates WHERE family='score' ORDER BY applied_at");
    assert.deepEqual(rows.map(r => r.state).sort(), ['applied', 'superseded']);
    assert.deepEqual(JSON.parse(rows.find(r => r.state === 'applied').payload).score, [2, 1], 'the original result is active again');
    await final(ref, 34, '2026-11-19T12:00:00Z', 44, 54, 2, 1); await processProfiles(ref.service);
    for (const id of [f.home.id, f.away.id]) {
      const a = await prof(w, id), b = await prof(ref, id);
      assert.deepEqual([a.matches, a.att, a.con], [b.matches, b.att, b.con], 'identical to learning A once');
    }
  } finally { w.sqlite.close(); ref.sqlite.close(); }
});

test('single writer: a second worker skips while the lease is held; replay is idempotent', async () => {
  const w = await world('2026-11-20T00:00:00Z');
  try {
    const f = await final(w, 35, '2026-11-19T12:00:00Z', 45, 55, 1, 1);
    const owner = await w.store.lock('profiles', 60000);
    const r = await processProfiles(w.service); assert.match(r.skipped, /Another profile update/); assert.equal(await prof(w, f.home.id), null);
    await w.store.unlock('profiles', owner);
    await processProfiles(w.service); const before = await prof(w, f.home.id);
    await replaySport(w.store, 'football'); await replaySport(w.store, 'football');
    
    const after = await prof(w, f.home.id); assert.deepEqual([after.matches, after.att, after.con], [before.matches, before.att, before.con]);
  } finally { w.sqlite.close(); }
});
