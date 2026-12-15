// Daily results digest: generated only from saved, published records and verified settlements (never from AI recall).
//
// Counting policy 'primary-pick-v1' (fixed before any result is known, never chosen retrospectively):
//   per canonical match, the primary market of the FIRST recommendation list published before kickoff that contains
//   the match; its selection-rule version is recorded. Additional markets, live snapshots and basketball are reported
//   separately and never added to the per-match primary counts.
//   Hit rate = correct / (correct + incorrect); pushes and voids are excluded from that denominator but shown, as are
//   pending, unresolved (conflict) and excluded (unverified kickoff time) records.
//   'Correct'/'incorrect' describe predictions, not stakes, winnings or returns.
import {coverageFunnel} from './coverage.mjs';
import {marketEvidence, shadowPolicyEvaluation} from './market-evidence.mjs';
import {firstGoalEvaluation} from './first-goal.mjs';
import {prospectiveLearning} from './learning.mjs';
import {profileReport} from './team-profiles.mjs';
import {privateCompetitions} from './identity-migration.mjs';
import {matchdayRange} from './matchday.mjs';
import {pickLabel} from './pick-label.mjs';
import {matchState} from './match-state.mjs';
import {possibleDuplicate} from './recommendations.mjs';
import {settleFootballPick} from './settlement.mjs';
import {missReview} from './miss-review.mjs';
import {shownFootball, shownBasketball} from './shown-summary.mjs';
import {primaryModel} from './goal-calibration.mjs';
import {improvementPipeline} from './improvement-pipeline.mjs';
import {formatChance} from '../chance.mjs';

export const DIGEST_POLICY = 'primary-pick-v1';
export const DIGEST_ZONE = 'America/New_York';
/** Local send hour: 00:00 (midnight) in DIGEST_ZONE, reporting the previous local calendar day (was 08:00 until 2026-12-04). */
export const DIGEST_HOUR = 0;
const DAY = 86400000;
const OUTCOME = {win: 'correct', loss: 'incorrect', push: 'push', void: 'void', excluded: 'excluded', pending: 'pending', unresolved: 'unresolved', 'half-win': 'correct', 'half-loss': 'incorrect'};

/** Previous calendar day in a zone, and whether local HH:00 has been reached today (named zone: daylight-saving aware). */
export function digestSchedule(now, zone = DIGEST_ZONE, hour = DIGEST_HOUR) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'}).formatToParts(new Date(now)).map(p => [p.type, p.value]));
  const today = `${parts.year}-${parts.month}-${parts.day}`, prev = new Date(Date.parse(today) - DAY).toISOString().slice(0, 10);
  return {today, reportDate: prev, localHour: Number(parts.hour), due: Number(parts.hour) >= hour};
}

const fixtureRows = async (s, ids) => { const out = new Map(); for (let i = 0; i < ids.length; i += 300) { const c = ids.slice(i, i + 300); for (const r of await s.all(`SELECT f.id,f.payload,i.canonical_id FROM fixtures f LEFT JOIN fixture_identities i ON i.fixture_id=f.id WHERE f.id IN (${c.map(() => '?').join(',')})`, ...c)) out.set(r.id, {...JSON.parse(r.payload), canonicalId: r.canonical_id ?? r.id}); } return out; };

/** stat-features-1 vs production: distinct canonical matches with both forecasts from the same capture, by status. */
export async function statPairStatus(s) {
  const now = s.now(), rows = await s.all("SELECT COALESCE(i.canonical_id,p.fixture_id) cid,f.status,f.starts_at,(SELECT 1 FROM analysis_grades g WHERE g.id=p.id) gp,(SELECT 1 FROM analysis_grades h WHERE h.id=q.id) gq,(SELECT a.state FROM analysis_grade_audit a WHERE a.forecast_id=p.id ORDER BY a.recorded_at DESC LIMIT 1) ast FROM analysis_forecasts p JOIN analysis_forecasts q ON q.fixture_id=p.fixture_id AND q.as_of=p.as_of AND q.model_version='stat-features-1' JOIN fixtures f ON f.id=p.fixture_id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id WHERE p.model_version='poisson-temporal-1' AND p.as_of<p.kickoff_at");
  const rank = {'graded-both': 5, 'awaiting-grading': 4, 'awaiting-verified-result': 3, 'in-progress': 2, upcoming: 1}, by = new Map();
  for (const r of rows) {
    const st = r.gp && r.gq ? 'graded-both' : ['void', 'withheld'].includes(r.ast) ? `excluded (${r.ast})` : Number(r.starts_at) > now ? 'upcoming' : ['FT', 'FINISHED'].includes(r.status) ? 'awaiting-grading' : Number(r.starts_at) > now - 4 * 3600000 ? 'in-progress' : 'awaiting-verified-result';
    const prev = by.get(r.cid); if (!prev || (rank[st] ?? 0) > (rank[prev] ?? 0)) by.set(r.cid, st);
  }
  return {distinctPairs: by.size, required: 300, byStatus: [...by.values()].reduce((a, k) => (a[k] = (a[k] ?? 0) + 1, a), {})};
}

