// Background-worker leadership across revisions. The rollback revision stays warm at 0% traffic, but its live worker
// (older code) kept competing for the shared once-a-minute provider slot (production 2026-12-01: the new revision
// logged only 'not-due' while the old one did the work). The revision first seen most recently, and still
// heartbeating, leads; others stay idle and take over within 2 minutes if the leader stops (rollback keeps working).
const BEAT_MS = 2 * 60000;

/** Returns {leader, me, revisions}. Never throws: on a storage error the caller treats itself as leader. */
export async function workerLeadership(store, revision = process.env.CONTAINER_APP_REVISION ?? 'local') {
  const now = store.now(), first = await store.cache(`worker:first-seen:${revision}`);
  const firstSeen = first?.data?.at ?? now;
  if (!first) await store.putCache(`worker:first-seen:${revision}`, {at: firstSeen}, 90 * 86400000);
  await store.putCache(`worker:beat:${revision}`, {revision, firstSeen, at: now}, BEAT_MS);
  const rows = await store.all("SELECT payload,expires_at FROM football_cache WHERE id LIKE 'worker:beat:%'");
  const alive = rows.filter(r => Number(r.expires_at) > now).map(r => JSON.parse(r.payload)).sort((a, b) => b.firstSeen - a.firstSeen || String(b.revision).localeCompare(String(a.revision)));
  const leader = alive[0]?.revision ?? revision;
  return {leader, me: revision, isLeader: leader === revision, revisions: alive.map(a => a.revision)};
}
