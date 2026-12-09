// Basketball stage and views: sync (BALLDONTLIE), daily chronological evaluation, immutable pre-game predictions
// (created before tip-off) and grading after finals. Nothing here uses demonstration data.
import {loadSelectionPolicy, mostLikelyBasketball, SELECTION_POLICY, SelectionPolicyUnavailable} from '../football/selection-policy.mjs';
import {availabilityFacts} from '../football/gemini-intelligence.mjs';
import {syncBasketball, bdlState} from './balldontlie.mjs';
import {replay, features, fitCalibration, predict, evaluate, MODEL, DRIFT_MODEL, marginDrift, driftPredict, HCA_MODEL, fitHca, hcaPredict} from './model.mjs';
import {digest} from '../football/digest.mjs';
import {basketballMarkets, settleBasketball, selectBasketball, leagueTotalLine, basketballMarketEvaluation, BB_MARKETS} from './markets.mjs';
import {matchdayRange} from '../football/matchday.mjs';
// Public readers never show a shadow candidate (profile, drift or fitted-home-advantage models).
const SHADOW = "p.model_version NOT LIKE 'profile-%' AND p.model_version NOT IN ('bball-drift-1','bball-hca-1')";
// A game is re-forecast after a verified final of either team (production and shadow alike), so the next forecast
// consumes the newest result. Earlier rows stay as immutable history; every reader uses the latest row recorded before
// tip-off (alias p). A published selection is never re-chosen: a refresh carries it forward unchanged.
export const LATEST = "NOT EXISTS (SELECT 1 FROM basketball_predictions q WHERE q.game_id=p.game_id AND q.model_version=p.model_version AND q.created_at>p.created_at AND q.created_at<q.starts_at)";
/** Was a verified final of either team learned (immutable profile ledger time) after `since` and before this game? */
export async function learnedSince(s, g, since) {
  return !!(await s.one("SELECT 1 x FROM profile_updates WHERE sport='basketball' AND family='score' AND state='applied' AND applied_at>? AND kickoff_at<? AND (json_extract(payload,'$.home') IN (?,?) OR json_extract(payload,'$.away') IN (?,?)) LIMIT 1",
    since, g.startsAt, g.home.id, g.away.id, g.home.id, g.away.id));
}
const latestRow = (s, gameId, model) => s.one('SELECT id,created_at,payload FROM basketball_predictions WHERE game_id=? AND model_version=? ORDER BY created_at DESC LIMIT 1', gameId, model);
/** Grade of one prediction against a verified final (winner and totals include overtime). */
function gradeOf(p, g) {
  const y = g.homeScore > g.awayScore ? 1 : 0, ph = p.winner.home;
  const h1 = g.quarters?.home?.[1] != null && g.quarters?.away?.[1] != null ? g.quarters.home[0] + g.quarters.home[1] + g.quarters.away[0] + g.quarters.away[1] : null;
  return {final: {home: g.homeScore, away: g.awayScore}, winnerCorrect: (ph >= 0.5) === (y === 1), brier: (ph - y) ** 2, logLoss: -Math.log(Math.max(1e-12, y ? ph : 1 - ph)),
    marginError: g.homeScore - g.awayScore - p.margin.expected, totalError: g.homeScore + g.awayScore - p.total.expected, firstHalfTotalError: h1 != null && p.firstHalf ? h1 - p.firstHalf.total.expected : null, source: 'BALLDONTLIE final',
    overtime: Math.max(0, (g.period ?? 4) - 4), selection: p.selection?.pick ? {...p.selection.pick, result: settleBasketball(p.selection.pick, g)} : null};
}
/**
 * Settle every ungraded prediction whose game has a verified final (INSERT OR IGNORE: repeated runs never duplicate),
 * and re-grade when the provider later corrects a final: the earlier grade is kept in `revisions` (audit trail) and
 * settled_at moves, so the next report lists it as a correction. Cheap enough for the live worker.
 */
