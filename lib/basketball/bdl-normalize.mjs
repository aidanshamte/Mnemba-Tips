// Normalisation and validation of the BALLDONTLIE trial evidence (bdl_raw), 2026-12-08. Reads stored responses only:
// it never calls the provider. Idempotent: rows are keyed by provider ids and the latest fetched response of a record
// wins. Missing values stay null (never zero). A record that fails a check is kept with state 'quarantined' and the
// reason, never treated as verified. Card counts are the provider's yellow_cards / red_cards fields; whether a second
// yellow is also counted as a yellow is not documented by the provider, so card models must not assume either.
import {readRaw} from './bdl-collect.mjs';

export const NORMALIZE_VERSION = 'bdl-normalize-2';

export const bdlNormalizeMigration = [
  `CREATE TABLE IF NOT EXISTS bdl_matches (league TEXT NOT NULL, ext_id INTEGER NOT NULL, season INTEGER, starts_at INTEGER, status TEXT, home_team_id INTEGER, away_team_id INTEGER, home_score INTEGER, away_score INTEGER, ht_home INTEGER, ht_away INTEGER, reg_home INTEGER, reg_away INTEGER, ot_periods INTEGER, postseason INTEGER, state TEXT NOT NULL, reason TEXT, raw_id TEXT NOT NULL, normalized_at INTEGER NOT NULL, PRIMARY KEY (league, ext_id))`,
  `CREATE TABLE IF NOT EXISTS bdl_team_stats (league TEXT NOT NULL, match_id INTEGER NOT NULL, team_id INTEGER NOT NULL, side TEXT, shots INTEGER, shots_on_target INTEGER, corners INTEGER, yellow_cards INTEGER, red_cards INTEGER, fouls INTEGER, xg REAL, possession REAL, pts INTEGER, fga INTEGER, fgm INTEGER, fg3a INTEGER, fta INTEGER, oreb INTEGER, dreb INTEGER, tov INTEGER, players INTEGER, state TEXT NOT NULL, reason TEXT, raw_id TEXT NOT NULL, normalized_at INTEGER NOT NULL, PRIMARY KEY (league, match_id, team_id))`,
  `CREATE TABLE IF NOT EXISTS bdl_normalize_runs (id TEXT PRIMARY KEY, version TEXT NOT NULL, at INTEGER NOT NULL, payload TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS bdl_matches_league_start ON bdl_matches(league, starts_at)`,
];

// NBA endpoints: /v1/* (games, stats), /v2/odds and /nba/v2/*. Football leagues are prefixed by their name (/epl/v2/...).
const NBA = /^\/(v1|v2|nba\/v2)\//;
export const leagueOf = path => NBA.test(path) ? 'nba' : path.split('/')[1];
const int = v => Number.isInteger(v) ? v : v == null ? null : Number.isFinite(Number(v)) && Number.isInteger(Number(v)) ? Number(v) : null;
const num = v => v == null || v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : null;

// Goal events (match_events) as an independent check of the score. Measured on the stored trial evidence (2026-12-08):
// team_id is the team credited with the goal (own goals: 306 of 306 decidable cases), and events reproduce 3,714 of
// 3,912 verified finals. Periods 1-2 are regulation, 3-4 / extra1-2 extra time; shoot-out penalties never count.
const REG = new Set(['1', '2', 'period1', 'period2']), ET = new Set(['3', '4', 'extra1', 'extra2']), FIRST = new Set(['1', 'period1']);
export function goalEvents(events, home, away) {
  if (!Array.isArray(events) || events.length < 3) return null;
  const z = () => [0, 0], out = {first: z(), reg: z(), et: z(), events: events.length};
  for (const e of events) {
    if (e.event_type !== 'goal') continue; const side = e.team_id === home ? 0 : e.team_id === away ? 1 : null; if (side == null) return null;
    const p = e.period == null ? null : String(e.period), t = int(e.event_time);
    const part = p != null ? (REG.has(p) ? 'reg' : ET.has(p) ? 'et' : null) : t == null ? undefined : t <= 90 ? 'reg' : 'et';
    if (part === undefined) return null; if (!part) continue;
    out[part][side]++; if (part === 'reg' && (p != null ? FIRST.has(p) : t <= 45)) out.first[side]++;
  }
  return out;
}
const same = (a, b) => a[0] === b[0] && a[1] === b[1];

