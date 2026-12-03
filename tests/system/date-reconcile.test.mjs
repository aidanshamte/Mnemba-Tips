// Date-only calendar records are linked to the same match's timed record only with strong identity evidence; one
// canonical match is shown with the verified kickoff; reverse fixtures, women's/reserve teams and ambiguous pairs are
// never merged; unmatched records are retried with a recorded reason.
import test from 'node:test';
import assert from 'node:assert/strict';
import {database, apiFixture} from '../football-db.mjs';
import {IntelligenceService} from '../../lib/football/intelligence.mjs';
import {normalizeFixture} from '../../lib/football/providers.mjs';
import {reconcileDateOnly, markers} from '../../lib/football/date-reconcile.mjs';

const H = 3600000;
async function world(start) { const db = database(); let t = Date.parse(start); db.store.now = () => t; await db.store.init(); const service = new IntelligenceService(db.store, {}); await service.initialize(); return {...db, service, set: x => { t = x; }, now: () => t}; }
async function timed(w, id, iso, home, away) {
  const f = normalizeFixture('api-football', apiFixture(id, 'NS', iso, id * 10, id * 10 + 1)); f.home.name = home; f.away.name = away; await w.service.saveFixtures([f]); return f;
}
async function calendar(w, key, day, home, away) {
  const base = normalizeFixture('api-football', apiFixture(9900 + key, 'NS', `${day}T12:00:00Z`, 5000 + key, 6000 + key));
  const f = {...base, id: `openfootball:${key}`, provider: 'openfootball', externalId: String(key), kickoffPrecision: 'date', home: {...base.home, id: `openfootball:t${key}h`, name: home}, away: {...base.away, id: `openfootball:t${key}a`, name: away}};
  await w.service.saveFixtures([f]); return f;
}
const canon = async (w, id) => (await w.store.one('SELECT canonical_id FROM fixture_identities WHERE fixture_id=?', id)).canonical_id;
// Both providers resolved to one canonical competition (the competition-identity stage does this in production).
const sameCompetition = async w => w.store.run('UPDATE fixture_identities SET competition_canonical=?', (await w.store.one('SELECT competition_canonical c FROM fixture_identities WHERE competition_canonical IS NOT NULL LIMIT 1')).c);

test('a date-only record links to its unique timed twin (same day or rescheduled); one match, verified kickoff, no false conflict', async () => {
  const w = await world('2026-12-01T00:00:00Z');
  try {
    const t1 = await timed(w, 11, '2026-12-02T19:30:00Z', 'Liverpool', 'Sunderland'), c1 = await calendar(w, 1, '2026-12-02', 'Liverpool FC', 'Sunderland AFC');
    const t2 = await timed(w, 12, '2026-12-03T20:00:00Z', 'Tottenham', 'Fulham'), c2 = await calendar(w, 2, '2026-12-02', 'Tottenham Hotspur FC', 'Fulham FC');
    await sameCompetition(w);
    const r = await reconcileDateOnly(w.service);
    assert.deepEqual([r.linked, r.dateDiffers], [2, 1], 'Tottenham v Fulham moved from the calendar date to 3 December');
    assert.equal(await canon(w, c1.id), await canon(w, t1.id)); assert.equal(await canon(w, c2.id), await canon(w, t2.id));
    const shown = await w.service.deduplicateFixtures([c1, t1, c2, t2]);
    assert.equal(shown.length, 2, 'each match is shown once');
    assert.deepEqual(shown.map(f => [f.kickoffPrecision ?? 'instant', new Date(f.startsAt).toISOString()]).sort(), [['instant', '2026-12-02T19:30:00.000Z'], ['instant', '2026-12-03T20:00:00.000Z']]);
    assert.ok(shown.every(f => !f.hasConflict), 'a calendar date does not contradict the timed kickoff');
    // A second calendar copy of the same match on the same date links to the same timed record.
    const dup = await calendar(w, 7, '2026-12-02', 'Liverpool FC', 'Sunderland AFC'); await sameCompetition(w);
    assert.equal((await reconcileDateOnly(w.service)).linked, 1); assert.equal(await canon(w, dup.id), await canon(w, t1.id));
    const audit = JSON.parse((await w.store.one("SELECT payload FROM football_cache WHERE id=?", `identity:relink:${c2.id}`)).payload);
    assert.equal(audit.evidence.dayDifference, 1); assert.ok(audit.from && audit.to && audit.from !== audit.to, 'previous identity kept for reversal');
    assert.equal((await w.store.one('SELECT payload FROM fixtures WHERE id=?', c2.id)).payload.includes('"kickoffPrecision":"date"'), true, 'the source record is unchanged');
  } finally { w.sqlite.close(); }
});