export async function gradeBasketballFinals(s) {
  const now = s.now(); let graded = 0;
  for (const r of await s.all("SELECT p.id,p.game_id,p.payload,g.payload game FROM basketball_predictions p JOIN basketball_games g ON g.id=p.game_id LEFT JOIN basketball_grades x ON x.prediction_id=p.id WHERE x.prediction_id IS NULL AND g.status='FT'")) {
    const p = JSON.parse(r.payload), g = JSON.parse(r.game); if (!Number.isInteger(g.homeScore)) continue;
    await s.run('INSERT OR IGNORE INTO basketball_grades(prediction_id,game_id,settled_at,payload) VALUES(?,?,?,?)', r.id, r.game_id, now, JSON.stringify(gradeOf(p, g))); graded++;
  }
  for (const r of await s.all("SELECT p.id,p.payload,g.payload game,x.payload grade,x.settled_at FROM basketball_predictions p JOIN basketball_games g ON g.id=p.game_id JOIN basketball_grades x ON x.prediction_id=p.id WHERE g.status='FT' AND g.updated_at>x.settled_at")) {
    const p = JSON.parse(r.payload), g = JSON.parse(r.game), old = JSON.parse(r.grade); if (!Number.isInteger(g.homeScore)) continue;
    if (old.final?.home === g.homeScore && old.final?.away === g.awayScore && (old.overtime ?? 0) === Math.max(0, (g.period ?? 4) - 4)) continue;
    const {revisions = [], ...prev} = old, next = {...gradeOf(p, g), revisions: [...revisions, {supersededAt: now, settledAt: Number(r.settled_at), final: prev.final, overtime: prev.overtime, winnerCorrect: prev.winnerCorrect, selection: prev.selection}]};
    await s.run('UPDATE basketball_grades SET settled_at=?,payload=? WHERE prediction_id=?', now, JSON.stringify(next), r.id); graded++;
  }
  return graded;
}

export async function loadGames(s, where = '1=1', ...args) {
  return (await s.all(`SELECT payload FROM basketball_games WHERE ${where} ORDER BY starts_at,id`, ...args)).map(r => JSON.parse(r.payload));
}

/** Calibration for published predictions: fitted on all completed seasons before the current one; refreshed daily. */
async function calibration(s, games, now) {
  const c = (await s.cache('bball:calibration:2'))?.data; if (c && now - c.at < 864e5) return c.cal;
  const current = Math.max(...games.map(g => g.season)), rows = [];
  replay(games.filter(g => g.season < current), (st, g) => { if (g.status === 'FT' && Number.isInteger(g.homeScore)) rows.push({f: features(st, g), game: g}); });
  const cal = fitCalibration(rows); await s.putCache('bball:calibration:2', {at: now, cal}, 7 * 864e5); return cal;
}