/** A football match record (any league endpoint; the FIFA endpoint nests teams and season) -> normalised row.
 *  `events` (optional): the match's goal events, used only when the provider's half scores disagree with its final. */
export function footballMatch(league, m, events = null) {
  const st = String(m.status_state ?? '').toLowerCase(), home = m.home_team_id ?? m.home_team?.id, away = m.away_team_id ?? m.away_team?.id;
  const row = {league, ext_id: m.id, season: int(m.season) ?? int(m.season?.year), starts_at: Date.parse(m.date ?? m.datetime) || null, status: st || null,
    home_team_id: int(home), away_team_id: int(away), home_score: null, away_score: null, ht_home: int(m.first_half_home_score), ht_away: int(m.first_half_away_score),
    reg_home: null, reg_away: null, ot_periods: null, postseason: null, state: 'not-final', reason: null};
  if (/cancel|abandon|postpon/.test(st) || /CANCEL|ABANDON|POSTPON/i.test(String(m.status ?? ''))) return {...row, state: 'void', reason: `provider status ${m.status ?? st}`};
  if (st !== 'final') return row;
  const h = int(m.home_score), a = int(m.away_score), bad = [];
  if (h == null || a == null || h < 0 || a < 0) bad.push('final score missing or invalid');
  if (row.home_team_id == null || row.away_team_id == null || row.home_team_id === row.away_team_id) bad.push('team ids missing or identical');
  if (row.ht_home != null && h != null && row.ht_home > h || row.ht_away != null && a != null && row.ht_away > a) bad.push('half-time score above full-time');
  // Regulation (90 minutes): from the two halves when given; extra time is separate; penalties never count as goals.
  const eth = int(m.extra_time_home_score), eta = int(m.extra_time_away_score), sh = int(m.second_half_home_score), sa = int(m.second_half_away_score);
  const extra = eth != null || eta != null || /AET|PEN|EXTRA/i.test(`${m.status ?? ''} ${m.status_detail ?? ''}`);
  const halves = row.ht_home != null && row.ht_away != null && sh != null && sa != null ? [row.ht_home + sh, row.ht_away + sa] : null;
  if (halves && h != null && a != null && (halves[0] + (eth ?? 0) !== h || halves[1] + (eta ?? 0) !== a)) bad.push('half scores and extra time do not add up to the final');
  let reg = halves ?? (extra ? [null, null] : [h, a]), note = null;
  // Field-level: the provider's half scores are sometimes inconsistent with its own final (2026-12-08: second-half
  // fields omitting stoppage-time goals, or above the final). When that is the only problem and the goal events
  // reproduce the final, the final stands; the inconsistent field is not used. Otherwise the match stays quarantined.
  const HALVES = 'half scores and extra time do not add up to the final';
  if (bad.length === 1 && bad[0] === HALVES) {
    const ev = goalEvents(events, row.home_team_id, row.away_team_id), fin = [h, a];
    if (ev && !extra && same(ev.reg, fin) && same(ev.et, [0, 0])) {
      const htOk = same(ev.first, [row.ht_home, row.ht_away]);
      bad.length = 0; reg = fin; note = `provider half scores disagree with its final; final verified by goal events; second-half field not used${htOk ? '' : '; half-time not verified'}`;
      if (!htOk) { row.ht_home = null; row.ht_away = null; }
    } else if (ev && extra && halves && same(ev.reg, halves) && same([halves[0] + ev.et[0], halves[1] + ev.et[1]], fin) && eth == null && eta == null) {
      bad.length = 0; note = 'extra-time score from goal events (provider extra-time fields missing); regulation from the halves';
    } else bad.push(ev ? 'goal events do not confirm the final' : 'no goal events to check the final');
  }
  return {...row, home_score: h, away_score: a, reg_home: reg[0], reg_away: reg[1], ot_periods: extra ? 1 : 0,
    state: bad.length ? 'quarantined' : 'ok', reason: bad.join('; ') || note || (extra && !halves ? 'extra time: regulation score not provided' : null)};
}

