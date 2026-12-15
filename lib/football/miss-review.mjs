// Learning from wrong estimates (report section "What we got wrong, and why", and league goal trends).
//
// For every estimate the site showed that turned out wrong, the questions a careful analyst would ask, answered only
// from stored evidence: how surprising the miss was, how far the goals were from what the model expected, whether
// either team's recent scoring disagreed with the model, and what data was missing at forecast time.
//
// Patterns are measured on ALL graded matches of the last 30 days, not only on misses: misses alone always look like
// "too few goals expected" or "favourite overrated" (selection bias). A team or league is listed only when the gap
// between expected and actual goals is clear of zero (95% interval) on enough matches. These are questions to test,
// never automatic model changes: a candidate adjustment still goes through held-out and prospective evaluation and an
// owner decision.

const DAY = 86400000;
const FINAL = ['FT', 'FINISHED', 'AET', 'PEN'];
export const MISS_REVIEW = Object.freeze({version: 'miss-review-1', model: 'poisson-temporal-2', windowDays: 30, leagueMin: 15, teamMin: 6, formGames: 6, formGap: 0.75, goalGap: 2});

const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const ci = (a, z = 1.96) => { const m = mean(a), sd = Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / Math.max(1, a.length - 1)), h = z * sd / Math.sqrt(Math.max(1, a.length)); return [m - h, m + h]; };
const r1 = x => Math.round(x * 10) / 10;
const odds = p => p >= 0.5 ? `about 1 in ${Math.max(2, Math.round(1 / (1 - p)))}` : null;
const parse = v => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

/** Latest pre-kickoff forecast per fixture for the public goals model, with its graded score (one row per match). */
async function gradedForecasts(s, since, until, model = MISS_REVIEW.model) {
  const rows = await s.all(`SELECT a.fixture_id, a.as_of, a.kickoff_at, json_extract(a.payload,'$.expectedGoals') xg, json_extract(g.payload,'$.homeScore') hs, json_extract(g.payload,'$.awayScore') aws, json_extract(g.payload,'$.status') st, json_extract(f.payload,'$.competition.name') league, json_extract(f.payload,'$.home.name') home, json_extract(f.payload,'$.away.name') away, f.home_team_id hid, f.away_team_id aid, COALESCE(i.canonical_id, a.fixture_id) match_key
    FROM analysis_forecasts a JOIN analysis_grades g ON g.id=a.id JOIN fixtures f ON f.id=a.fixture_id LEFT JOIN fixture_identities i ON i.fixture_id=a.fixture_id WHERE a.model_version=? AND a.kickoff_at>=? AND a.kickoff_at<?`, model, since, until);
  // One row per real match: provider copies of the same match share a canonical id.
  const best = new Map();
  for (const r of rows) { const cur = best.get(r.match_key); if (!cur || Number(r.as_of) > Number(cur.as_of)) best.set(r.match_key, r); }
  return [...best.values()].map(r => ({id: r.fixture_id, key: r.match_key, kickoff: Number(r.kickoff_at), xg: parse(r.xg), home: r.home, away: r.away, hid: r.hid, aid: r.aid, league: r.league ?? 'Unknown', hs: Number(r.hs), as: Number(r.aws), status: r.st}))
    .filter(r => Array.isArray(r.xg) && r.xg.length === 2 && r.xg.every(Number.isFinite) && FINAL.includes(r.status) && Number.isFinite(r.hs) && Number.isFinite(r.as));
}