test('never merged: reverse fixture, women\'s or reserve team, several candidates; unmatched records retry with a reason', async () => {
  const w = await world('2026-12-01T00:00:00Z');
  try {
    await timed(w, 21, '2026-12-02T15:00:00Z', 'Leeds United', 'Manchester City'); const rev = await calendar(w, 3, '2026-12-02', 'Manchester City FC', 'Leeds United FC');
    await timed(w, 22, '2026-12-02T15:00:00Z', 'Arsenal Women', 'Chelsea Women'); const wom = await calendar(w, 4, '2026-12-02', 'Arsenal FC', 'Chelsea FC');
    await timed(w, 23, '2026-12-04T15:00:00Z', 'Everton', 'Brentford'); await timed(w, 24, '2026-12-12T15:00:00Z', 'Everton', 'Brentford'); const amb = await calendar(w, 5, '2026-12-05', 'Everton FC', 'Brentford FC');
    await sameCompetition(w);
    const r = await reconcileDateOnly(w.service);
    assert.equal(r.linked, 0); assert.equal(r.unmatched, 2); assert.equal(r.ambiguous, 1);
    for (const c of [rev, wom, amb]) assert.equal((await w.store.all('SELECT 1 FROM fixture_identities WHERE canonical_id=?', await canon(w, c.id))).length, 1, `${c.home.name} v ${c.away.name} stays its own match`);
    const st = JSON.parse((await w.store.one('SELECT payload FROM football_cache WHERE id=?', `identity:dateonly:${await canon(w, rev.id)}`)).payload);
    assert.match(st.reason, /No timed record/); assert.equal(st.attempts, 1);
    assert.equal((await reconcileDateOnly(w.service)).deferred, 3, 'bounded retries: not revisited before 6 h');
    w.set(w.now() + 7 * H); assert.equal((await reconcileDateOnly(w.service)).deferred, 0);
    assert.equal(markers('Arsenal Women'), 'women'); assert.equal(markers('Arsenal FC'), ''); assert.equal(markers('Jong Ajax U21'), 'u21');
  } finally { w.sqlite.close(); }
});

test('scheduled stage: runs late in the run without stopping at the stage deadline; a time-limit stop is incomplete, not success', async () => {
  const w = await world('2026-12-01T00:00:00Z');
  try {
    const t1 = await timed(w, 21, '2026-12-02T19:30:00Z', 'Liverpool', 'Sunderland'), c1 = await calendar(w, 3, '2026-12-02', 'Liverpool FC', 'Sunderland AFC');
    await sameCompetition(w);
    // Production 2026-12-03: the stage started after the stage deadline had passed and reported success with 0 groups.
    const stopped = await reconcileDateOnly(w.service, {deadline: w.now() - 1});
    assert.equal(stopped.groups, 0); assert.equal(stopped.stoppedEarly, true); assert.equal(stopped.remaining, 1);
    w.service.stageDeadline = w.now() - 1000; w.service.runDeadline = w.now() + 120000;
    await w.service.sync('date-reconcile');
    assert.equal(await canon(w, c1.id), await canon(w, t1.id), 'linked although the stage deadline had passed');
  } finally { w.sqlite.close(); }
});