/** An NBA game record -> normalised row: regulation = Q1..Q4; overtime separately; quarters must reconcile with the final. */
export function nbaGame(g) {
  const st = String(g.status_state ?? '').toLowerCase(), home = g.home_team?.id ?? g.home_team_id, away = g.visitor_team?.id ?? g.visitor_team_id;
  const row = {league: 'nba', ext_id: g.id, season: int(g.season), starts_at: Date.parse(g.datetime ?? g.date) || null, status: st || null, home_team_id: int(home), away_team_id: int(away),
    home_score: null, away_score: null, ht_home: null, ht_away: null, reg_home: null, reg_away: null, ot_periods: null, postseason: g.postseason == null ? null : Number(Boolean(g.postseason)), state: 'not-final', reason: null};
  if (g.postponed) return {...row, state: 'void', reason: 'postponed'};
  if (st !== 'final') return row;
  const h = int(g.home_team_score), a = int(g.visitor_team_score), q = side => [1, 2, 3, 4].map(i => int(g[`${side}_q${i}`])), ot = side => [1, 2, 3].map(i => int(g[`${side}_ot${i}`]));
  const hq = q('home'), aq = q('visitor'), hot = ot('home'), aot = ot('visitor'), bad = [];
  const sum = xs => xs.reduce((n, x) => n + x, 0), otPlayed = hot.filter(x => x != null).length, period = int(g.period);
  if (h == null || a == null) bad.push('final score missing');
  if (hq.some(x => x == null) || aq.some(x => x == null)) bad.push('quarter scores missing');
  if (period != null && period > 7) bad.push('more overtime periods than the provider reports');
  if (!bad.length && (sum(hq) + sum(hot.filter(x => x != null)) !== h || sum(aq) + sum(aot.filter(x => x != null)) !== a)) bad.push('quarter and overtime scores do not add up to the final');
  if (!bad.length && otPlayed === 0 && sum(hq) === sum(aq)) bad.push('level after regulation but no overtime recorded');
  const ok = !bad.length;
  return {...row, home_score: h, away_score: a, ht_home: ok ? hq[0] + hq[1] : null, ht_away: ok ? aq[0] + aq[1] : null, reg_home: ok ? sum(hq) : null, reg_away: ok ? sum(aq) : null,
    ot_periods: ok ? otPlayed : null, state: ok ? 'ok' : 'quarantined', reason: bad.join('; ') || null};
}

const FOOTBALL_FIELDS = {shots: 'shots', shots_on_target: 'shots_on_target', corners: 'corners', yellow_cards: 'yellow_cards', red_cards: 'red_cards', fouls: 'fouls'};

/** Validate the two team-statistics rows of one football match against its normalised match row. */
export function footballTeamStats(match, rows) {
  const out = [];
  for (const r of rows) {
    const x = {league: match?.league ?? r.league, match_id: r.match_id, team_id: r.team_id, side: null, xg: num(r.expected_goals), possession: num(r.possession_pct), state: 'ok', reason: null};
    for (const [k, f] of Object.entries(FOOTBALL_FIELDS)) x[k] = int(r[f]);
    const bad = [];
    if (!match) bad.push('match not in the normalised match list');
    else if (match.state !== 'ok') bad.push(`match ${match.state}`);
    else x.side = r.team_id === match.home_team_id ? 'home' : r.team_id === match.away_team_id ? 'away' : null;
    if (match?.state === 'ok' && !x.side) bad.push('team not in this match');
    for (const k of [...Object.keys(FOOTBALL_FIELDS), 'xg', 'possession']) if (x[k] != null && x[k] < 0) bad.push(`${k} negative`);
    if (x.shots != null && x.shots_on_target != null && x.shots_on_target > x.shots) bad.push('shots on target above shots');
    if (x.xg != null && x.xg > 10) bad.push('xG implausible');
    if (x.yellow_cards != null && x.yellow_cards > 12 || x.red_cards != null && x.red_cards > 5) bad.push('card count implausible');
    out.push({...x, state: bad.length ? 'quarantined' : 'ok', reason: bad.join('; ') || null, raw_id: r.raw_id});
  }
  const ok = out.filter(x => x.state === 'ok');
  if (ok.length === 2) {
    const [p, q] = ok;
    if (p.side === q.side) for (const x of ok) { x.state = 'quarantined'; x.reason = 'both rows claim the same side'; }
    else if (p.possession != null && q.possession != null && Math.abs(p.possession + q.possession - 100) > 3) for (const x of ok) { x.state = 'quarantined'; x.reason = 'possession does not sum to 100'; }
  } else if (ok.length === 1 && out.length === 1) { ok[0].state = 'incomplete'; ok[0].reason = 'only one team reported'; }
  return out;
}