/** Current canonical identity per fixture id (identity links made after publication are honoured). */
export async function currentCanonical(s, ids) {
  const out = new Map(), list = [...new Set(ids.filter(Boolean))];
  for (let i = 0; i < list.length; i += 300) { const c = list.slice(i, i + 300); for (const r of await s.all(`SELECT fixture_id,canonical_id FROM fixture_identities WHERE fixture_id IN (${c.map(() => '?').join(',')})`, ...c)) out.set(r.fixture_id, r.canonical_id); }
  return out;
}

/** Primary picks for matches kicking off in [start, end): first pre-kickoff publication per canonical match. */
export async function primaryPicks(s, start, end) {
  const lists = await s.all('SELECT id,published_at,rule_version,payload FROM recommendation_lists WHERE published_at>=? AND published_at<? ORDER BY published_at', start - 3 * DAY, end);
  const first = new Map(), cand = [];
  for (const l of lists) for (const p of JSON.parse(l.payload).selection ?? []) {
    // Experimental picks (unvalidated market or unverified kickoff) are graded but reported separately, not as primary picks.
    if (!(p.kickoff >= start && p.kickoff < end) || Number(l.published_at) >= p.kickoff || !p.recommendation?.primary || p.experimental) continue;
    cand.push({...p, listId: l.id, publishedAt: Number(l.published_at), ruleVersion: p.recommendation.ruleVersion ?? l.rule_version});
  }
  // First pre-kickoff publication per CURRENT canonical match (identity links made after publication are honoured).
  const canon = await currentCanonical(s, cand.map(p => p.fixtureId));
  for (const p of cand) { const key = canon.get(p.fixtureId) ?? p.canonicalId ?? p.fixtureId; if (!first.has(key)) first.set(key, p); }
  const fx = await fixtureRows(s, [...first.values()].map(p => p.fixtureId)), picks = [...first.values()];
  // Merged only by canonical identity (above). Possible duplicates are flagged for identity review, never merged.
  for (const p of picks) { const f = fx.get(p.fixtureId); const q = f && picks.find(x => x !== p && fx.get(x.fixtureId) && possibleDuplicate(fx.get(x.fixtureId), f)); if (q) p.possibleDuplicateOf = q.fixtureId; }
  for (const p of picks) {
    const g = await s.one('SELECT recorded_at,payload FROM recommendation_grades WHERE list_id=? AND fixture_id=? ORDER BY recorded_at DESC,rowid DESC LIMIT 1', p.listId, p.fixtureId);
    const grade = g ? JSON.parse(g.payload) : null, f = fx.get(p.fixtureId);
    const conflict = grade?.reason?.startsWith('Conflicting');
    p.fixture = f; p.settlement = conflict ? 'unresolved' : OUTCOME[grade?.settlement ?? 'pending'] ?? 'pending'; p.settledAt = g ? Number(g.recorded_at) : null; p.score = grade?.homeScore != null ? `${grade.homeScore}-${grade.awayScore}` : null; p.reason = grade?.reason ?? 'Awaiting a verified result';
  }
  return picks;
}

const tally = rows => { const t = {correct: 0, incorrect: 0, push: 0, void: 0, pending: 0, unresolved: 0, excluded: 0}; for (const r of rows) t[r.settlement] = (t[r.settlement] ?? 0) + 1; const decisive = t.correct + t.incorrect; return {...t, decisive, hitRate: decisive ? t.correct / decisive : null}; };
const marketKey = o => o.market === 'total' ? `goals ${o.selection} ${o.line}` : o.market === 'double-chance' ? 'double chance' : o.market === 'btts' ? 'both teams to score' : 'match result';

/** Evidence-based monitoring labels (not betting advice): needs decisive >= 20 to judge at all. */
function judge(rows) {
  const t = tally(rows), dec = rows.filter(r => ['correct', 'incorrect'].includes(r.settlement));
  const meanP = dec.length ? dec.reduce((n, r) => n + r.recommendation.primary.probabilities.win, 0) / dec.length : null;
  if (t.decisive < 20) return {...t, meanStatedProbability: meanP, status: 'insufficient evidence'};
  const se = Math.sqrt(meanP * (1 - meanP) / t.decisive), gap = t.hitRate - meanP;
  return {...t, meanStatedProbability: meanP, calibrationGap: gap, status: gap < -2 * se ? 'investigate: below stated probability' : t.decisive >= 50 && Math.abs(gap) <= 2 * se ? 'consistent with stated probabilities' : 'inconclusive'};
}

