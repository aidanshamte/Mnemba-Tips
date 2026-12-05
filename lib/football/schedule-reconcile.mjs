// Fixture schedule reconciliation (stage 'schedule-reconcile', 3-hourly job): fetches the published round schedules of
// supported leagues from TheSportsDB (the existing authorised free source, key '123') so upcoming matches get their
// confirmed UTC kick-off and date moves, instead of staying on calendar-only (OpenFootball) records.
//
// Root causes found 2026-12-05 (Premier League 5-6 Dec): the only timed upcoming source was the 5DollarFootballAPI
// 7-day download; OpenFootball calendars carry dates only (and outdated dates after TV rescheduling); TheSportsDB was
// read one day at a time for all of soccer, which the free key truncates (27 timed records in three weeks).
//
// Rules: no time is ever guessed (an event without a published time stays date-only); identities are linked only by
// the existing evidence rules (date-reconcile, same-slot); requests are bounded per run (TheSportsDB free tier: 30/min)
// and progress is persisted (restarts resume); every observation is recorded as source claims with retrieval time
// (change history) through the normal fixture save.
import {ingestFixtureBatch} from './fixture-ingestion.mjs';

// TheSportsDB league id -> canonical competition. Verified 2026-12-05 against eventsnextleague (league name, season
// 2026-2027). An alias is created only where the provider league has none (existing mappings are never overridden).
// Not listed: 4329 (Championship) - its existing alias points at competition:england:league-championship while every
// other provider maps to efl-championship (a registry split awaiting identity review); adding it would create duplicates.
export const TSDB_LEAGUES = [
  {id: '4328', canonical: 'competition:england:premier-league', name: 'English Premier League'},
  {id: '4335', canonical: 'competition:spain:laliga', name: 'Spanish La Liga'},
  {id: '4332', canonical: 'competition:italy:serie-a', name: 'Italian Serie A'},
  {id: '4331', canonical: 'competition:germany:bundesliga', name: 'German Bundesliga'},
  {id: '4334', canonical: 'competition:france:ligue-1', name: 'French Ligue 1'},
  {id: '4337', canonical: 'competition:netherlands:eredivisie', name: 'Dutch Eredivisie'},
  {id: '4344', canonical: 'competition:portugal:primeira-liga', name: 'Portuguese Primeira Liga'},
  {id: '4399', canonical: 'competition:germany:2-bundesliga', name: 'German 2. Bundesliga'},
  {id: '4400', canonical: 'competition:spain:laliga-2', name: 'Spanish La Liga 2'},
];
const HOUR = 3600000, DAY = 24 * HOUR, STATE = 'schedule:tsdb:state', AHEAD_ROUNDS = 4;
export const SCHEDULE_RULE = 'schedule-reconcile-1';

/** Ensure the provider league alias exists (never overriding an existing mapping). Returns the canonical it maps to. */
async function ensureAlias(s, league) {
  const pid = `thesportsdb:${league.id}`, cur = await s.one('SELECT canonical_id FROM entity_aliases WHERE provider_id=?', pid);
  if (cur) return cur.canonical_id;
  if (!(await s.one('SELECT id FROM canonical_entities WHERE id=?', league.canonical))) return null;
  await s.run('INSERT INTO entity_aliases(id,canonical_id,provider,provider_id,alias,normalized_alias,verified,source_url) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
    `alias:${pid}`, league.canonical, 'thesportsdb', pid, league.name, league.name.toLowerCase(), 1, `https://www.thesportsdb.com/league/${league.id}`);
  return league.canonical;
}

/**
 * One bounded pass. Priority: leagues with the most unresolved (date-only, unlinked) upcoming matches, then rounds
 * with kick-offs soonest. A round is re-fetched every 3 h within 3 days of its first kick-off, otherwise every 12 h
 * (postponements and reschedules are re-checked). budget = provider requests in this run.
 */
