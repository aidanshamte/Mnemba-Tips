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
  // Newest timed record per competition: a group is retried as soon as new timed evidence arrives (e.g. a published
  // round schedule), not only on its fixed retry clock (2026-12-05: 299 of 300 groups were waiting out a 6 h timer).
  const freshBy = new Map((await s.all(`SELECT i.competition_canonical c,MAX(f.updated_at) t FROM fixtures f JOIN fixture_identities i ON i.fixture_id=f.id WHERE f.starts_at>? AND f.starts_at<? AND COALESCE(json_extract(f.payload,'$.kickoffPrecision'),'instant')<>'date' GROUP BY i.competition_canonical`, now - 2 * DAY - WINDOW, now + 60 * DAY + WINDOW)).map(r => [r.c, Number(r.t)]));
  for (const [canon, members] of [...groups].slice(0, limit)) {
    // Stopping at the time limit with groups left is 'incomplete', never 'success' with zero work (production 2026-12-03).
    if (s.now() >= deadline) { out.stoppedEarly = true; out.remaining = groups.size - out.groups; break; }
    out.groups++;
    const key = `identity:dateonly:${canon}`, state = (await s.cache(key))?.data ?? {attempts: 0};
    const newEvidence = (freshBy.get(members[0].competition_canonical) ?? 0) > (state.lastAt ?? 0);
    if (state.next > now && !newEvidence) { out.deferred++; continue; }
    // The attempt cap applies only once the date has passed; upcoming matches keep being checked.
    if (state.attempts >= MAX_ATTEMPTS && Number(members[0].starts_at) < now) { out.exhausted++; continue; }
    const rep = JSON.parse(members[0].payload), day = Number(members[0].starts_at), comp = members[0].competition_canonical;
    // Retry hourly within 8 days of the calendar date (the 7-day timed downloads), otherwise every 6 h.
    const record = async (outcome, reason, extra = {}) => { out[outcome]++; await s.putCache(key, {attempts: state.attempts + 1, lastAt: now, next: now + (day - now < 8 * DAY ? HOUR : RETRY), outcome, reason, match: `${rep.home?.name} v ${rep.away?.name}`, day: new Date(day).toISOString().slice(0, 10), ...extra}, 90 * DAY); };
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

/**
 * Same-slot identity rule 'same-slot-1' (2026-12-05). A club cannot play two matches at once, so two records from
 * different providers are the same match when ALL of these hold (name similarity alone is never used):
 *   * the same canonical competition (women's, reserve and youth competitions are separate canonical competitions);
 *   * kickoffs within 3 hours when both are timed, or within 14 hours when one is a date-only calendar record;
 *   * the SAME verified canonical team on the same side (home = home or away = away; a reversed pairing never links);
 *   * the other side carries the same age/gender/second-team markers in both names;
 *   * exactly one candidate in each direction (otherwise it is queued for review, never guessed).
 * Production 2026-12-04: Bayern Munich v Paderborn (fivedollar) and FC Bayern Munchen v SC Paderborn 07 (OpenLigaDB),
 * same Bundesliga slot and the same verified Paderborn, stood as two matches because the two Bayern provider ids map to
 * two canonical entities; Sheff Utd v West Ham had an unverified Sheffield alias. Source records are never altered;
 * only the identity mapping changes, each relink is audited with its evidence and previous canonical id (reversible).
 */
export async function linkSameSlot(service, {from = null, to = null, deadline = Infinity} = {}) {
  const s = service.store, now = s.now(), lo = from ?? now - 4 * DAY, hi = to ?? now + 14 * DAY, out = {candidates: 0, linked: 0, reversed: 0, ambiguous: 0};
  const rows = (await s.all(`SELECT f.id,f.provider,f.starts_at,f.status,f.payload,i.canonical_id,i.home_canonical,i.away_canonical,i.competition_canonical FROM fixtures f JOIN fixture_identities i ON i.fixture_id=f.id
    WHERE f.starts_at>=? AND f.starts_at<? AND i.competition_canonical IS NOT NULL AND f.status NOT IN ('CANC','PST')`, lo - DAY, hi + DAY))
    .map(r => { const p = JSON.parse(r.payload); return {...r, at: Number(r.starts_at), dateOnly: p.kickoffPrecision === 'date', home: p.home?.name, away: p.away?.name}; });
  const byComp = new Map(); for (const r of rows) (byComp.get(r.competition_canonical) ?? byComp.set(r.competition_canonical, []).get(r.competition_canonical)).push(r);
  const near = (a, b) => a.dateOnly && b.dateOnly ? false : Math.abs(a.at - b.at) <= (a.dateOnly || b.dateOnly ? 14 : 3) * HOUR;
  // Same match: a shared verified team on the same side with matching markers on the other side; or, for two TIMED
  // records within 15 minutes, both teams matching on the same sides (normalised names incl. standard abbreviations,
  // same markers). Both variants also need the same canonical competition and uniqueness in both directions.
  const sharedTeam = (a, b) => (a.home_canonical && a.home_canonical === b.home_canonical && markers(a.away) === markers(b.away)) || (a.away_canonical && a.away_canonical === b.away_canonical && markers(a.home) === markers(b.home));
  const sameNames = (a, b) => !a.dateOnly && !b.dateOnly && Math.abs(a.at - b.at) <= 15 * 60000 && sameSide(a.home, b.home) && sameSide(a.away, b.away);
  const sameMatch = (a, b) => sharedTeam(a, b) || sameNames(a, b);
  const statements = [], moved = new Set(), targets = new Set();
  for (const [comp, list] of byComp) {
    if (s.now() >= deadline) { out.stoppedEarly = true; break; }
    for (const a of list) {
      if (a.at < lo || a.at >= hi || moved.has(a.canonical_id)) continue;
      const match = list.filter(b => b.canonical_id !== a.canonical_id && b.provider !== a.provider && near(a, b) && !moved.has(b.canonical_id));
      const same = match.filter(b => sameMatch(a, b));
      if (!same.length) { if (match.some(b => a.home_canonical && (a.home_canonical === b.away_canonical || a.away_canonical === b.home_canonical))) out.reversed++; continue; }
      out.candidates++;
      const groups = [...new Set(same.map(b => b.canonical_id))];
      // Reverse check: b's slot must point back only to a's group.
      const back = groups.length === 1 ? list.filter(c => c.canonical_id !== groups[0] && c.provider !== same[0].provider && near(same[0], c) && sameMatch(same[0], c)) : [];
      if (groups.length !== 1 || new Set(back.map(c => c.canonical_id)).size !== 1) { out.ambiguous++; (out.review ??= []).length < 20 && out.review.push({record: a.id, candidates: groups}); continue; }
      const other = groups[0], members = c => rows.filter(r => r.canonical_id === c), timed = c => members(c).filter(r => !r.dateOnly).length;
      const [target, source] = [a.canonical_id, other].sort((x, y) => timed(y) - timed(x) || members(y).length - members(x).length || (x < y ? -1 : 1));
      const b = same[0], shared = a.home_canonical && a.home_canonical === b.home_canonical ? 'home' : a.away_canonical && a.away_canonical === b.away_canonical ? 'away' : 'names';
      for (const m of members(source)) {
        statements.push(["UPDATE fixture_identities SET canonical_id=?,verification='same-slot' WHERE fixture_id=?", target, m.id]);
        statements.push(['INSERT INTO football_cache(id,payload,updated_at,expires_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at,expires_at=excluded.expires_at',
          `identity:relink:${m.id}`, JSON.stringify({at: now, fixtureId: m.id, from: source, to: target, rule: 'same-slot-1', evidence: {competition: comp, sharedSide: shared, sharedTeam: shared === 'home' ? a.home_canonical : shared === 'away' ? a.away_canonical : null, rule: shared === 'names' ? 'both teams by name, timed within 15 min' : 'shared verified team', home: [a.home, b.home], away: [a.away, b.away], kickoffs: [new Date(a.at).toISOString(), new Date(b.at).toISOString()], dateOnly: [a.dateOnly, b.dateOnly], providers: [a.provider, b.provider], records: [a.id, b.id]}}), now, now + AUDIT_TTL]);
      }
      moved.add(source); targets.add(target); out.linked++;
    }
  }
  if (statements.length) await s.batch(statements);
  for (const t of targets) await service.evidence?.conflicts?.(t);
  await s.putCache('identity:same-slot:last', {at: now, ...out}, 30 * DAY);
  return out;
}