/** Production model quality on comparable cohorts: last 7 days vs the 28 days before (per match, latest pre-kickoff). */
async function modelTrend(s, end) {
  const cohort = async (from, to, model) => {
    const rows = await s.all('SELECT p.fixture_id,p.as_of,p.payload,g.outcome,i.canonical_id FROM analysis_forecasts p JOIN analysis_grades g ON g.id=p.id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id WHERE p.model_version=? AND p.kickoff_at>=? AND p.kickoff_at<? ORDER BY p.as_of', model, from, to);
    const last = new Map(); for (const r of rows) last.set(r.canonical_id ?? r.fixture_id, r);
    let n = 0, hit = 0, ll = 0, ll2 = 0; for (const r of last.values()) { const p = JSON.parse(r.payload).probabilities, o = Number(r.outcome); if (!p) continue; n++; hit += p.indexOf(Math.max(...p)) === o; const x = -Math.log(Math.max(1e-12, p[o])); ll += x; ll2 += x * x; }
    const mean = n ? ll / n : null; return {matches: n, accuracy: n ? hit / n : null, logLoss: mean, logLossSE: n > 1 ? Math.sqrt(Math.max(0, ll2 / n - mean * mean) / n) : null};
  };
  const recent = await cohort(end - 7 * DAY, end, 'poisson-temporal-1'), prior = await cohort(end - 35 * DAY, end - 7 * DAY, 'poisson-temporal-1'), candidate = await cohort(end - 7 * DAY, end, 'dc-candidate-1');
  let verdict = 'No improvement demonstrated.';
  if (recent.matches >= 50 && prior.matches >= 50) { const d = recent.logLoss - prior.logLoss, se = Math.hypot(recent.logLossSE, prior.logLossSE); verdict = d < -2 * se ? `Log loss improved by ${(-d).toFixed(3)} (more than 2 standard errors).` : d > 2 * se ? `Log loss deteriorated by ${d.toFixed(3)} (more than 2 standard errors).` : 'Difference within uncertainty: no improvement demonstrated.'; }
  else verdict = 'Too few graded matches in one cohort to compare: no improvement demonstrated.';
  // Prospective paired comparison of the frozen shadow candidate with production on the SAME graded matches
  // (latest pre-kickoff forecast of each per canonical match), against its pre-registered rule.
  // Pairs come from the SAME capture (same record and as_of), so both models saw identical evidence; the latest such
  // pre-kickoff capture per canonical match is used. Matches graded for only one model are counted, not dropped silently.
  const caps = new Map(), seenBy = {production: new Set(), candidate: new Set()};
  for (const r of await s.all("SELECT p.fixture_id,p.model_version,p.as_of,p.payload,g.outcome,i.canonical_id c FROM analysis_forecasts p JOIN analysis_grades g ON g.id=p.id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id WHERE p.model_version IN ('poisson-temporal-1','stat-features-1') AND p.as_of<p.kickoff_at ORDER BY p.as_of")) {
    const k = r.c ?? r.fixture_id, key = `${r.fixture_id}|${r.as_of}`; (r.model_version === 'stat-features-1' ? seenBy.candidate : seenBy.production).add(k);
    const m = caps.get(key) ?? {k, at: Number(r.as_of)}; m[r.model_version] = {p: JSON.parse(r.payload).probabilities, o: Number(r.outcome)}; caps.set(key, m); }
  const paired = new Map(); for (const m of caps.values()) if (m['poisson-temporal-1']?.p && m['stat-features-1']?.p && !(paired.get(m.k)?.at > m.at)) paired.set(m.k, m);
  const both = [...paired.values()];
  const onlyProduction = [...seenBy.production].filter(k => !paired.has(k)).length, onlyCandidate = [...seenBy.candidate].filter(k => !paired.has(k)).length;
  const lossOf = (p, o) => -Math.log(Math.max(1e-12, p[o])), brierOf = (p, o) => p.reduce((n, x, i) => n + (x - (i === o ? 1 : 0)) ** 2, 0);
  let stat = {model: 'stat-features-1', pairedMatches: both.length, onlyProduction, onlyCandidate, required: 300, decision: `Not promoted: ${both.length} of 300 paired graded matches so far.`};
  if (both.length >= 30) {
    const d = both.map(m => lossOf(m['stat-features-1'].p, m['stat-features-1'].o) - lossOf(m['poisson-temporal-1'].p, m['poisson-temporal-1'].o)), mean = d.reduce((a, b) => a + b, 0) / d.length, means = []; let seed = 23; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    for (let b = 0; b < 1000; b++) { let t = 0; for (let i = 0; i < d.length; i++) t += d[Math.floor(rnd() * d.length)]; means.push(t / d.length); } means.sort((a, b) => a - b);
    const bc = both.reduce((n, m) => n + brierOf(m['stat-features-1'].p, m['stat-features-1'].o), 0) / both.length, bp = both.reduce((n, m) => n + brierOf(m['poisson-temporal-1'].p, m['poisson-temporal-1'].o), 0) / both.length;
    const hit = k => both.filter(m => m[k].p.indexOf(Math.max(...m[k].p)) === m[k].o).length / both.length;
    const pass = both.length >= 300 && means[974] < 0 && bc < bp;
    stat = {...stat, logLossDelta: mean, ci95: [means[25], means[974]], brier: bc, productionBrier: bp, hitRate: hit('stat-features-1'), productionHitRate: hit('poisson-temporal-1'),
      decision: pass ? 'Meets the pre-registered prospective requirements: eligible for a promotion decision.' : both.length < 300 ? `Not promoted: ${both.length} of 300 paired graded matches so far.` : 'Not promoted: pre-registered requirements not met.'};
  }
  return {production: {recent7d: recent, prior28d: prior}, statCandidate: stat, candidate: {model: 'dc-candidate-1', recent7d: candidate, note: 'Shadow candidate; not promoted.'}, verdict};
}