export async function basketballStage(service) {
  const s = service.store, now = s.now(), out = {sync: null, predictions: 0, graded: 0};
  out.sync = await syncBasketball(service, {historyPages: Number(service.env?.BALLDONTLIE_HISTORY_PAGES) || 2});
  const games = await loadGames(s);
  if (!games.length) return {outcome: 'success', ...out, state: out.sync.state ?? 'empty'};
  // Learn from new finals first, so the forecasts recorded below already follow the newest verified results.
  try { out.profiles = (await (await import('../football/team-profiles.mjs')).processProfiles(service, {sports: ['basketball'], limit: 1500, deadline: s.now() + 20000})).basketball; } catch (e) { out.profileError = String(e.message).slice(0, 160); }
  const ev = (await s.cache('bball:evaluation'))?.data;
  let evaluation = ev?.result;
  if (!ev || now - ev.at > 864e5 || !evaluation?.coherent) { evaluation = evaluate(games.filter(g => g.status === 'FT')); await s.putCache('bball:evaluation', {at: now, result: evaluation}, 7 * 864e5); }
  // Win-probability mode chosen by the chronological evaluation (results before now only).
  const mode = evaluation?.coherent?.choice ?? 'probability';
  const cal = await calibration(s, games, now);
  // Market qualification (chronological replay of the current season), refreshed daily.
  let mq = (await s.cache('bball:markets:1'))?.data;
  if (!mq || now - mq.at > 864e5) { mq = {at: now, result: await basketballMarketEvaluation(games.filter(g => g.status === 'FT'))}; await s.putCache('bball:markets:1', mq, 7 * 864e5); }
  const sd = cal ? {marginSd: cal.marginSd, totalSd: cal.totalSd, teamSd: cal.coherent?.teamSd ?? cal.teamSd} : null, line = leagueTotalLine(games.filter(g => g.status === 'FT' && g.startsAt < now && Number.isInteger(g.homeScore)).map(g => g.homeScore + g.awayScore));
  const state = replay(games.filter(g => g.status === 'FT' && g.startsAt < now));
  // The selection is frozen into the prediction, so an unreadable policy record means no production prediction this run
  // (retried next run), never one frozen under an assumed policy. Shadows and grading below carry no selection.
  let policy = null;
  try { policy = await loadSelectionPolicy(s); policy.at(now); } catch (e) { if (!(e instanceof SelectionPolicyUnavailable)) throw e; policy = null; out.selectionPolicyError = String(e.message).slice(0, 200); }
  for (const g of policy ? games.filter(x => x.status === 'NS' && x.startsAt > now && x.startsAt < now + 2 * 864e5) : []) {
    const prev = await latestRow(s, g.id, MODEL);
    if (prev && !(await learnedSince(s, g, Number(prev.created_at)))) continue;
    const p = predict(features(state, g), cal, mode); if (p.state !== 'ok') { if (!prev) await s.putCache(`bball:abstain:${g.id}`, {at: now, reason: p.reason}, 4 * 864e5); continue; }
    // Markets and the selection are fixed when the prediction is recorded (before tip-off) and never re-chosen later.
    if (sd && line) { const markets = basketballMarkets(p, sd, {total: line}, {home: g.home.name, away: g.away.name}); p.markets = {version: BB_MARKETS, lines: {total: line}, items: markets}; p.selection = policy.at(now)?.basketball === SELECTION_POLICY.basketball ? mostLikelyBasketball(markets) : selectBasketball(markets, mq?.result); }
    if (prev) { const pp = JSON.parse(prev.payload); p.selection = pp.selection; p.revision = {supersedes: prev.id, reason: 'New verified result for a team in this game', selectionFixedAt: pp.revision?.selectionFixedAt ?? Number(prev.created_at)}; out.refreshed = (out.refreshed ?? 0) + 1; }
    await s.run('INSERT OR IGNORE INTO basketball_predictions(id,game_id,model_version,created_at,starts_at,payload) VALUES(?,?,?,?,?,?)', await digest([g.id, MODEL, now]), g.id, MODEL, now, g.startsAt, JSON.stringify(p)); out.predictions++;
  }
  // Pre-registered shadow bball-drift-1 (model.mjs): saved beside bball-elo-2 for the same games, never shown.
  try {
    const drift = marginDrift(games.filter(g => g.status === 'FT' && g.startsAt < now), cal, mode);
    for (const g of games.filter(x => x.status === 'NS' && x.startsAt > now && x.startsAt < now + 2 * 864e5)) {
      const prev = await latestRow(s, g.id, DRIFT_MODEL); if (prev && !(await learnedSince(s, g, Number(prev.created_at)))) continue;
      const p = driftPredict(predict(features(state, g), cal, mode), cal, drift); if (!p) continue; if (prev) p.revision = {supersedes: prev.id, reason: 'New verified result for a team in this game'};
      await s.run('INSERT OR IGNORE INTO basketball_predictions(id,game_id,model_version,created_at,starts_at,payload) VALUES(?,?,?,?,?,?)', await digest([g.id, DRIFT_MODEL, now]), g.id, DRIFT_MODEL, now, g.startsAt, JSON.stringify(p)); out.driftShadow = (out.driftShadow ?? 0) + 1;
    }
  } catch (e) { out.driftError = String(e.message).slice(0, 160); }
  // Pre-registered shadow bball-hca-1 (model.mjs): home advantage fitted on completed seasons, saved beside bball-elo-2.
  try {
    let h = (await s.cache('bball:hca:1'))?.data;
    if (!h || now - h.at > 864e5) { const current = Math.max(...games.map(g => g.season)), rows = []; replay(games.filter(g => g.season < current), (st, g) => { if (g.status === 'FT' && Number.isInteger(g.homeScore)) rows.push({f: features(st, g), game: g}); }); h = {at: now, hca: fitHca(rows)}; await s.putCache('bball:hca:1', h, 7 * 864e5); }
    for (const g of games.filter(x => x.status === 'NS' && x.startsAt > now && x.startsAt < now + 2 * 864e5)) {
      const prev = await latestRow(s, g.id, HCA_MODEL); if (prev && !(await learnedSince(s, g, Number(prev.created_at)))) continue;
      const f = features(state, g), p = hcaPredict(predict(f, cal, mode), f, cal, h.hca, mode); if (!p) continue; if (prev) p.revision = {supersedes: prev.id, reason: 'New verified result for a team in this game'};
      await s.run('INSERT OR IGNORE INTO basketball_predictions(id,game_id,model_version,created_at,starts_at,payload) VALUES(?,?,?,?,?,?)', await digest([g.id, HCA_MODEL, now]), g.id, HCA_MODEL, now, g.startsAt, JSON.stringify(p)); out.hcaShadow = (out.hcaShadow ?? 0) + 1;
    }
  } catch (e) { out.hcaError = String(e.message).slice(0, 160); }
  out.graded = await gradeBasketballFinals(s);
  // Team profiles learn from every new final, then a shadow prediction (never shown) is recorded per upcoming game.
  try {
    const tp = await import('../football/team-profiles.mjs');
    for (const g of games.filter(x => x.status === 'NS' && x.startsAt > now && x.startsAt < now + 2 * 864e5)) {
      const prev = await latestRow(s, g.id, tp.PROFILE_SHADOW.basketball);
      if (prev && !(await learnedSince(s, g, Number(prev.created_at)))) continue;
      const p = await tp.basketballProfileShadow(s, g); if (!p) continue; if (prev) p.revision = {supersedes: prev.id, reason: 'New verified result for a team in this game'};
      await s.run('INSERT OR IGNORE INTO basketball_predictions(id,game_id,model_version,created_at,starts_at,payload) VALUES(?,?,?,?,?,?)', await digest([g.id, tp.PROFILE_SHADOW.basketball, now]), g.id, tp.PROFILE_SHADOW.basketball, now, g.startsAt, JSON.stringify(p)); out.shadowPredictions = (out.shadowPredictions ?? 0) + 1;
    }
  } catch (e) { out.profileError = String(e.message).slice(0, 160); }
  out.analysis = await explainBasketball(service).catch(e => ({error: String(e.message).slice(0, 120)}));
  return {outcome: out.selectionPolicyError ? 'degraded' : 'success', ...out};
}