export async function reconcileSchedules(service, {budget = 12, deadline = Infinity, leagues = TSDB_LEAGUES} = {}) {
  const s = service.store, now = s.now(), state = (await s.cache(STATE))?.data ?? {leagues: {}}, out = {rule: SCHEDULE_RULE, requests: 0, rounds: 0, saved: 0, leagues: [], errors: []};
  // Unresolved date-only upcoming matches per canonical competition (no timed record linked).
  const unresolved = new Map((await s.all(`SELECT i.competition_canonical c,COUNT(DISTINCT i.canonical_id) n FROM fixtures f JOIN fixture_identities i ON i.fixture_id=f.id
    WHERE f.starts_at>=? AND f.starts_at<? AND json_extract(f.payload,'$.kickoffPrecision')='date' AND NOT EXISTS (SELECT 1 FROM fixture_identities j JOIN fixtures g ON g.id=j.fixture_id WHERE j.canonical_id=i.canonical_id AND COALESCE(json_extract(g.payload,'$.kickoffPrecision'),'instant')<>'date')
    GROUP BY i.competition_canonical`, now - DAY, now + 60 * DAY)).map(r => [r.c, Number(r.n)]));
  const ordered = [...leagues].sort((a, b) => (unresolved.get(b.canonical) ?? 0) - (unresolved.get(a.canonical) ?? 0));
  for (const league of ordered) {
    if (out.requests >= budget || s.now() >= deadline) { out.stoppedEarly = true; break; }
    const canon = await ensureAlias(s, league), st = state.leagues[league.id] ??= {rounds: {}};
    const rep = {league: league.name, canonical: canon, unresolvedBefore: unresolved.get(league.canonical) ?? 0, fetched: []};
    try {
      if (!st.round || now - (st.roundCheckedAt ?? 0) > 12 * HOUR) {
        const e = await service.sports.nextLeagueEvent(league.id); out.requests++;
        if (e?.intRound && e?.strSeason) Object.assign(st, {round: Number(e.intRound), season: e.strSeason, roundCheckedAt: now});
        else { st.roundCheckedAt = now; rep.note = 'No upcoming event published'; out.leagues.push(rep); continue; }
      }
      for (let r = st.round; r < st.round + AHEAD_ROUNDS; r++) {
        if (out.requests >= budget || s.now() >= deadline) { out.stoppedEarly = true; break; }
        const seen = st.rounds[r], soon = seen?.firstKickoff && seen.firstKickoff - now < 3 * DAY, due = !seen || now - seen.at > (soon ? 3 : 12) * HOUR;
        if (!due) continue;
        let fixtures = [];
        const report = await ingestFixtureBatch(service, 'thesportsdb', {league: league.id, round: r, season: st.season}, async counts => (fixtures = await service.sports.round(league.id, r, st.season, counts)));
        out.requests++; out.rounds++; out.saved += report.persisted ?? 0;
        st.rounds[r] = {at: now, events: fixtures.length, timed: fixtures.filter(f => f.kickoffPrecision !== 'date').length, firstKickoff: fixtures.length ? Math.min(...fixtures.map(f => f.startsAt)) : null};
        rep.fetched.push({round: r, events: fixtures.length, timed: st.rounds[r].timed, persisted: report.persisted ?? 0});
      }
      for (const k of Object.keys(st.rounds)) if (Number(k) < st.round - 1) delete st.rounds[k];   // bounded state
    } catch (e) { out.errors.push(`${league.name}: ${String(e.message).slice(0, 120)}`); }
    out.leagues.push(rep);
    await s.putCache(STATE, state, 30 * DAY);   // persisted after every league: a restart resumes, never repeats
  }
  await s.putCache(STATE, state, 30 * DAY);
  await s.putCache('schedule:tsdb:last', {at: now, ...out}, 30 * DAY);
  return {outcome: out.errors.length && !out.rounds ? 'degraded' : 'success', ...out};
}