/** Goals by league over the window: how many goals each league produces, and whether the model expects that many. */
export function leagueGoalTrends(matches, {min = MISS_REVIEW.leagueMin} = {}) {
  const by = new Map(); for (const m of matches) by.set(m.league, [...(by.get(m.league) ?? []), m]);
  return [...by].filter(([, l]) => l.length >= min).map(([league, l]) => {
    const diffs = l.map(m => m.hs + m.as - m.xg[0] - m.xg[1]), [lo, hi] = ci(diffs);
    return {league, matches: l.length, goalsPerMatch: r1(mean(l.map(m => m.hs + m.as))), expectedPerMatch: r1(mean(l.map(m => m.xg[0] + m.xg[1]))),
      over25: mean(l.map(m => +(m.hs + m.as > 2.5))), btts: mean(l.map(m => +(m.hs > 0 && m.as > 0))), gap: mean(diffs), gapCi: [lo, hi],
      model: lo > 0 ? 'more goals than the model expects' : hi < 0 ? 'fewer goals than the model expects' : 'in line with the model'};
  }).sort((a, b) => b.goalsPerMatch - a.goalsPerMatch);
}

/** Teams whose goals scored or conceded differ from the model's expectation over the window (99% interval clear of 0). */
export function teamPatterns(matches, {min = MISS_REVIEW.teamMin} = {}) {
  const by = new Map(), add = (name, league, scored, exp, conceded, expC) => { if (!name) return; const k = `${name}|${league}`; by.set(k, [...(by.get(k) ?? []), {scored, exp, conceded, expC}]); };
  for (const m of matches) { add(m.home, m.league, m.hs, m.xg[0], m.as, m.xg[1]); add(m.away, m.league, m.as, m.xg[1], m.hs, m.xg[0]); }
  const out = [];
  for (const [k, l] of by) {
    if (l.length < min) continue;
    const [team, league] = k.split('|');
    for (const [kind, d] of [['scoring', l.map(x => x.scored - x.exp)], ['conceding', l.map(x => x.conceded - x.expC)]]) {
      // 99% interval: hundreds of teams are tested, so 95% would flag dozens by chance alone.
      const [lo, hi] = ci(d, 2.576); if (lo <= 0 && hi >= 0) continue;
      out.push({team, league, kind, games: l.length, gap: mean(d), gapCi: [lo, hi],
        question: kind === 'scoring' ? `${team} scored ${r1(Math.abs(mean(d)))} goals a game ${mean(d) > 0 ? 'more' : 'fewer'} than we expected over ${l.length} games. Is our ${team} attack rating ${mean(d) > 0 ? 'too low' : 'too high'}?`
          : `${team} conceded ${r1(Math.abs(mean(d)))} goals a game ${mean(d) > 0 ? 'more' : 'fewer'} than we expected over ${l.length} games. Is our ${team} defence rating ${mean(d) > 0 ? 'too strong' : 'too weak'}?`});
    }
  }
  return out.sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap));
}

/** Recent scoring of one team before a kickoff, from recorded finals (any provider id the fixture used). */
async function recentForm(s, teamId, before, games = MISS_REVIEW.formGames) {
  if (!teamId) return null;
  // Indexed team columns (idx_football_fixture_home/away), not payload JSON: ~0.6 s per team before on production.
  const rows = await s.all(`SELECT home_score, away_score, home_team_id hid, starts_at FROM fixtures WHERE home_team_id=? AND starts_at<? AND starts_at>=? AND status IN ('FT','AET','PEN') AND home_score IS NOT NULL
    UNION ALL SELECT home_score, away_score, home_team_id hid, starts_at FROM fixtures WHERE away_team_id=? AND starts_at<? AND starts_at>=? AND status IN ('FT','AET','PEN') AND home_score IS NOT NULL ORDER BY starts_at DESC LIMIT ?`, teamId, before, before - 120 * DAY, teamId, before, before - 120 * DAY, games);
  if (rows.length < 3) return null;
  const f = rows.map(r => r.hid === teamId ? [Number(r.home_score), Number(r.away_score)] : [Number(r.away_score), Number(r.home_score)]);
  return {games: f.length, scored: mean(f.map(x => x[0])), conceded: mean(f.map(x => x[1]))};
}

