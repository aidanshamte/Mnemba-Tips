// Date-only fixtures (calendar sources such as OpenFootball publish a date without a kickoff time) are linked to the
// same match's timed record from another provider, so one canonical match is shown with its verified kickoff.
//
// Root cause (production 2026-12-02): the provider linker requires kickoffs within 15 minutes; a date-only record is
// stamped at 12:00 UTC on its date, so it never linked. 636 date-only rows (12 leagues) stood beside their timed twins
// (e.g. Liverpool v Sunderland shown twice) and a rescheduled match kept its outdated calendar date.
//
// Identity evidence required (all of it; name similarity alone is never enough):
//   * same canonical competition (women's, reserve and youth competitions are separate canonical competitions);
//   * same ordered pair (home and away both match with the strict team matcher; a reverse fixture never matches) and
//     the same age/gender/second-team markers in both names;
//   * the timed record lies within +/-21 days (a league season contains each ordered pair once);
//   * exactly one timed candidate AND exactly one date-only group for that pair in the window (otherwise: review).
// Source records are never altered; only the identity mapping changes, and every relink is recorded with its
// evidence and the previous canonical id (reversible). Unmatched records are revisited every 6 h (bounded attempts)
// with the reason recorded. No time is ever inferred.
import {normTeam, teamsMatch} from './competition-identity.mjs';

const HOUR = 3600000, DAY = 24 * HOUR, WINDOW = 21 * DAY, RETRY = 6 * HOUR, MAX_ATTEMPTS = 40, AUDIT_TTL = 10 * 365 * DAY;
const MARKERS = /\b(u ?\d{2}|under ?\d{2}|youth|juniors?|reserves?|ii|iii|b|women|womens|ladies|fem|feminin[oa]?|femenino|frauen|w)\b/gi;
export const markers = name => [...String(name ?? '').toLowerCase().matchAll(MARKERS)].map(m => m[1].replace(/\s/g, '')).sort().join(',');
const sameSide = (a, b) => teamsMatch(normTeam(a), normTeam(b)) && markers(a) === markers(b);
const prec = "COALESCE(json_extract(g.payload,'$.kickoffPrecision'),'instant')";