/** NBA team box from player rows (deduplicated by stat id); complete only if the players' points equal the team's score. */
export function nbaTeamBox(game, players) {
  const by = new Map();
  for (const p of players) {
    const t = p.team?.id; if (t == null) continue; const b = by.get(t) ?? {league: 'nba', match_id: game?.ext_id ?? p.game?.id, team_id: t, pts: 0, fga: 0, fgm: 0, fg3a: 0, fta: 0, oreb: 0, dreb: 0, tov: 0, players: 0, raw_id: p.raw_id, missing: 0};
    for (const k of ['pts', 'fga', 'fgm', 'fg3a', 'fta', 'oreb', 'dreb']) { const v = int(p[k]); if (v == null) b.missing++; else b[k] += v; }
    const tov = int(p.turnover); if (tov == null) b.missing++; else b.tov += tov;
    b.players++; by.set(t, b);
  }
  return [...by.values()].map(({missing, ...b}) => {
    const side = game ? (b.team_id === game.home_team_id ? 'home' : b.team_id === game.away_team_id ? 'away' : null) : null, score = side === 'home' ? game.home_score : side === 'away' ? game.away_score : null;
    const reason = !game ? 'game not in the normalised game list' : game.state !== 'ok' ? `game ${game.state}` : !side ? 'team not in this game' : missing ? 'player rows with missing fields' : b.pts !== score ? `player points ${b.pts} do not equal team score ${score}` : null;
    return {...b, side, shots: null, shots_on_target: null, corners: null, yellow_cards: null, red_cards: null, fouls: null, xg: null, possession: null, state: reason ? (game?.state === 'ok' && side && b.pts < score ? 'incomplete' : 'quarantined') : 'ok', reason};
  });
}

async function* rawRows(s, where, params) {
  let after = '';
  for (;;) {
    const ids = await s.all(`SELECT id, path, fetched_at FROM bdl_raw WHERE status=200 AND id>? AND (${where}) ORDER BY id LIMIT 200`, after, ...params);
    if (!ids.length) return;
    for (const r of ids) { const raw = await readRaw(s, r.id); let body; try { body = JSON.parse(raw.body); } catch { body = null; } yield {id: r.id, path: r.path, fetchedAt: Number(r.fetched_at), data: Array.isArray(body?.data) ? body.data : []}; }
    after = ids.at(-1).id;
  }
}