/** Gemini (no grounding) analysis of upcoming NBA games from recorded facts and cited research; bounded per run. */
export async function explainBasketball(service, {limit = 4} = {}) {
  const {geminiState, explainFacts, GEMINI_ITEM_RESERVE_MS} = await import('../football/gemini-intelligence.mjs'), {recordBasketballSnapshot} = await import('./shadow.mjs');
  const s = service.store, now = s.now(), st = geminiState(service.env); if (!st.enabled) return {state: 'disabled'};
  const out = {processed: 0, ok: 0, rejected: 0};
  for (const r of await s.all(`SELECT p.game_id,p.created_at,p.payload,g.payload game FROM basketball_predictions p JOIN basketball_games g ON g.id=p.game_id WHERE p.model_version=? AND ${LATEST} AND g.status='NS' AND g.starts_at>? AND g.starts_at<? ORDER BY g.starts_at`, MODEL, now, now + 2 * 864e5)) {
    if (out.processed >= limit || (service.runDeadline && s.now() > service.runDeadline - GEMINI_ITEM_RESERVE_MS)) break;
    const research = (await s.cache(`research:${r.game_id}`))?.data ?? null, prior = (await s.cache(`ai-explain:${r.game_id}`))?.data;
    if (prior && (prior.researchAt ?? null) === (research?.verifiedAt ?? null)) continue;
    const g = JSON.parse(r.game), p = JSON.parse(r.payload), facts = basketballFacts(g, p, research, await basketballGame(service, g.id));
    out.processed++;
    const res = await explainFacts(service, facts, 'basketball');
    if (res.state === 'ok') { out.ok++; await s.putCache(`ai-explain:${g.id}`, {gameId: g.id, researchAt: research?.verifiedAt ?? null, model: st.model, createdAt: s.now(), points: res.points, caveat: res.caveat, factors: res.factors, verdict: res.verdict, lean: res.lean, modelFavourite: res.modelFavourite, facts}, 4 * 864e5);
      try { await recordBasketballSnapshot(service, g, research, {factors: res.factors}); } catch { out.shadowErrors = (out.shadowErrors ?? 0) + 1; } }
    else if (res.state === 'rejected') out.rejected++;
  }
  return out;
}