export async function reconcileDateOnly(service, {limit = 300, deadline = Infinity} = {}) {
  const s = service.store, now = s.now(), out = {groups: 0, linked: 0, dateDiffers: 0, unmatched: 0, ambiguous: 0, deferred: 0, exhausted: 0};
  const rows = await s.all(`SELECT f.id,f.starts_at,f.payload,i.canonical_id,i.competition_canonical FROM fixtures f JOIN fixture_identities i ON i.fixture_id=f.id
    WHERE f.starts_at>? AND f.starts_at<? AND json_extract(f.payload,'$.kickoffPrecision')='date' AND f.status IN ('NS','TBD','TIMED','SCHEDULED')
    AND NOT EXISTS (SELECT 1 FROM fixture_identities j JOIN fixtures g ON g.id=j.fixture_id WHERE j.canonical_id=i.canonical_id AND ${prec}<>'date')
    ORDER BY f.starts_at LIMIT ?`, now - 2 * DAY, now + 60 * DAY, limit * 4);
  const groups = new Map(); for (const r of rows) (groups.get(r.canonical_id) ?? groups.set(r.canonical_id, []).get(r.canonical_id)).push(r);
  for (const [canon, members] of [...groups].slice(0, limit)) {
    // Stopping at the time limit with groups left is 'incomplete', never 'success' with zero work (production 2026-12-03).
    if (s.now() >= deadline) { out.stoppedEarly = true; out.remaining = groups.size - out.groups; break; }
    out.groups++;
    const key = `identity:dateonly:${canon}`, state = (await s.cache(key))?.data ?? {attempts: 0};
    if (state.next > now) { out.deferred++; continue; }
    if (state.attempts >= MAX_ATTEMPTS) { out.exhausted++; continue; }
    const rep = JSON.parse(members[0].payload), day = Number(members[0].starts_at), comp = members[0].competition_canonical;
    const record = async (outcome, reason, extra = {}) => { out[outcome]++; await s.putCache(key, {attempts: state.attempts + 1, lastAt: now, next: now + RETRY, outcome, reason, match: `${rep.home?.name} v ${rep.away?.name}`, day: new Date(day).toISOString().slice(0, 10), ...extra}, 90 * DAY); };
    if (!comp) { await record('unmatched', 'Competition identity unresolved; cannot verify the match'); continue; }
    const cands = (await s.all(`SELECT g.id,g.starts_at,g.status,g.payload,j.canonical_id FROM fixtures g JOIN fixture_identities j ON j.fixture_id=g.id
      WHERE j.competition_canonical=? AND g.starts_at>? AND g.starts_at<? AND ${prec}<>'date' AND g.status NOT IN ('CANC')`, comp, day - WINDOW, day + WINDOW))
      .filter(c => { const p = JSON.parse(c.payload); return sameSide(p.home?.name, rep.home?.name) && sameSide(p.away?.name, rep.away?.name); });
    const targets = [...new Set(cands.map(c => c.canonical_id))];
    // The same ordered pair must appear once among the date-only groups of this competition in the window, too.
    const twins = (await s.all(`SELECT g.payload,g.starts_at,j.canonical_id FROM fixtures g JOIN fixture_identities j ON j.fixture_id=g.id WHERE j.competition_canonical=? AND g.starts_at>? AND g.starts_at<? AND ${prec}='date' AND j.canonical_id<>?`, comp, day - WINDOW, day + WINDOW, canon))
      .filter(c => { const p = JSON.parse(c.payload); return sameSide(p.home?.name, rep.home?.name) && sameSide(p.away?.name, rep.away?.name); })
      // Duplicate calendars (e.g. two OpenFootball files) listing the same pair on the SAME date are the same match and
      // link to the same timed record; a copy with a different date is a genuine ambiguity.
      .filter(c => new Date(Number(c.starts_at)).toISOString().slice(0, 10) !== new Date(day).toISOString().slice(0, 10));
    if (!targets.length) { await record('unmatched', 'No timed record from another provider for this ordered pair in the same competition within 21 days'); continue; }
    if (targets.length > 1 || twins.length) {
      await record('ambiguous', targets.length > 1 ? `${targets.length} timed candidates; manual verification required` : 'Several date-only records for the same pair; manual verification required', {candidates: targets});
      await service.evidence?.queue?.('fixture-match', members[0].id, rep.sourceUrl ?? null, {required: 'Date-only fixture with several possible timed matches; verify before linking', candidates: targets});
      continue;
    }
    const target = cands.find(c => c.canonical_id === targets[0]), timedAt = Number(target.starts_at), dayDiff = Math.round((Date.parse(new Date(timedAt).toISOString().slice(0, 10)) - Date.parse(new Date(day).toISOString().slice(0, 10))) / DAY);
    const statements = [];
    for (const m of members) {
      statements.push(["UPDATE fixture_identities SET canonical_id=?,verification='date-reconciled' WHERE fixture_id=?", targets[0], m.id]);
      statements.push(['INSERT INTO football_cache(id,payload,updated_at,expires_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at,expires_at=excluded.expires_at',
        `identity:relink:${m.id}`, JSON.stringify({at: now, fixtureId: m.id, from: canon, to: targets[0], rule: 'date-reconcile-1', evidence: {competition: comp, home: [rep.home?.name, JSON.parse(target.payload).home?.name], away: [rep.away?.name, JSON.parse(target.payload).away?.name], calendarDate: new Date(day).toISOString().slice(0, 10), timedRecord: target.id, timedKickoff: new Date(timedAt).toISOString(), dayDifference: dayDiff}}), now, now + AUDIT_TTL]);
    }
    statements.push(['INSERT INTO football_cache(id,payload,updated_at,expires_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at,expires_at=excluded.expires_at', key, JSON.stringify({resolved: true, at: now, to: targets[0], dayDifference: dayDiff}), now, now + 90 * DAY]);
    await s.batch(statements);
    await service.evidence?.conflicts?.(targets[0]);
    out.linked++; if (dayDiff) out.dateDiffers++;   // time zone (evening kickoffs after midnight UTC) or a reschedule
  }
  await s.putCache('identity:dateonly:last', {at: now, ...out}, 30 * DAY);
  return {outcome: 'success', ...out};
}