/** Local calendar date (YYYY-MM-DD) of an instant in a named zone. */
export const localDate = (t, zone = DIGEST_ZONE) => new Intl.DateTimeFormat('en-CA', {timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date(t));

/**
 * Carry-over section: results settled or corrected after the previous report (`since` = its generation time) for
 * matches of the 14 days before this report's day, both sports. Each is compared with the latest stored report of the
 * match's own local day: a result that report already showed is not repeated (no double counting), a different final
 * outcome is labelled a correction, and a still-pending result is never listed. Read-only.
 */
export async function carryOver(s, range, since, zone, footballPicks = []) {
  if (!since) return [];
  // What earlier reports already said about each match: its own day's rows, then every later report's carry-over
  // items in order (latest stored version per day). A result is listed again only if it differs from that.
  const today = localDate(range.start, zone), from = localDate(range.start - 15 * DAY, zone), byDate = new Map(), out = [];
  for (const r of await s.all('SELECT report_date,version,payload FROM daily_reports WHERE timezone=? AND report_date>=? AND report_date<? ORDER BY report_date,version', zone, from, today)) byDate.set(r.report_date, JSON.parse(r.payload));
  const known = (sport, matchId, date) => {
    const own = byDate.get(date); let v = sport === 'football' ? (own?.rows ?? []).find(x => x.matchId === matchId)?.outcome : (x => x && (x.qualifying ? x.outcome : x.winnerOutcome))((own?.basketballRows ?? []).find(x => x.matchId === matchId));
    for (const [d, p] of [...byDate].filter(([d]) => d > date).sort(([a], [b]) => a.localeCompare(b))) for (const l of p.late ?? []) if (l.matchId === matchId && (l.sport ?? 'football') === sport) v = l.outcome;
    return v;
  };
  const add = async (sport, matchId, kickoff, item, outcome) => {
    if (!outcome || outcome === 'pending') return;
    const date = localDate(kickoff, zone), before = known(sport, matchId, date);
    if (before === outcome) return;
    out.push({sport, matchId, date, ...item, outcome, kind: before && before !== 'pending' ? 'correction' : 'settled', previously: before && before !== 'pending' ? before : null});
  };
  for (const p of footballPicks) if (p.settledAt && p.settledAt > since)
    await add('football', p.fixtureId, p.kickoff, {home: p.home, away: p.away, selection: pickLabel(p.recommendation.primary, p.fixture ?? {home: {name: p.home}, away: {name: p.away}}), final: p.score}, p.settlement);
  const bb = await s.all(`SELECT g.id,g.starts_at,g.status,g.payload game,p.payload pred,x.payload grade FROM basketball_games g
    JOIN basketball_predictions p ON p.game_id=g.id AND p.model_version='bball-elo-2' AND p.created_at<g.starts_at AND NOT EXISTS (SELECT 1 FROM basketball_predictions q WHERE q.game_id=p.game_id AND q.model_version=p.model_version AND q.created_at>p.created_at AND q.created_at<q.starts_at)
    JOIN basketball_grades x ON x.prediction_id=p.id WHERE g.starts_at>=? AND g.starts_at<? AND x.settled_at>? ORDER BY g.starts_at`, range.start - 14 * DAY, range.start, since).catch(() => []);
  for (const r of bb) {
    const g = JSON.parse(r.game), p = JSON.parse(r.pred), x = JSON.parse(r.grade), sel = p?.selection?.state === 'qualifying' ? p.selection.pick : null, ph = p?.winner?.home, ot = Math.max(0, (g.period ?? 4) - 4);
    const selection = sel ? sel.label : ph == null ? null : `Estimate: ${ph >= 0.5 ? g.home?.name : g.away?.name} to win`;
    const outcome = sel ? x?.selection?.result : x?.winnerCorrect == null ? null : x.winnerCorrect ? 'correct' : 'incorrect';
    await add('basketball', r.id, Number(r.starts_at), {home: g.home?.name, away: g.away?.name, selection, final: Number.isInteger(g.homeScore) && r.status === 'FT' ? `${g.homeScore}-${g.awayScore}${ot ? ` (${ot > 1 ? ot + 'OT' : 'OT'})` : ''}` : null}, outcome);
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.sport.localeCompare(b.sport));
}

/** Build the digest for one local calendar day (default: America/New_York). Read-only. */
export async function buildDigest(service, date, {zone = DIGEST_ZONE, since = null} = {}) {
  const s = service.store, now = s.now(), range = matchdayRange(new URLSearchParams({day: 'date', from: date, to: date, timezone: zone}), now);
  const picks = await primaryPicks(s, range.start, range.end);
  // Counted exactly like the homepage list: canonical matches once, private (unreviewed) competitions excluded, in the
  // report's stated timezone. A homepage opened in another timezone covers a different 24 h window.
  // Headline: what the site showed for each match, both sports (shown-summary.mjs). The overview counts below use the
  // SAME population (public competitions, current canonical identity, every status) so the sections reconcile.
  const shown = {football: await shownFootball(service, range), basketball: await shownBasketball(s, range)};
  // What went wrong and why, plus league/team goal patterns (30 days). Best effort: a failure never blocks the report.
  const review = await missReview(s, shown.football.rows ?? [], range).catch(error => ({error: error.message}));
  const distinct = shown.football.matches, hiddenMatches = shown.football.excludedPrivateCompetitions, forecastMatches = shown.football.withSavedForecast;
  const rows = picks.sort((a, b) => a.kickoff - b.kickoff).map(p => ({sport: 'football', league: p.fixture?.competition?.name ?? 'Unknown', home: p.home, away: p.away, kickoff: p.kickoff, selection: pickLabel(p.recommendation.primary, p.fixture ?? {home: {name: p.home}, away: {name: p.away}}), market: marketKey(p.recommendation.primary), probability: p.recommendation.primary.probabilities.win, publishedAt: p.publishedAt, ruleVersion: p.ruleVersion, modelVersion: p.modelVersion ?? null, final: p.score, outcome: p.settlement, matchId: p.fixtureId, reason: p.reason, status: p.fixture ? matchState(p.fixture, now).state : 'unknown'}));
  // Trailing 30 days for league and market analysis (same policy, settled records only).
  const trail = await primaryPicks(s, range.end - 30 * DAY, range.end);
  const group = key => { const m = new Map(); for (const p of trail) { const k = key(p); m.set(k, [...(m.get(k) ?? []), p]); } return [...m].map(([k, v]) => ({key: k, ...judge(v)})).sort((a, b) => b.decisive - a.decisive); };
  const leagues = group(p => p.fixture?.competition?.name ?? 'Unknown'), markets = group(p => marketKey(p.recommendation.primary));
  // Settlements recorded since the previous digest for matches from earlier days (late results and corrections).
  // Carry-over: football and NBA results settled or corrected since the previous report (never double counted).
  const late = await carryOver(s, range, since, zone, since ? await primaryPicks(s, range.start - 14 * DAY, range.start) : []);
  const bbGames = Number((await s.one("SELECT COUNT(*) n FROM basketball_games WHERE starts_at>=? AND starts_at<?", range.start, range.end))?.n ?? 0);
  const basketball = (await s.all('SELECT p.game_id,p.model_version,p.payload,g.payload grade FROM basketball_predictions p LEFT JOIN basketball_grades g ON g.prediction_id=p.id WHERE p.starts_at>=? AND p.starts_at<? AND p.model_version=? AND NOT EXISTS (SELECT 1 FROM basketball_predictions q WHERE q.game_id=p.game_id AND q.model_version=p.model_version AND q.created_at>p.created_at AND q.created_at<q.starts_at)', range.start, range.end, 'bball-elo-2')).map(r => { const g = r.grade ? JSON.parse(r.grade) : null; const p = JSON.parse(r.payload); return {model: r.model_version, outcome: g ? (g.winnerCorrect ? 'correct' : 'incorrect') : 'pending', brier: g?.brier ?? null, pick: p.selection?.state === 'qualifying' ? p.selection.pick : null, pickResult: g?.selection?.result ?? (p.selection?.state === 'qualifying' ? 'pending' : null)}; });
  // NBA, game by game: every game of the day (forecast or not), the forecast recorded before tip-off, the validated
  // selection or the reason it is an estimate only, and the verified result (winner and totals include overtime).
  const basketballRows = (await s.all(`SELECT g.id,g.starts_at,g.status,g.payload game,p.created_at,p.payload pred,x.payload grade FROM basketball_games g
    LEFT JOIN basketball_predictions p ON p.game_id=g.id AND p.model_version='bball-elo-2' AND p.created_at<g.starts_at AND NOT EXISTS (SELECT 1 FROM basketball_predictions q WHERE q.game_id=p.game_id AND q.model_version=p.model_version AND q.created_at>p.created_at AND q.created_at<q.starts_at) LEFT JOIN basketball_grades x ON x.prediction_id=p.id WHERE g.starts_at>=? AND g.starts_at<? ORDER BY g.starts_at`, range.start, range.end)).map(r => {
    const g = JSON.parse(r.game), p = r.pred ? JSON.parse(r.pred) : null, x = r.grade ? JSON.parse(r.grade) : null, ph = p?.winner?.home, fav = ph == null ? null : ph >= 0.5 ? 'home' : 'away', ot = Math.max(0, (g.period ?? 4) - 4);
    const sel = p?.selection?.state === 'qualifying' ? p.selection.pick : null;
    return {sport: 'basketball', league: 'NBA', matchId: r.id, home: g.home?.name, away: g.away?.name, kickoff: Number(r.starts_at), status: r.status, final: Number.isInteger(g.homeScore) && r.status === 'FT' ? `${g.homeScore}-${g.awayScore}${ot ? ` (${ot > 1 ? ot + 'OT' : 'OT'})` : ''}` : null,
      publishedAt: r.created_at ? Number(r.created_at) : null, modelVersion: p ? 'bball-elo-2' : null, estimate: fav ? {side: fav === 'home' ? g.home?.name : g.away?.name, probability: fav === 'home' ? ph : 1 - ph, total: p.total?.expected ?? null} : null,
      selection: sel ? sel.label : null, market: sel ? sel.key : null, probability: sel ? sel.probability : null, qualifying: Boolean(sel), limitation: p ? (sel ? null : p.selection?.reason ?? 'No validated market qualified') : 'No forecast recorded before tip-off',
      winnerOutcome: x ? (x.winnerCorrect ? 'correct' : 'incorrect') : p ? 'pending' : null, outcome: sel ? (x?.selection?.result ?? 'pending') : null};
  });
  // Experimental picks published for this day (graded, but not primary picks), the AI shadow experiment and operations.
  // Experimental picks: graded and shown with every outcome category, never folded into the primary record.
  const expCand = []; for (const l of await s.all('SELECT id,published_at,payload FROM recommendation_lists WHERE published_at>=? AND published_at<? ORDER BY published_at', range.start - 3 * DAY, range.end)) for (const p of JSON.parse(l.payload).selection ?? []) if (p.experimental && p.kickoff >= range.start && p.kickoff < range.end && Number(l.published_at) < p.kickoff) expCand.push({...p, listId: l.id, publishedAt: Number(l.published_at)});
  const expCanon = await currentCanonical(s, expCand.map(p => p.fixtureId)), exp = new Map(), expMerged = [];
  // Per CURRENT canonical match: the first pre-kickoff publication of a record with a verified kick-off (tracked), else
  // the first publication. Both facts are fixed before kick-off, so the choice never depends on the result (2026-12-04:
  // the date-only Sheffield v West Ham listing preceded the tracked one in the same list). Others are kept for audit.
  const mergedNote = (p, into) => { if (!expMerged.some(m => m.fixtureId === p.fixtureId)) expMerged.push({fixtureId: p.fixtureId, sameMatchAs: into.fixtureId, home: p.home, away: p.away, tracked: Boolean(p.tracked)}); };
  for (const p of expCand) { const k = expCanon.get(p.fixtureId) ?? p.canonicalId ?? p.fixtureId, cur = exp.get(k); if (!cur) exp.set(k, p); else if (cur.fixtureId !== p.fixtureId) { if (!cur.tracked && p.tracked) { exp.set(k, p); mergedNote(cur, p); } else mergedNote(p, cur); } }
  for (let i = expMerged.length - 1; i >= 0; i--) if ([...exp.values()].some(p => p.fixtureId === expMerged[i].fixtureId)) expMerged.splice(i, 1);
  const expRows = []; for (const p of exp.values()) { const g = await s.one('SELECT payload FROM recommendation_grades WHERE list_id=? AND fixture_id=? ORDER BY recorded_at DESC,rowid DESC LIMIT 1', p.listId, p.fixtureId), fxRow = g ? null : await s.one('SELECT payload FROM fixtures WHERE id=?', p.fixtureId), gp = g ? JSON.parse(g.payload) : fxRow ? {...settleFootballPick(p.recommendation.primary, JSON.parse(fxRow.payload), {tracked: p.tracked, scheduledKickoff: p.kickoff, savedAt: p.publishedAt}), computedAtReport: true} : null; expRows.push({settlement: gp?.reason?.startsWith('Conflicting') ? 'unresolved' : OUTCOME[gp?.settlement ?? 'pending'] ?? 'pending', home: p.home, away: p.away, kickoff: p.kickoff, publishedAt: p.publishedAt, selection: p.recommendation?.primary ? pickLabel(p.recommendation.primary, {home: {name: p.home}, away: {name: p.away}}) : null, market: p.recommendation?.primary ? marketKey(p.recommendation.primary) : null, probability: p.recommendation?.primary?.probabilities?.win ?? null, reason: gp?.settlement && !['win', 'loss', 'half-win', 'half-loss', 'pending'].includes(gp.settlement) ? `${p.experimental} · ${gp.reason}` : p.experimental, matchId: p.fixtureId, final: gp?.homeScore != null ? `${gp.homeScore}-${gp.awayScore}` : null}); }
  const experimentalPicks = exp.size, experimentalResults = tally(expRows);
  const ai = await s.all("SELECT provider, payload FROM ai_shadow_assessments").catch(() => []), aiCounts = {};
  for (const a of ai) { const p = JSON.parse(a.payload), k = `${a.provider} ${p.requestedModel ?? p.model}`; aiCounts[k] ??= {ok: 0, other: 0}; aiCounts[k][p.status === 'ok' ? 'ok' : 'other']++; }
  const aiExperiment = {packages: Number((await s.one('SELECT COUNT(*) n FROM ai_shadow_predictions').catch(() => ({n: 0})))?.n ?? 0), assessments: aiCounts, decision: 'Shadow only. No AI-assisted model has met the pre-registered promotion requirements; production probabilities are unchanged.'};
  // Live records still marked in play without a confirmed final: reconciliation retries 4 h - 30 days; older ones stay unresolved.
  const stuck = async (from, to) => Number((await s.one("SELECT COUNT(*) n FROM fixtures WHERE provider='livescore' AND status IN ('1H','2H','HT','ET','LIVE','P','BT') AND starts_at>=? AND starts_at<?", from, to).catch(() => ({n: 0})))?.n ?? 0);
  const operations = {liveWithoutFinalInWindow: await stuck(now - 30 * DAY, now - 4 * 3600000), liveWithoutFinalOlderUnresolved: await stuck(0, now - 30 * DAY), coverage: await coverageFunnel(s, range.start, range.end, {forecastKeys: new Set(shown.football.rows.filter(r => r.tracked).map(r => r.canonicalId)), models: [...new Set([await primaryModel(s), 'poisson-temporal-1'])], exclude: await privateCompetitions(s, (await s.all('SELECT DISTINCT competition_id FROM fixtures WHERE starts_at>=? AND starts_at<?', range.start, range.end)).map(r => r.competition_id)).catch(() => null)}).catch(() => null), statPairs: await statPairStatus(s).catch(() => null),
    liveHealth: {stuckOver4h: Number((await s.one("SELECT COUNT(*) n FROM fixtures WHERE status IN ('1H','2H','HT','ET','LIVE','IN_PLAY','P','BT') AND starts_at<? AND starts_at>?", now - 4 * 3600000, now - 30 * DAY).catch(() => ({n: null})))?.n ?? 0), note: 'Never resolved from elapsed time; only a provider final settles them.'}, watchdog: (await s.cache('watchdog:last'))?.data ?? null};
  // Experiments judged only on forecasts made after their freeze (prospective); market evidence over all forecasts.
  const research = {marketEvidence30d: await marketEvidence(s, range.end - 30 * DAY, range.end).catch(e => ({state: 'error', error: String(e.message).slice(0, 120)})),
    shadowSelection: await shadowPolicyEvaluation(s, range.end - 90 * DAY, range.end).catch(e => ({state: 'error', error: String(e.message).slice(0, 120)})),
    firstGoal: await firstGoalEvaluation(s, range.end - 90 * DAY, range.end).catch(e => ({state: 'error', error: String(e.message).slice(0, 120)})),
    profiles: await profileReport(s, since ?? range.start).catch(e => ({error: String(e.message).slice(0, 120)})),
    learning: await (async () => { const row = await s.one("SELECT payload,state FROM model_release_decisions WHERE id LIKE 'learning:%' ORDER BY created_at DESC LIMIT 1"); if (!row) return null; const r = JSON.parse(row.payload);
      return {candidate: r.candidate, createdAt: r.createdAt, examples: r.examples, newExamples: r.newExamples, weaknesses: r.weaknesses.filter(w => w.supported).map(w => ({hypothesis: w.hypothesis, n: w.n, estimate: w.estimate, ci95: w.ci95})), untested: r.weaknesses.filter(w => !w.supported && w.reason).map(w => w.hypothesis), params: r.params, heldOut: r.heldOut, ablations: r.ablations, prospective: await prospectiveLearning(s).catch(() => null)}; })().catch(() => null)};
  const identityReview = picks.filter(p => p.possibleDuplicateOf).map(p => ({matchId: p.fixtureId, possibleDuplicateOf: p.possibleDuplicateOf, home: p.home, away: p.away}));
  // Populations (stated in the report): headline and overview = shown-summary population; coverage funnel = same
  // competitions, every listed record grouped by canonical match; experimental and primary = published lists.
  const populations = {headline: `${shown.football.rule} / ${shown.basketball.rule}: every match listed for the day (public competitions, current canonical identity, every status), the estimate the site showed and its outcome under ${'football-settlement-2'}`, coverage: 'Same competitions and day and the same forecast set as the headline; listings grouped by canonical identity, so possible duplicate listings that are not identity-linked are counted separately here (the headline lists them but does not count them)', published: 'Picks from published recommendation lists (first pre-kickoff publication per current canonical match): qualifying = primary, otherwise experimental'};
  return {kind: 'daily-digest', policy: DIGEST_POLICY, shown, review, populations, experimentalMerged: expMerged, research, experimentalPicks, experimentalResults, aiExperiment, operations, identityReview, date, timezone: zone, cutoff: now, range: {start: range.start, end: range.end},
    overview: {privateExcluded: hiddenMatches, distinctMatches: distinct, matchesWithForecast: forecastMatches, matchesWithPrimaryPick: rows.length, abstentions: Math.max(0, forecastMatches - rows.length), missingForecasts: Math.max(0, distinct - forecastMatches), ...tally(picks)},
    rows, basketballRows, experimentalRows: expRows.map(({settlement, ...r}) => ({...r, outcome: settlement})), leagues, markets, late, basketball: {games: bbGames, predictions: basketball.length, ...tally(basketball.map(b => ({settlement: b.outcome}))), selections: {qualifying: basketball.filter(b => b.pick).length, ...tally(basketball.filter(b => b.pick).map(b => ({settlement: b.pickResult})))},
      note: 'NBA: winner forecasts and validated-market selections (winner and totals include overtime; integer lines push). Separate model, rules and evaluation from football.'},
    improvement: await modelTrend(s, range.end),
    pipeline: await improvementPipeline(s, {start: range.start, end: range.end}).catch(() => null),
    notes: ['Hit rate = correct / (correct + incorrect). Pushes and voids are excluded from the denominator; pending, unresolved and excluded records are listed separately.', 'Correct/incorrect describe predictions, not betting returns.', 'Monitoring labels need at least 20 decisive picks; they are not betting advice.']};
}

// The email bodies live in digest-email.mjs (rendering only; numbers come from the stored snapshot).
export {renderDigest} from './digest-email.mjs';

const cell = v => v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
/** CSV export of the primary-pick rows (one per match). */
export function digestCsv(d) {
  const cols = ['sport', 'league', 'home', 'away', 'kickoff', 'selection', 'market', 'probability', 'publishedAt', 'ruleVersion', 'modelVersion', 'final', 'outcome', 'qualifying', 'limitation', 'matchId', 'category'];
  const fmt = (k, v) => ['kickoff', 'publishedAt'].includes(k) && v ? new Date(v).toISOString() : k === 'probability' && v != null ? Number(v).toFixed(4) : v;
  const all = [...(d.rows ?? []).map(r => ({...r, qualifying: true, category: 'qualifying-pick'})),
    ...(d.shown?.football?.rows ?? []).filter(r => r.selection && r.card !== 'duplicate').map(r => ({...r, publishedAt: r.savedAt, qualifying: false, limitation: r.reason, category: `football-shown-${r.strength}`})),
    ...(d.experimentalRows ?? []).map(r => ({...r, sport: 'football', league: 'Experimental', qualifying: false, limitation: r.reason, category: 'experimental-pick'})),
    ...(d.basketballRows ?? []).map(r => ({...r, selection: r.selection ?? (r.estimate ? `Estimate: ${r.estimate.side} ${formatChance(r.estimate.probability)}` : null), probability: r.probability ?? r.estimate?.probability ?? null, outcome: r.outcome ?? r.winnerOutcome, category: 'nba-game'}))];
  return [cols.join(','), ...all.map(r => cols.map(c => cell(fmt(c, r[c]))).join(','))].join('\n') + '\n';
}