export function basketballFacts(g, p, research, ctx) {
  const facts = [], add = (id, label, value) => { if (value != null && value !== '') facts.push({id, label, value}); };
  add('home', 'Home team', g.home.name); add('away', 'Away team', g.away.name);
  add('p_home', `Model probability ${g.home.name} win (%)`, Math.round(p.winner.home * 100)); add('p_away', `Model probability ${g.away.name} win (%)`, Math.round(p.winner.away * 100));
  add('margin', `Model expected margin (${g.home.abbreviation} minus ${g.away.abbreviation})`, Number(p.margin.expected.toFixed(1))); add('total', 'Model expected total points', Math.round(p.total.expected));
  for (const side of ['home', 'away']) { const f = ctx?.form?.[side] ?? []; add(`${side}_last5_wins`, `${g[side].name} wins in last ${f.length} recorded games`, f.length ? f.filter(x => x.for > x.against).length : null); add(`${side}_back_to_back`, `${g[side].name} on a back-to-back`, p.context?.backToBack?.[side] ? 'yes' : 'no'); }
  if (ctx?.homeRecord) add('home_record', `${g.home.name} home record this season`, `${ctx.homeRecord.w}-${ctx.homeRecord.l}`);
  if (ctx?.awayRecord) add('away_record', `${g.away.name} away record this season`, `${ctx.awayRecord.w}-${ctx.awayRecord.l}`);
  for (const side of ['home', 'away']) availabilityFacts(add, research, side, g[side].name);   // unknown stays unknown, never zero
  return facts;
}

/** Public view: live, next 48 h (with predictions), recent results, standings from results, evaluation, freshness. */
export async function basketballView(service) {
  const s = service.store, now = s.now(), st = bdlState(service.env);
  const games = await loadGames(s, 'starts_at>? AND starts_at<?', now - 2 * 864e5, now + 2 * 864e5);
  const preds = new Map((await s.all(`SELECT game_id,created_at,payload FROM basketball_predictions p WHERE starts_at>? AND ${SHADOW} ORDER BY CASE WHEN model_version=? THEN 1 ELSE 0 END, created_at`, now - 2 * 864e5, MODEL)).map(r => [r.game_id, {...JSON.parse(r.payload), createdAt: Number(r.created_at)}]));
  const withPred = g => ({...g, prediction: preds.get(g.id) ?? null});
  const season = (await s.one("SELECT MAX(season) n FROM basketball_games WHERE status='FT' AND postseason=0"))?.n;
  const table = new Map();
  for (const r of season != null ? await s.all("SELECT home_team_id h,away_team_id a,home_score hs,away_score aws FROM basketball_games WHERE season=? AND status='FT' AND postseason=0", season) : []) {
    for (const [id, win] of [[r.h, r.hs > r.aws], [r.a, r.aws > r.hs]]) { const t = table.get(id) ?? {w: 0, l: 0}; if (win) t.w++; else t.l++; table.set(id, t); }
  }
  const teams = new Map((await s.all('SELECT id,name,abbreviation,conference FROM basketball_teams')).map(t => [t.id, t]));
  const standings = ['East', 'West'].map(conf => ({conference: conf, rows: [...table.entries()].filter(([id]) => teams.get(id)?.conference === conf).map(([id, t]) => ({id, name: teams.get(id)?.name, abbreviation: teams.get(id)?.abbreviation, ...t, pct: t.w / Math.max(1, t.w + t.l)})).sort((a, b) => b.pct - a.pct || b.w - a.w)}));
  const evaluation = (await s.cache('bball:evaluation'))?.data ?? null, sync = (await s.cache('bball:last-sync'))?.data ?? null, live = (await s.cache('bball:live-status'))?.data ?? null;
  return {league: 'NBA', source: 'BALLDONTLIE', configured: st.enabled, reason: st.reason ?? null, season: season ?? null, lastSync: sync?.at ?? null, liveCheckedAt: live?.at ?? null,
    live: games.filter(g => ['LIVE', 'HT'].includes(g.status)).map(withPred), upcoming: games.filter(g => g.status === 'NS' && g.startsAt > now).map(withPred),
    recent: games.filter(g => g.status === 'FT').sort((a, b) => b.startsAt - a.startsAt).slice(0, 20).map(withPred), standings: season != null ? standings : [],
    evaluation: evaluation?.result ?? null, historicalGames: Number((await s.one("SELECT COUNT(*) n FROM basketball_games WHERE status='FT'")).n),
    note: 'NBA data from BALLDONTLIE (not official league data). Standings are computed from recorded results.'};
}