const KEYS = {bdl_matches: ['league', 'ext_id'], bdl_team_stats: ['league', 'match_id', 'team_id']};
// Unchanged rows are not rewritten (2026-12-09): every pass used to rewrite ~30,000 rows, and that write load coincided with
// the hourly forecasting run missing its deadline (2026-12-08 20:00 and 21:00 UTC). normalized_at is therefore the time a
// row's content last changed.
async function put(s, table, row) {
  const keys = Object.keys(row), pk = KEYS[table], cols = keys.filter(k => !pk.includes(k)), cmp = cols.filter(k => k !== 'normalized_at');
  await s.run(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')}) ON CONFLICT(${pk.join(',')}) DO UPDATE SET ${cols.map(k => `${k}=excluded.${k}`).join(',')} WHERE ${cmp.map(k => `${table}.${k} IS DISTINCT FROM excluded.${k}`).join(' OR ')}`, ...Object.values(row));
}
export class NormalizeDeadline extends Error { constructor() { super('normalisation stopped at its deadline; unfinished, resumed by the next pass'); this.name = 'NormalizeDeadline'; } }

const latest = (map, key, value, fetchedAt) => { const cur = map.get(key); if (!cur || fetchedAt >= cur.fetchedAt) map.set(key, {...value, fetchedAt}); };

/** Normalise everything stored so far. Returns per-league counts; also saved in bdl_normalize_runs.
 *  stopAt (epoch ms): throws NormalizeDeadline at that time (writes are idempotent, so a partial pass is safe and is
 *  recorded as unfinished by the caller, never as completed work). */
export async function normalizeBdl(s, {stopAt = Infinity} = {}) {
  const now = s.now(), matches = new Map(), events = new Map(), evAt = new Map(), check = () => { if (Date.now() >= stopAt) throw new NormalizeDeadline(); };
  // Goal events per match (latest response per match wins), for the field-level score check above.
  for await (const r of rawRows(s, "path LIKE '%/match_events'", [])) {
    check();
    const league = leagueOf(r.path), by = new Map();
    for (const e of r.data) { const k = `${league}:${e.match_id}`; (by.get(k) ?? by.set(k, []).get(k)).push(e); }
    for (const [k, list] of by) if (!evAt.has(k) || r.fetchedAt >= evAt.get(k)) { events.set(k, list); evAt.set(k, r.fetchedAt); }
  }
  for await (const r of rawRows(s, "path LIKE '%/matches' OR path='/v1/games'", [])) {
    check();
    const league = leagueOf(r.path);
    for (const m of r.data) { const row = league === 'nba' ? nbaGame(m) : footballMatch(league, m, events.get(`${league}:${m.id}`)); latest(matches, `${league}:${m.id}`, {...row, raw_id: r.id}, r.fetchedAt); }
  }
  const stats = new Map(), players = new Map();
  for await (const r of rawRows(s, "path LIKE '%/team_match_stats' OR path='/v1/stats'", [])) {
    check();
    const league = leagueOf(r.path);
    for (const x of r.data) {
      if (league === 'nba') { if (x.game?.id == null || x.id == null) continue;
        // Only the fields nbaTeamBox reads are kept (memory: about 40,000 player rows on a 0.5 GiB worker).
        latest(players, x.id, {game: {id: x.game.id}, team: {id: x.team?.id}, pts: x.pts, fga: x.fga, fgm: x.fgm, fg3a: x.fg3a, fta: x.fta, oreb: x.oreb, dreb: x.dreb, turnover: x.turnover, raw_id: r.id}, r.fetchedAt);
        // A game missing from the game list is known from the player rows' embedded game record.
        if (!matches.has(`nba:${x.game.id}`)) latest(matches, `nba:${x.game.id}`, {...nbaGame({...x.game, home_team_id: x.game.home_team_id, visitor_team_id: x.game.visitor_team_id}), raw_id: r.id}, r.fetchedAt - 1);
      } else latest(stats, `${league}:${x.match_id}:${x.team_id}`, {...x, league, raw_id: r.id}, r.fetchedAt);
    }
  }
  const counts = {};
  const c = (league, k) => { const o = counts[league] ??= {}; o[k] = (o[k] ?? 0) + 1; };
  for (const m of matches.values()) { check(); const {fetchedAt, ...row} = m; await put(s, 'bdl_matches', {...row, normalized_at: now}); c(row.league, `matches:${row.state}`); }
  const byMatch = new Map();
  for (const x of stats.values()) { const k = `${x.league}:${x.match_id}`; (byMatch.get(k) ?? byMatch.set(k, []).get(k)).push(x); }
  for (const [k, rows] of byMatch) { check(); for (const row of footballTeamStats(matches.get(k), rows)) { await put(s, 'bdl_team_stats', {...row, pts: null, fga: null, fgm: null, fg3a: null, fta: null, oreb: null, dreb: null, tov: null, players: null, normalized_at: now}); c(row.league, `teamStats:${row.state}`); } }
  const byGame = new Map();
  for (const p of players.values()) (byGame.get(p.game.id) ?? byGame.set(p.game.id, []).get(p.game.id)).push(p);
  for (const [id, rows] of byGame) { check(); for (const row of nbaTeamBox(matches.get(`nba:${id}`), rows)) { await put(s, 'bdl_team_stats', {...row, normalized_at: now}); c('nba', `teamStats:${row.state}`); } }
  const requests = await s.all('SELECT path, COUNT(*) n FROM bdl_requests WHERE status=200 GROUP BY path');
  for (const r of requests) { const o = counts[leagueOf(r.path)] ??= {}; o.requests = (o.requests ?? 0) + Number(r.n); }
  for (const o of Object.values(counts)) { const valid = (o['matches:ok'] ?? 0) + (o['teamStats:ok'] ?? 0); o.validatedRecords = valid; o.validatedPerRequest = o.requests ? Math.round(valid / o.requests * 10) / 10 : null; }
  const payload = {version: NORMALIZE_VERSION, at: now, byLeague: counts, note: 'Validated = matches with a verified final score plus team-statistics rows that pass every check. Requests = successful provider responses to date.'};
  await s.upsert('bdl_normalize_runs', {id: `${NORMALIZE_VERSION}:${now}`, version: NORMALIZE_VERSION, at: now, payload: JSON.stringify(payload)});
  return payload;
}