/** The questions for one wrong estimate. `row` is a shown-summary football row; `fc` its graded forecast, if any. */
export function missQuestions(row, fc, form = {}) {
  const q = [], p = Number(row.probability), [hs, as] = String(row.final ?? '').split('-').map(Number);
  if (Number.isFinite(p) && p >= 0.5) q.push(`We gave this a ${Math.round(p * 100)}% chance, so a miss like this should happen ${odds(p)} times.${p >= 0.9 ? ' A rare upset; one alone proves nothing, but repeats would.' : ''}`);
  if (fc?.xg && Number.isFinite(hs) && Number.isFinite(as)) {
    const exp = fc.xg[0] + fc.xg[1], tot = hs + as;
    if (Math.abs(tot - exp) >= MISS_REVIEW.goalGap) q.push(`${tot} goals were scored; we expected about ${r1(exp)}. ${tot > exp ? `${hs - fc.xg[0] >= as - fc.xg[1] ? row.home : row.away} scored far more than expected` : 'The match was much tighter than expected'}.`);
    for (const [name, exp1, f] of [[row.home, fc.xg[0], form.home], [row.away, fc.xg[1], form.away]]) {
      if (!f) continue;
      if (f.scored - exp1 >= MISS_REVIEW.formGap) q.push(`${name} averaged ${r1(f.scored)} goals in their last ${f.games} games, but we expected ${r1(exp1)}. Is the model too slow to react to their recent form?`);
      if (exp1 - f.scored >= MISS_REVIEW.formGap) q.push(`${name} averaged only ${r1(f.scored)} goals in their last ${f.games} games, but we expected ${r1(exp1)}.`);
    }
  }
  if (row.strength === 'most-likely' && /to win|or draw/.test(row.selection ?? '')) q.push('The result went against the favourite.');
  if (fc?.missing?.length) q.push(`Data missing when the forecast was made: ${fc.missing.slice(0, 4).join(', ')}.`);
  if (!q.length) q.push('No clear cause in the stored evidence; counted towards the patterns below.');
  return q;
}

/** Report section data: misses of the day with their questions, plus league goal trends and team patterns (30 days). */
export async function missReview(s, shownFootballRows, range) {
  const since = range.end - MISS_REVIEW.windowDays * DAY, matches = await gradedForecasts(s, since, range.end);
  const byId = new Map(matches.flatMap(m => [[m.id, m], [m.key, m]]));
  const misses = [];
  for (const row of shownFootballRows.filter(r => r.outcome === 'incorrect' && r.card !== 'duplicate')) {
    const fc = byId.get(row.matchId) ?? byId.get(row.canonicalId) ?? null;
    const extra = fc ? await s.one("SELECT json_extract(payload,'$.missing') missing FROM analysis_forecasts WHERE fixture_id=? AND model_version=? AND as_of<? ORDER BY as_of DESC LIMIT 1", fc.id, MISS_REVIEW.model, fc.kickoff) : null;
    const form = fc ? {home: await recentForm(s, fc.hid, fc.kickoff), away: await recentForm(s, fc.aid, fc.kickoff)} : {};
    misses.push({league: row.league, home: row.home, away: row.away, final: row.final, selection: row.selection, probability: row.probability, matchId: row.matchId,
      questions: missQuestions(row, fc ? {...fc, missing: parse(extra?.missing) ?? []} : null, form)});
  }
  const leagues = leagueGoalTrends(matches), teams = teamPatterns(matches);
  return {version: MISS_REVIEW.version, model: MISS_REVIEW.model, windowDays: MISS_REVIEW.windowDays, matches: matches.length, misses,
    leagues: {highest: leagues.slice(0, 6), lowest: leagues.slice(-6).reverse(), offModel: leagues.filter(l => l.model !== 'in line with the model')},
    teams: teams.slice(0, 8), teamsFlagged: teams.length,
    note: `Patterns use every graded match of the last ${MISS_REVIEW.windowDays} days (${matches.length}), not only misses. They are questions to test, not changes: any adjustment is evaluated on held-out and new matches before it can be proposed.`};
}