export async function basketballGame(service, id) {
  const s = service.store, row = await s.one('SELECT payload FROM basketball_games WHERE id=?', id); if (!row) return {unavailable: true};
  const g = JSON.parse(row.payload);
  const form = async teamId => (await loadGames(s, "status='FT' AND starts_at<? AND (home_team_id=? OR away_team_id=?)", g.startsAt, teamId, teamId)).slice(-5).reverse().map(x => ({id: x.id, startsAt: x.startsAt, opponent: x.home.id === teamId ? x.away.name : x.home.name, home: x.home.id === teamId, for: x.home.id === teamId ? x.homeScore : x.awayScore, against: x.home.id === teamId ? x.awayScore : x.homeScore}));
  const h2h = (await loadGames(s, "status='FT' AND starts_at<? AND ((home_team_id=? AND away_team_id=?) OR (home_team_id=? AND away_team_id=?))", g.startsAt, g.home.id, g.away.id, g.away.id, g.home.id)).slice(-5).reverse();
  const venue = async (teamId, home) => { const r = await s.one(`SELECT SUM(CASE WHEN ${home ? 'home_score>away_score' : 'away_score>home_score'} THEN 1 ELSE 0 END) w, COUNT(*) n FROM basketball_games WHERE status='FT' AND season=? AND postseason=0 AND ${home ? 'home_team_id' : 'away_team_id'}=? AND starts_at<?`, g.season, teamId, g.startsAt); return {w: Number(r?.w ?? 0), l: Number(r?.n ?? 0) - Number(r?.w ?? 0)}; };
  const pred = await s.one(`SELECT id,created_at,payload FROM basketball_predictions p WHERE game_id=? AND ${SHADOW} ORDER BY CASE WHEN model_version=? THEN 0 ELSE 1 END, created_at DESC LIMIT 1`, id, MODEL), grade = pred ? await s.one('SELECT payload FROM basketball_grades WHERE prediction_id=?', pred.id) : null;
  const research = (await s.cache(`research:${id}`))?.data ?? null, ai = (await s.cache(`ai-explain:${id}`))?.data ?? null;
  return {research, aiExplanation: ai, game: g, prediction: pred ? {...JSON.parse(pred.payload), createdAt: Number(pred.created_at)} : null, grade: grade ? JSON.parse(grade.payload) : null,
    form: {home: await form(g.home.id), away: await form(g.away.id)}, headToHead: h2h, homeRecord: await venue(g.home.id, true), awayRecord: await venue(g.away.id, false), at: s.now()};
}

/**
 * Homepage day view: every NBA game in the selected range (same date and timezone rules as football), with the
 * prediction and the selection recorded before tip-off, its settlement, live score/period/clock and freshness.
 * Read-only and indexed; no provider calls and no model work in the request path.
 */
export async function basketballDay(service, params) {
  const s = service.store, now = s.now(), range = matchdayRange(params, now), q = (params.get('q') ?? '').toLowerCase(), status = params.get('status') ?? '';
  const rows = await s.all('SELECT payload FROM basketball_games WHERE starts_at>=? AND starts_at<? ORDER BY starts_at,id', range.start, range.end);
  const games = rows.map(r => JSON.parse(r.payload)).filter(g => (!q || `${g.home.name} ${g.away.name}`.toLowerCase().includes(q)) && (!status || (status === 'live' ? ['LIVE', 'HT'].includes(g.status) : g.status === status)));
  const ids = games.map(g => g.id), preds = new Map(), grades = new Map(), abstain = new Map();
  if (ids.length) {
    const marks = ids.map(() => '?').join(',');
    for (const r of await s.all(`SELECT p.id,p.game_id,p.created_at,p.payload FROM basketball_predictions p WHERE p.game_id IN (${marks}) AND p.model_version=? ORDER BY p.created_at DESC`, ...ids, MODEL)) if (!preds.has(r.game_id)) preds.set(r.game_id, {id: r.id, createdAt: Number(r.created_at), ...JSON.parse(r.payload)});
    for (const r of await s.all(`SELECT x.game_id,x.payload FROM basketball_grades x JOIN basketball_predictions p ON p.id=x.prediction_id WHERE x.game_id IN (${marks}) AND p.model_version=? AND ${LATEST}`, ...ids, MODEL)) grades.set(r.game_id, JSON.parse(r.payload));
    for (const id of ids) if (!preds.has(id)) { const a = await s.cache(`bball:abstain:${id}`); if (a) abstain.set(id, a.data); }
  }
  const live = (await s.cache('bball:live-status'))?.data ?? null, sync = (await s.cache('bball:last-sync'))?.data ?? null, mq = (await s.cache('bball:markets:1'))?.data?.result ?? null;
  const counts = {games: games.length, upcoming: 0, live: 0, finished: 0, forecastBeforeTipoff: 0, qualifying: 0, notQualifying: 0, insufficientEvidence: 0, awaitingForecast: 0, notForecast: 0};
  const out = games.map(g => {
    const p = preds.get(g.id), gr = grades.get(g.id), phase = g.status === 'FT' ? 'finished' : ['LIVE', 'HT'].includes(g.status) ? 'live' : 'upcoming';
    counts[phase]++;
    if (p) { counts.forecastBeforeTipoff++; if (p.selection?.state === 'qualifying') counts.qualifying++; else counts.notQualifying++; }
    else if (phase === 'upcoming') { if (abstain.has(g.id)) counts.insufficientEvidence++; else counts.awaitingForecast++; }
    else counts.notForecast++;
    return {id: g.id, startsAt: g.startsAt, status: g.status, phase, period: g.period ?? null, clock: g.clock ?? null, label: g.label ?? null, postseason: Boolean(g.postseason),
      home: {id: g.home.id, name: g.home.name, abbreviation: g.home.abbreviation}, away: {id: g.away.id, name: g.away.name, abbreviation: g.away.abbreviation},
      homeScore: g.homeScore ?? null, awayScore: g.awayScore ?? null, overtime: Math.max(0, (g.period ?? 4) - 4), observedAt: g.observedAt ?? null,
      prediction: p ? {createdAt: p.createdAt, home: p.winner.home, margin: p.margin.expected, total: p.total.expected, selection: p.selection ?? null, markets: p.markets ?? null} : null,
      result: gr ? {winnerCorrect: gr.winnerCorrect, selection: gr.selection ?? null} : null,
      limitation: p ? null : phase === 'upcoming' ? (abstain.get(g.id)?.reason ?? 'Forecasts are recorded up to 48 hours before tip-off') : 'No forecast was recorded before tip-off'};
  });
  return {sport: 'basketball', league: 'NBA', range, games: out, counts, qualifiedMarkets: mq?.qualified ?? [], liveCheckedAt: live?.at ?? null, lastSync: sync?.at ?? null, providerPollSeconds: 60,
    note: 'Winner and totals include overtime. Selections are recorded before tip-off and never re-chosen afterwards.'};
}
