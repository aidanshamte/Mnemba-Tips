// Adaptive team profiles (football and basketball), learned after every verified result.
//
// Each verified final is processed once per (sport, canonical match, statistic family, rule version, result hash):
//   1. validate the final (status, integer scores, no conflicting duplicate record);
//   2. score the profile forecast made from the state BEFORE this result (prequential record; never re-fitted);
//   3. update both teams (opponent-adjusted) and the competition baseline with the documented bounded rule;
//   4. append an audit record: input evidence, previous state, updated state, rule version, observed and applied times;
//   5. mark both teams' upcoming fixtures for refreshed analysis.
// Duplicate deliveries hit the same id (INSERT OR IGNORE) and teach nothing twice. A corrected result has a new hash:
// the earlier record is marked superseded and every profile of that sport is rebuilt by replaying the active records
// in their original sequence, so the correction replaces the old contribution instead of adding another match.
// Corners and cards are a separate family: they update later when they arrive, and their absence never blocks goals.
//
// Profiles are an evaluated SHADOW model until the chronological evaluation (profileEvaluation) passes its
// pre-registered rule; they never change production probabilities by themselves. Rest, congestion and recent form are
// recorded as context (not used numerically) until a separately validated rule uses them.
import {digest} from './digest.mjs';
import {scoreDistribution} from './temporal.mjs';

export const PROFILE_RULES = Object.freeze({football: 'team-profile-football-1', basketball: 'team-profile-basketball-1'});
export const PROFILE_SHADOW = Object.freeze({football: 'profile-football-1', basketball: 'profile-basketball-1'});
export const PROFILE_GATE = 'Paired chronological comparison on the same matches: log loss 95% CI below 0 AND Brier not worse; then 300 prospective matches meeting the same rule before any reviewed promotion.';
export const profileMigration = [
  `CREATE TABLE IF NOT EXISTS team_profiles(sport TEXT NOT NULL,team_key TEXT NOT NULL,rule_version TEXT NOT NULL,state TEXT NOT NULL,matches INTEGER NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(sport,team_key,rule_version))`,
  `CREATE TABLE IF NOT EXISTS profile_updates(id TEXT PRIMARY KEY,sport TEXT NOT NULL,match_key TEXT NOT NULL,family TEXT NOT NULL,rule_version TEXT NOT NULL,seq INTEGER NOT NULL,kickoff_at INTEGER NOT NULL,observed_at INTEGER NOT NULL,applied_at INTEGER NOT NULL,result_hash TEXT NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_profile_updates_match ON profile_updates(sport,match_key,family,rule_version)`,
  `CREATE INDEX IF NOT EXISTS idx_profile_updates_applied ON profile_updates(sport,applied_at)`
];

const HOUR = 3600000, DAY = 24 * HOUR;
const clip = (x, a, b) => Math.min(b, Math.max(a, x)), r4 = x => Math.round(x * 1e4) / 1e4;
const ema = (old, v, a) => old == null ? v : old + a * (v - old);

// ---------- Football rule (team-profile-football-1) ----------
// lambda_home = muH(competition) * exp(att_home + con_away); lambda_away = muA * exp(att_away + con_home).
// Step eta = 1/(n + 8), floored at 1/25 (prior of 8 competition-average matches pools sparse teams; the floor keeps it
// adaptive); step = eta * (goals - lambda) / (lambda + 0.5), clipped to +/-0.3. The opponent's strength is inside
// lambda, so four goals against a weak defence move the profile less than four against a strong one.
export const FOOTBALL = {prior: 8, floor: 1 / 25, clip: 0.3, bound: 1.5, compAlpha: 0.02, formAlpha: 0.3, minMatches: 3};
const fbTeam = () => ({att: 0, con: 0, n: 0, form: {att: 0, con: 0}, corners: null, cards: null, last: []});
const fbComp = () => ({muH: 1.45, muA: 1.15, n: 0, corners: null, cards: null});
export function footballLambdas(h, a, c) {
  return [clip(c.muH * Math.exp(h.att + a.con), 0.1, 5), clip(c.muA * Math.exp(a.att + h.con), 0.1, 5)];
}
export function footballForecast(h, a, c) {
  const [lh, la] = footballLambdas(h, a, c), p = [0, 0, 0]; let over25 = 0, btts = 0;
  for (const x of scoreDistribution(lh, la)) { p[x.home > x.away ? 0 : x.home === x.away ? 1 : 2] += x.probability; if (x.home + x.away > 2) over25 += x.probability; if (x.home && x.away) btts += x.probability; }
  return {expectedGoals: [r4(lh), r4(la)], probabilities: p, over25, btts, sparse: Math.min(h.n, a.n) < FOOTBALL.minMatches};
}
export function footballUpdate(h, a, c, gh, ga, kickoff) {
  const [lh, la] = footballLambdas(h, a, c), step = (n, g, l) => clip(Math.max(1 / (n + FOOTBALL.prior), FOOTBALL.floor) * (g - l) / (l + 0.5), -FOOTBALL.clip, FOOTBALL.clip);
  const sh = step(h.n, gh, lh), sa = step(a.n, ga, la), b = x => clip(x, -FOOTBALL.bound, FOOTBALL.bound);
  const H = {...h, att: b(h.att + sh), con: b(h.con + step(h.n, ga, la)), n: h.n + 1, form: {att: ema(h.form.att, gh - lh, FOOTBALL.formAlpha), con: ema(h.form.con, ga - la, FOOTBALL.formAlpha)}, last: [...h.last, kickoff].slice(-5)};
  const A = {...a, att: b(a.att + sa), con: b(a.con + step(a.n, gh, lh)), n: a.n + 1, form: {att: ema(a.form.att, ga - la, FOOTBALL.formAlpha), con: ema(a.form.con, gh - lh, FOOTBALL.formAlpha)}, last: [...a.last, kickoff].slice(-5)};
  const ca = Math.max(FOOTBALL.compAlpha, 1 / (c.n + 1));
  const C = {...c, muH: c.n ? ema(c.muH, gh, ca) : (c.muH + gh) / 2, muA: c.n ? ema(c.muA, ga, ca) : (c.muA + ga) / 2, n: c.n + 1};
  for (const t of [H, A]) { t.att = r4(t.att); t.con = r4(t.con); t.form = {att: r4(t.form.att), con: r4(t.form.con)}; }
  C.muH = r4(C.muH); C.muA = r4(C.muA);
  return {H, A, C, lambdas: [r4(lh), r4(la)]};
}
// Corners / cards: per-team averages for and against, with their own counts (missing is not zero), pooled towards
// the competition average for the first matches. Not opponent-adjusted in this rule version.
function statUpdate(t, forV, against) {
  const s = t ?? {for: null, against: null, n: 0}, a = Math.max(0.1, 1 / (s.n + 1));
  return {for: r4(ema(s.for, forV, a)), against: r4(ema(s.against, against, a)), n: s.n + 1};
}

// ---------- Basketball rule (team-profile-basketball-1) ----------
// Points are normalised to 48 minutes (overtime removed from the rate) before updating. Expected home points per 48 =
// L + off_home + def_away + hca/2; the residual updates the scorer's offence and the opponent's defence with
// eta = 1/(n + 5), floored at 1/30. Winner probability includes overtime (it is the full-game result); full-game
// totals add the expected overtime points (probability of a tie after regulation x 2 x 5-minute scoring).
export const BASKETBALL = {prior: 5, floor: 1 / 30, leagueAlpha: 0.01, formAlpha: 0.3, minMatches: 3};
const bbTeam = () => ({off: 0, def: 0, n: 0, form: 0, last: []});
const bbLeague = () => ({L: 113, hca: 2.5, varM: 13.5 ** 2, varT: 18 ** 2, n: 0});
const Phi = z => 0.5 * (1 + Math.tanh(0.7978845608 * (z + 0.044715 * z ** 3)));
export function basketballForecast(h, a, L) {
  const eh = L.L + h.off + a.def + L.hca / 2, ea = L.L + a.off + h.def - L.hca / 2, mu = eh - ea, sdM = Math.sqrt(L.varM), sdT = Math.sqrt(L.varT);
  const tie = Math.exp(-0.5 * (mu / sdM) ** 2) / (sdM * Math.sqrt(2 * Math.PI)), otPts = tie * (eh + ea) * 5 / 48;
  return {homePts: eh + otPts / 2, awayPts: ea + otPts / 2, margin: mu, total: eh + ea + otPts, sdMargin: sdM, sdTotal: sdT, pHome: Phi(mu / sdM), pOvertime: tie, sparse: Math.min(h.n, a.n) < BASKETBALL.minMatches};
}
export function basketballUpdate(h, a, L, ph, pa, otPeriods, kickoff) {
  const f = 48 / (48 + 5 * otPeriods), yh = ph * f, ya = pa * f;
  const eh = L.L + h.off + a.def + L.hca / 2, ea = L.L + a.off + h.def - L.hca / 2, rh = yh - eh, ra = ya - ea, eta = n => Math.max(1 / (n + BASKETBALL.prior), BASKETBALL.floor);
  const H = {...h, off: r4(h.off + eta(h.n) * rh), def: r4(h.def + eta(h.n) * ra), n: h.n + 1, form: r4(ema(h.form, rh - ra, BASKETBALL.formAlpha)), last: [...h.last, kickoff].slice(-5)};
  const A = {...a, off: r4(a.off + eta(a.n) * ra), def: r4(a.def + eta(a.n) * rh), n: a.n + 1, form: r4(ema(a.form, ra - rh, BASKETBALL.formAlpha)), last: [...a.last, kickoff].slice(-5)};
  const la = Math.max(BASKETBALL.leagueAlpha, 1 / (L.n + 1)), mres = (yh - ya) - (eh - ea), tres = (yh + ya) - (eh + ea);
  const N = {L: r4(ema(L.L, (yh + ya) / 2, la)), hca: r4(ema(L.hca, yh - ya, la)), varM: r4(L.n < 30 ? L.varM : ema(L.varM, mres ** 2, la)), varT: r4(L.n < 30 ? L.varT : ema(L.varT, tres ** 2, la)), n: L.n + 1};
  return {H, A, N, expected: [r4(eh), r4(ea)]};
}

// ---------- Verified results (point-in-time, one per canonical match) ----------
async function teamCanon(s) { return new Map((await s.all('SELECT provider_id,canonical_id FROM entity_aliases')).map(r => [r.provider_id, r.canonical_id])); }

/** Verified football finals not yet processed (score family), oldest kickoff first. */
async function pendingFootball(s, {since, limit, rule}) {
  const rows = await s.all(`SELECT f.id,f.starts_at,f.updated_at,f.payload,COALESCE(i.canonical_id,f.id) mk FROM fixtures f LEFT JOIN fixture_identities i ON i.fixture_id=f.id
    WHERE f.status IN ('FT','FINISHED','AET','PEN') AND f.starts_at>=? AND f.starts_at<?
    AND NOT EXISTS (SELECT 1 FROM profile_updates u WHERE u.sport='football' AND u.match_key=COALESCE(i.canonical_id,f.id) AND u.family='score' AND u.state='applied' AND u.rule_version=?)
    ORDER BY f.starts_at,f.id LIMIT ?`, since, s.now() - 2 * HOUR, rule, limit * 2);
  const by = new Map(); for (const r of rows) (by.get(r.mk) ?? by.set(r.mk, []).get(r.mk)).push(r);
  return [...by.entries()].slice(0, limit);
}
function footballResult(list) {
  const finals = list.map(r => JSON.parse(r.payload)).map(f => {
    const sc = ['AET', 'PEN'].includes(f.status) ? f.regulationScore : {home: f.homeScore, away: f.awayScore};
    return {f, gh: sc?.home, ga: sc?.away};
  }).filter(x => Number.isInteger(x.gh) && Number.isInteger(x.ga) && !x.f.hasConflict);
  if (!finals.length) return {state: 'invalid', reason: 'No verified integer regulation score'};
  const distinct = new Set(finals.map(x => `${x.gh}-${x.ga}`));
  if (distinct.size > 1) return {state: 'conflict', reason: `Linked records disagree: ${[...distinct].join(' vs ')}`};
  const main = finals.find(x => x.f.corners || x.f.cards) ?? finals[0];
  return {state: 'ok', ...main, observedAt: Math.min(s0(list.map(r => Number(r.updated_at)))), corners: finals.find(x => x.f.corners)?.f.corners ?? null, cards: finals.find(x => x.f.cards)?.f.cards ?? null};
}
const s0 = xs => Math.min(...xs.filter(Number.isFinite));

// ---------- Profile storage and the audit ledger ----------
// Integrity rules (regression-tested in SQLite and against real PostgreSQL with concurrent workers):
//  * one writer at a time: processProfiles holds the 'profiles' lease, so the hourly stage, the live worker, retries and
//    other replicas never interleave read-modify-write cycles on the same profile;
//  * atomic: a result's profile states and its audit row are written in ONE transaction, so a crash can never leave a
//    profile updated without its audit row (a retry would otherwise teach the same result twice);
//  * an audit row that already exists and is applied is never applied again; a superseded row whose result reappears
//    (correction A -> B -> A) is re-activated instead of being silently ignored;
//  * corners and cards are separate families: each arrives, is corrected or is recorded missing independently, and a
//    'missing' marker is superseded as soon as the evidence arrives (it never blocks later evidence).
// Profiles are derived state: replaySport rebuilds them from the active audit rows (after corrections or a repair).
const LEDGER = 'INSERT OR IGNORE INTO profile_updates(id,sport,match_key,family,rule_version,seq,kickoff_at,observed_at,applied_at,result_hash,state,payload) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)';
const SUPERSEDE = "UPDATE profile_updates SET state='superseded' WHERE id=? AND state<>'superseded'", REACTIVATE = "UPDATE profile_updates SET state='applied' WHERE id=?";
const profileWrite = (s, sport, key, rule, state) => [`INSERT INTO team_profiles(sport,team_key,rule_version,state,matches,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(sport,team_key,rule_version) DO UPDATE SET state=excluded.state,matches=excluded.matches,updated_at=excluded.updated_at`, sport, key, rule, JSON.stringify(state), state.n ?? 0, s.now()];
async function loadProfile(s, sport, key, rule, fresh) {
  const r = await s.one('SELECT state FROM team_profiles WHERE sport=? AND team_key=? AND rule_version=?', sport, key, rule);
  return r ? JSON.parse(r.state) : fresh();
}
async function nextSeq(s, sport) { return Number((await s.one('SELECT MAX(seq) n FROM profile_updates WHERE sport=?', sport))?.n ?? 0) + 1; }
const ledgerState = async (s, id) => (await s.one('SELECT state FROM profile_updates WHERE id=?', id))?.state ?? null;
const REPLAY = sport => `profiles:replay:${sport}`;
const needReplay = (s, sport, why) => s.putCache(REPLAY(sport), {pending: true, at: s.now(), why}, 30 * DAY);

/**
 * Apply one football final (score family). `pre` statements (e.g. superseding the record it corrects) run in the same
 * transaction; with `pre` the profiles are rebuilt by replay instead of updated incrementally. Exported for tests.
 */
export async function applyFootball(s, {matchKey, f, gh, ga, observedAt, seq, pre = []}, canon) {
  const rule = PROFILE_RULES.football, tk = id => canon?.get(id) ?? id, hk = tk(f.home.id), ak = tk(f.away.id), ck = `competition:${canon?.get(f.competition?.id) ?? f.competition?.id ?? 'unknown'}`;
  const resultHash = (await digest(['football', matchKey, gh, ga])).slice(0, 16), id = await digest(['profile', 'football', matchKey, 'score', rule, resultHash]);
  const st = await ledgerState(s, id);
  if (st === 'applied') { if (pre.length) await s.batch(pre); return {id, hk, ak, duplicate: true}; }
  if (st === 'superseded') { await needReplay(s, 'football', 'reactivated'); await s.batch([...pre, [REACTIVATE, id]]); return {id, hk, ak, reactivated: true}; }
  const [h, a, c] = [await loadProfile(s, 'football', hk, rule, fbTeam), await loadProfile(s, 'football', ak, rule, fbTeam), await loadProfile(s, 'football', ck, rule, fbComp)];
  // Score BEFORE learning: the profile forecast from the previous state is recorded, then the state is updated.
  const before = footballForecast(h, a, c), o = gh > ga ? 0 : gh === ga ? 1 : 2;
  const u = footballUpdate(h, a, c, gh, ga, f.startsAt), correction = pre.length > 0;
  const payload = {home: hk, away: ak, competition: ck, names: [f.home.name, f.away.name], score: [gh, ga], fixtureId: f.id,
    prior: {home: pick(h), away: pick(a)}, updated: {home: pick(u.H), away: pick(u.A)}, lambdas: u.lambdas,
    preResult: {probabilities: before.probabilities.map(r4), logLoss: r4(-Math.log(Math.max(1e-12, before.probabilities[o]))), sparse: before.sparse},
    adjusted: Math.abs(u.H.att - h.att) + Math.abs(u.A.att - a.att) > 1e-4, correction: correction || undefined};
  if (correction) await needReplay(s, 'football', 'correction');
  await s.batch([...pre, ...(correction ? [] : [profileWrite(s, 'football', hk, rule, u.H), profileWrite(s, 'football', ak, rule, u.A), profileWrite(s, 'football', ck, rule, u.C)]),
    [LEDGER, id, 'football', matchKey, 'score', rule, seq, f.startsAt, observedAt, s.now(), resultHash, 'applied', JSON.stringify(payload)]]);
  return {id, hk, ak, payload};
}
const pick = t => ({att: t.att, con: t.con, n: t.n, ...(t.off != null ? {off: t.off, def: t.def} : {})});

export const STAT_FAMILIES = ['corners', 'cards'];
function statPair(fam, v) {
  const hv = fam === 'cards' ? (Number.isInteger(v?.home) ? v.home : Number.isInteger(v?.homeYellow) ? v.homeYellow + (v.homeRed ?? 0) : null) : v?.home;
  const av = fam === 'cards' ? (Number.isInteger(v?.away) ? v.away : Number.isInteger(v?.awayYellow) ? v.awayYellow + (v.awayRed ?? 0) : null) : v?.away;
  return Number.isInteger(hv) && Number.isInteger(av) ? [hv, av] : null;
}
/**
 * Corners and cards for one learned match, each family independently: first arrival is applied incrementally (also
 * after a 'missing' marker), a changed count supersedes the earlier record and triggers a replay, and after 72 h with
 * no evidence a 'missing' marker is recorded (unknown, never zero). Legacy combined 'stats' records are honoured.
 */
async function footballStats(s, {matchKey, f, values, observedAt}, canon, seqRef) {
  const rule = PROFILE_RULES.football, tk = id => canon?.get(id) ?? id, hk = tk(f.home.id), ak = tk(f.away.id), now = s.now(), out = {applied: 0, missing: 0, corrected: 0};
  for (const fam of STAT_FAMILIES) {
    const rows = await s.all("SELECT id,family,state,payload FROM profile_updates WHERE sport='football' AND match_key=? AND family IN ('stats','corners','cards') AND state IN ('applied','missing') AND rule_version=?", matchKey, rule);
    const own = rows.find(r => r.family === fam), legacy = rows.find(r => r.family === 'stats'), lp = legacy ? JSON.parse(legacy.payload) : null;
    const rec = own ? {state: own.state, value: JSON.parse(own.payload).value ?? null} : lp ? {state: lp.stats?.[fam] ? 'applied' : 'missing', value: lp.stats?.[fam] ?? null, legacy: true} : null;
    const cur = statPair(fam, values?.[fam]);
    if (!cur) {
      if (!rec && now - f.startsAt > 3 * DAY) {
        const id = await digest(['profile', 'football', matchKey, fam, rule, 'missing']);
        await s.batch([[LEDGER, id, 'football', matchKey, fam, rule, seqRef.v++, f.startsAt, observedAt, now, 'missing', 'missing', JSON.stringify({home: hk, away: ak, value: null, reason: 'No verified count 72 h after kickoff'})]]); out.missing++;
      }
      continue;
    }
    if (rec?.state === 'applied' && rec.value?.[0] === cur[0] && rec.value?.[1] === cur[1]) continue;
    let replay = rec?.state === 'applied';
    const hash = (await digest([fam, matchKey, ...cur])).slice(0, 16), id = await digest(['profile', 'football', matchKey, fam, rule, hash]), batch = [];
    if (own) batch.push([SUPERSEDE, own.id]);
    if (replay && rec.legacy) {
      // The combined legacy record is replaced; the other family's still-valid count is carried as its own record.
      batch.push([SUPERSEDE, legacy.id]);
      for (const o of STAT_FAMILIES) if (o !== fam && lp.stats?.[o]) { const oh = (await digest([o, matchKey, ...lp.stats[o]])).slice(0, 16); batch.push([LEDGER, await digest(['profile', 'football', matchKey, o, rule, oh]), 'football', matchKey, o, rule, seqRef.v++, f.startsAt, observedAt, now, oh, 'applied', JSON.stringify({home: hk, away: ak, value: lp.stats[o], carried: legacy.id})]); }
    }
    const st = await ledgerState(s, id);
    if (st === 'applied') { if (batch.length) await s.batch(batch); continue; }
    if (st === 'superseded') { batch.push([REACTIVATE, id]); replay = true; }
    else batch.push([LEDGER, id, 'football', matchKey, fam, rule, seqRef.v++, f.startsAt, observedAt, now, hash, 'applied', JSON.stringify({home: hk, away: ak, value: cur, previous: rec?.value ?? null})]);
    if (replay) await needReplay(s, 'football', `${fam} correction`);
    else {
      const h = await loadProfile(s, 'football', hk, rule, fbTeam), a = await loadProfile(s, 'football', ak, rule, fbTeam);
      h[fam] = statUpdate(h[fam], cur[0], cur[1]); a[fam] = statUpdate(a[fam], cur[1], cur[0]);
      batch.push(profileWrite(s, 'football', hk, rule, h), profileWrite(s, 'football', ak, rule, a));
    }
    await s.batch(batch); out[replay ? 'corrected' : 'applied']++;
  }
  return out;
}

export async function applyBasketball(s, {g, observedAt, seq, pre = []}) {
  const rule = PROFILE_RULES.basketball, lk = `league:${g.league ?? 'NBA'}`, ot = Math.max(0, (g.period ?? 4) - 4);
  const resultHash = (await digest(['basketball', g.id, g.homeScore, g.awayScore, ot])).slice(0, 16), id = await digest(['profile', 'basketball', g.id, 'score', rule, resultHash]);
  const st = await ledgerState(s, id);
  if (st === 'applied') { if (pre.length) await s.batch(pre); return {id, duplicate: true}; }
  if (st === 'superseded') { await needReplay(s, 'basketball', 'reactivated'); await s.batch([...pre, [REACTIVATE, id]]); return {id, reactivated: true}; }
  const [h, a, L] = [await loadProfile(s, 'basketball', g.home.id, rule, bbTeam), await loadProfile(s, 'basketball', g.away.id, rule, bbTeam), await loadProfile(s, 'basketball', lk, rule, bbLeague)];
  const before = basketballForecast(h, a, L), y = g.homeScore > g.awayScore ? 1 : 0, correction = pre.length > 0;
  const u = basketballUpdate(h, a, L, g.homeScore, g.awayScore, ot, g.startsAt);
  const payload = {home: g.home.id, away: g.away.id, names: [g.home.name, g.away.name], score: [g.homeScore, g.awayScore], overtimePeriods: ot, expected48: u.expected,
    prior: {home: pick(h), away: pick(a)}, updated: {home: pick(u.H), away: pick(u.A)},
    preResult: {pHome: r4(before.pHome), logLoss: r4(-Math.log(Math.max(1e-12, y ? before.pHome : 1 - before.pHome))), marginError: r4(g.homeScore - g.awayScore - before.margin), totalError: r4(g.homeScore + g.awayScore - before.total), sparse: before.sparse}, correction: correction || undefined};
  if (correction) await needReplay(s, 'basketball', 'correction');
  await s.batch([...pre, ...(correction ? [] : [profileWrite(s, 'basketball', g.home.id, rule, u.H), profileWrite(s, 'basketball', g.away.id, rule, u.A), profileWrite(s, 'basketball', lk, rule, u.N)]),
    [LEDGER, id, 'basketball', g.id, 'score', rule, seq, g.startsAt, observedAt, s.now(), resultHash, 'applied', JSON.stringify(payload)]]);
  return {id, payload};
}

/** Rebuild every profile of a sport from the active audit records, in their original sequence (corrections, repair). */
export async function replaySport(s, sport) {
  const rule = PROFILE_RULES[sport];
  const active = await s.all("SELECT match_key,family,seq,payload FROM profile_updates WHERE sport=? AND rule_version=? AND state='applied' ORDER BY seq,family", sport, rule);
  const mem = new Map(), get = (k, fresh) => mem.get(k) ?? fresh();
  const stat = (p, fam, hv, av) => { const h = get(p.home, fbTeam), a = get(p.away, fbTeam); h[fam] = statUpdate(h[fam], hv, av); a[fam] = statUpdate(a[fam], av, hv); mem.set(p.home, h); mem.set(p.away, a); };
  for (const r of active) {
    const p = JSON.parse(r.payload);
    if (sport === 'football' && r.family === 'score') {
      const h = get(p.home, fbTeam), a = get(p.away, fbTeam), c = get(p.competition, fbComp), u = footballUpdate(h, a, c, p.score[0], p.score[1], 0);
      mem.set(p.home, {...u.H, last: h.last}); mem.set(p.away, {...u.A, last: a.last}); mem.set(p.competition, u.C);
    } else if (sport === 'football' && r.family === 'stats') for (const [fam, [hv, av]] of Object.entries(p.stats ?? {})) stat(p, fam, hv, av);
    else if (sport === 'football' && STAT_FAMILIES.includes(r.family) && p.value) stat(p, r.family, p.value[0], p.value[1]);
    else if (sport === 'basketball') {
      const lk = 'league:NBA', h = get(p.home, bbTeam), a = get(p.away, bbTeam), L = get(lk, bbLeague), u = basketballUpdate(h, a, L, p.score[0], p.score[1], p.overtimePeriods ?? 0, 0);
      mem.set(p.home, u.H); mem.set(p.away, u.A); mem.set(lk, u.N);
    }
  }
  // Profiles left without any active record (their only contribution was superseded) return to the prior.
  for (const r of await s.all('SELECT team_key FROM team_profiles WHERE sport=? AND rule_version=?', sport, rule))
    if (!mem.has(r.team_key)) mem.set(r.team_key, sport === 'basketball' ? (r.team_key.startsWith('league:') ? bbLeague() : bbTeam()) : r.team_key.startsWith('competition:') ? fbComp() : fbTeam());
  await s.batch([...mem].map(([k, v]) => profileWrite(s, sport, k, rule, v)));
  await s.putCache(REPLAY(sport), {pending: false, at: s.now(), replayed: active.length}, 30 * DAY);
  return {replayed: active.length, profiles: mem.size};
}

/** Mark both teams' upcoming fixtures for refreshed analysis (the analysis-states stage serves these first). */
async function queueRefresh(s, teamIds) {
  const now = s.now(), ids = [...new Set(teamIds)].filter(Boolean); if (!ids.length) return 0;
  const rows = await s.all(`SELECT id FROM fixtures WHERE status IN ('NS','TBD','TIMED','SCHEDULED') AND starts_at>? AND starts_at<? AND (home_team_id IN (${ids.map(() => '?').join(',')}) OR away_team_id IN (${ids.map(() => '?').join(',')})) LIMIT 50`, now, now + 8 * DAY, ...ids, ...ids).catch(() => []);
  if (!rows.length) return 0;
  const q = (await s.cache('profiles:refresh'))?.data?.ids ?? [];
  await s.putCache('profiles:refresh', {at: now, ids: [...new Set([...q, ...rows.map(r => r.id)])].slice(-500)}, 3 * DAY);
  return rows.length;
}
const latencySummary = l => { l.sort((a, b) => a - b); return l.length ? {n: l.length, medianMin: l[Math.floor(l.length / 2)], p90Min: l[Math.floor(l.length * 0.9)], p95Min: l[Math.floor(l.length * 0.95)], maxMin: l.at(-1)} : null; };

/**
 * Process verified results for both sports. Bounded (limit, deadline), resumable (the queue is "verified finals with no
 * active audit record") and single-writer (the 'profiles' lease). `recentOnly` (live worker) looks at the last 3 days.
 */
export async function processProfiles(service, {limit = 400, deadline = Infinity, recentOnly = false, sinceDays, sports = ['football', 'basketball']} = {}) {
  const s = service.store, now = s.now(), out = {football: {applied: 0, duplicates: 0, stats: 0, statsMissing: 0, conflicts: 0, corrections: 0}, basketball: {applied: 0, duplicates: 0, corrections: 0}, latencyMin: []};
  const since = now - (sinceDays ?? (recentOnly ? 3 : 400)) * DAY, time = () => s.now() < deadline;
  const owner = await s.lock('profiles', Math.max(60000, (Number.isFinite(deadline) ? deadline - now : 300000) + 60000));
  if (!owner) return {football: out.football, basketball: out.basketball, skipped: 'Another profile update is running', latency: null};
  try {
    if (sports.includes('football')) {
      const canon = await teamCanon(s), seq = {v: await nextSeq(s, 'football')}, rule = PROFILE_RULES.football;
      for (const [mk, list] of await pendingFootball(s, {since, limit, rule})) {
        if (!time()) break;
        const r = footballResult(list);
        if (r.state !== 'ok') { out.football.conflicts++; await s.putCache(`profiles:held:${mk}`, {at: now, ...r}, 7 * DAY); continue; }
        const res = await applyFootball(s, {matchKey: mk, f: r.f, gh: r.gh, ga: r.ga, observedAt: r.observedAt, seq: seq.v++}, canon);
        if (res.duplicate) { out.football.duplicates++; continue; }
        out.football.applied++;
        if (!recentOnly || now - r.observedAt < DAY) out.latencyMin.push(Math.max(0, Math.round((s.now() - r.observedAt) / 60000)));
        const st = await footballStats(s, {matchKey: mk, f: r.f, values: {corners: r.corners, cards: r.cards}, observedAt: r.observedAt}, canon, seq);
        out.football.stats += st.applied + st.corrected; out.football.statsMissing += st.missing;
        if (r.f.startsAt > now - 8 * DAY) await queueRefresh(s, [r.f.home.id, r.f.away.id, res.hk, res.ak]);
      }
      // Recent learned finals (canonical key via the status/kickoff index; an OR join here took 36 s in production on
      // 2026-12-02): late or partial corners/cards, corrected counts, 72 h missing markers, and corrected scores.
      const recent = await s.all(`SELECT f.payload,f.updated_at,f.mk,u.id uid,u.seq,u.result_hash FROM (SELECT f.payload,f.updated_at,f.starts_at,COALESCE(i.canonical_id,f.id) mk FROM fixtures f LEFT JOIN fixture_identities i ON i.fixture_id=f.id
        WHERE f.status IN ('FT','FINISHED','AET','PEN') AND f.starts_at>? AND f.starts_at<?) f JOIN profile_updates u ON u.match_key=f.mk AND u.sport='football' AND u.family='score' AND u.state='applied' AND u.rule_version=?
        WHERE f.updated_at>u.applied_at OR ((json_extract(f.payload,'$.corners') IS NOT NULL OR json_extract(f.payload,'$.cards') IS NOT NULL OR f.starts_at<?)
          AND f.updated_at>COALESCE((SELECT MAX(v.applied_at) FROM profile_updates v WHERE v.sport='football' AND v.match_key=f.mk AND v.family IN ('stats','corners','cards') AND v.rule_version=?),0))
        ORDER BY f.starts_at LIMIT 1500`, now - 11 * DAY, now - 2 * HOUR, rule, now - 3 * DAY, rule);
      const byMatch = new Map(); for (const r of recent) (byMatch.get(r.mk) ?? byMatch.set(r.mk, []).get(r.mk)).push(r);
      for (const [mk, list] of byMatch) {
        if (!time()) break;
        const r = footballResult(list), u = list[0]; if (r.state !== 'ok') continue;
        const observedAt = Math.max(...list.map(x => Number(x.updated_at))), h = (await digest(['football', mk, r.gh, r.ga])).slice(0, 16);
        if (h !== u.result_hash) {
          await applyFootball(s, {matchKey: mk, f: r.f, gh: r.gh, ga: r.ga, observedAt, seq: Number(u.seq), pre: [[SUPERSEDE, u.uid]]}, canon);
          out.football.corrections++;
        }
        const st = await footballStats(s, {matchKey: mk, f: r.f, values: {corners: r.corners, cards: r.cards}, observedAt}, canon, seq);
        out.football.stats += st.applied + st.corrected; out.football.statsMissing += st.missing;
      }
    }
    if (sports.includes('basketball')) {
      const seq = {v: await nextSeq(s, 'basketball')};
      const games = await s.all(`SELECT g.payload,g.updated_at FROM basketball_games g WHERE g.status='FT' AND g.home_score IS NOT NULL AND g.starts_at>=? AND NOT EXISTS (SELECT 1 FROM profile_updates u WHERE u.sport='basketball' AND u.match_key=g.id AND u.family='score' AND u.state='applied' AND u.rule_version=?) ORDER BY g.starts_at,g.id LIMIT ?`, recentOnly ? since : 0, PROFILE_RULES.basketball, limit * 4);
      for (const row of games) {
        if (!time()) break;
        const g = JSON.parse(row.payload); if (!Number.isInteger(g.homeScore) || !Number.isInteger(g.awayScore) || g.homeScore === g.awayScore) continue;
        const observedAt = Number(g.observedAt ?? row.updated_at), res = await applyBasketball(s, {g, observedAt, seq: seq.v++});
        if (res.duplicate) { out.basketball.duplicates++; continue; }
        out.basketball.applied++;
        if (now - observedAt < DAY) out.latencyMin.push(Math.max(0, Math.round((s.now() - observedAt) / 60000)));
      }
      for (const u of await s.all("SELECT u.id,u.seq,u.result_hash,g.payload,g.updated_at FROM profile_updates u JOIN basketball_games g ON g.id=u.match_key WHERE u.sport='basketball' AND u.state='applied' AND u.kickoff_at>? AND g.updated_at>u.applied_at AND u.rule_version=?", now - 10 * DAY, PROFILE_RULES.basketball)) {
        if (!time()) break;
        const g = JSON.parse(u.payload), ot = Math.max(0, (g.period ?? 4) - 4), h = (await digest(['basketball', g.id, g.homeScore, g.awayScore, ot])).slice(0, 16);
        if (h === u.result_hash || g.status !== 'FT' || !Number.isInteger(g.homeScore) || !Number.isInteger(g.awayScore)) continue;
        await applyBasketball(s, {g, observedAt: Number(g.observedAt ?? u.updated_at), seq: Number(u.seq), pre: [[SUPERSEDE, u.id]]}); out.basketball.corrections++;
      }
    }
    // Corrections and re-activations mark the sport for a rebuild; it runs when time allows and resumes otherwise.
    for (const sport of sports) if ((await s.cache(REPLAY(sport)))?.data?.pending && (!Number.isFinite(deadline) || s.now() + 30000 < deadline)) out[sport].replay = await replaySport(s, sport);
  } finally { await s.unlock('profiles', owner); }
  out.latency = latencySummary(out.latencyMin); delete out.latencyMin;
  return out;
}

/** Scheduled stage (hourly, after results) and the backlog path. */
export async function teamProfilesStage(service) {
  const s = service.store, deadline = Math.min(service.stageDeadline ?? Infinity, s.now() + 90000), prev = (await s.cache('profiles:state'))?.data;
  // Once caught up, hourly runs scan the last 10 days; the full 400-day scan (late-imported history) runs once a day.
  const full = !prev?.caughtUp || !prev.fullScanAt || s.now() - prev.fullScanAt > DAY;
  const r = await processProfiles(service, {limit: 1500, deadline, sinceDays: full ? 400 : 10});
  // Backlog = verified finals that can still be learned. A final held as unresolved (no verified integer regulation
  // score, e.g. AET/PEN without a regulation score, or linked records that disagree) is kept and re-checked on every
  // scan, but it is counted separately: it must not hold the live-worker path closed forever (82 such finals kept
  // caughtUp false from 2026-12-03). Nothing is invented for it; it is learned once its evidence becomes valid.
  const unlearned = `FROM fixtures f LEFT JOIN fixture_identities i ON i.fixture_id=f.id WHERE f.status IN ('FT','FINISHED','AET','PEN') AND f.starts_at>? AND f.starts_at<? AND NOT EXISTS (SELECT 1 FROM profile_updates u WHERE u.sport='football' AND u.match_key=COALESCE(i.canonical_id,f.id) AND u.family='score')`;
  const held = `EXISTS (SELECT 1 FROM football_cache h WHERE h.id='profiles:held:'||COALESCE(i.canonical_id,f.id) AND h.expires_at>?)`, win = [s.now() - 400 * DAY, s.now() - 2 * HOUR];
  const backlog = Number((await s.one(`SELECT COUNT(*) n ${unlearned} AND NOT ${held}`, ...win, s.now()))?.n ?? 0);
  const unresolved = Number((await s.one(`SELECT COUNT(*) n ${unlearned} AND ${held}`, ...win, s.now()))?.n ?? 0);
  await s.putCache('profiles:state', {at: s.now(), caughtUp: backlog < 50, backlog, unresolved, fullScanAt: full ? s.now() : prev?.fullScanAt, last: r}, 7 * DAY);
  return {outcome: 'success', ...r, backlog, unresolved, scope: full ? 'full' : 'recent'};
}

/** Live-worker path: only once the backlog has been processed, at most every 2 minutes, last 3 days, small batch. */
export async function profileTick(service) {
  const s = service.store, st = (await s.cache('profiles:state'))?.data; if (!st?.caughtUp) return {state: 'backlog'};
  const last = (await s.cache('profiles:tick'))?.data; if (last && s.now() - last.at < 115000) return {state: 'not-due'};
  await s.putCache('profiles:tick', {at: s.now()}, DAY);
  const r = await processProfiles(service, {limit: 25, deadline: s.now() + 20000, recentOnly: true});
  return {state: 'success', ...r};
}

// ---------- Forward (prospective) shadow forecasts ----------
/** Football shadow forecast from current profiles (read at capture time, so strictly point-in-time). */
export async function footballProfileShadow(s, f, canon) {
  const rule = PROFILE_RULES.football, tk = id => canon?.get(id) ?? id, ck = `competition:${canon?.get(f.competition?.id) ?? f.competition?.id ?? 'unknown'}`;
  const h = await loadProfile(s, 'football', tk(f.home.id), rule, fbTeam), a = await loadProfile(s, 'football', tk(f.away.id), rule, fbTeam), c = await loadProfile(s, 'football', ck, rule, fbComp);
  const p = footballForecast(h, a, c); if (p.sparse) return null;
  return {modelVersion: PROFILE_SHADOW.football, probabilities: p.probabilities, expectedGoals: p.expectedGoals, over25: p.over25, btts: p.btts, shadow: true, parameterId: rule,
    profile: {home: pick(h), away: pick(a), competition: {muH: c.muH, muA: c.muA, n: c.n}}, label: 'Shadow candidate (not shown to users)'};
}

/** Public, compact profile for a team (match pages and reports): sample size always shown. */
export async function teamProfile(s, sport, teamKey) {
  const r = await s.one('SELECT state,matches,updated_at FROM team_profiles WHERE sport=? AND team_key=? AND rule_version=?', sport, teamKey, PROFILE_RULES[sport]);
  if (!r) return null; const st = JSON.parse(r.state);
  return {rule: PROFILE_RULES[sport], matches: Number(r.matches), updatedAt: Number(r.updated_at), ...st, note: Number(r.matches) < 10 ? 'Small sample: treat as provisional.' : null};
}

// ---------- Chronological evaluation: predict -> outcome -> score -> update -> predict later matches ----------
function bootstrap(d, seed = 41) {
  if (d.length < 30) return null; let st = seed; const rnd = () => (st = (st * 16807) % 2147483647) / 2147483647, means = [];
  for (let b = 0; b < 1000; b++) { let t = 0; for (let i = 0; i < d.length; i++) t += d[Math.floor(rnd() * d.length)]; means.push(t / d.length); }
  means.sort((a, b) => a - b); return [r4(means[25]), r4(means[974])];
}
const ll = (p, o) => -Math.log(Math.max(1e-12, p[o])), brier = (p, o) => p.reduce((n, x, i) => n + (x - (i === o ? 1 : 0)) ** 2, 0), ll2 = (p, y) => -Math.log(Math.max(1e-12, y ? p : 1 - p));
function calibrationError(rows) { const bins = Array.from({length: 10}, () => ({n: 0, p: 0, y: 0})); for (const [p, y] of rows) { const b = bins[Math.min(9, Math.floor(p * 10))]; b.n++; b.p += p; b.y += y; } const n = rows.length || 1; return r4(bins.reduce((t, b) => t + (b.n ? Math.abs(b.p - b.y) : 0), 0) / n); }

/**
 * Football: every graded production forecast (latest pre-kickoff per canonical match) is compared with the profile
 * forecast built ONLY from results whose kickoff was at least 3 h before that forecast's as_of (a conservative proxy for
 * "result known"), and with the competition-average baseline (all teams equal) on the same matches.
 */
export async function footballProfileEvaluation(s, {since = s.now() - 400 * DAY} = {}) {
  const canon = await teamCanon(s), tk = id => canon.get(id) ?? id;
  // Streamed and reduced per row (2026-12-12: both result sets with full JSON payloads were held at once, 414 MB RSS on
  // the daily run); each row keeps only the fields read below. Both orders are total (kick-off/as-of, then ids): ties used to
  // follow storage order, so repeated runs on identical data gave different results.
  const slimFixture = f => ({startsAt: f.startsAt, home: {id: f.home?.id}, away: {id: f.away?.id}, competition: f.competition ? {id: f.competition.id, name: f.competition.name} : undefined});
  const seen = new Set(), results = [];
  for await (const page of s.iterate("SELECT f.payload,COALESCE(i.canonical_id,f.id) mk FROM fixtures f LEFT JOIN fixture_identities i ON i.fixture_id=f.id WHERE f.status IN ('FT','FINISHED','AET','PEN') AND f.starts_at>=? ORDER BY f.starts_at,mk,f.id", since))
    for (const row of page) { const r = footballResult([{payload: row.payload, updated_at: 0}]); if (r.state !== 'ok' || seen.has(row.mk)) continue; seen.add(row.mk); results.push({mk: row.mk, f: slimFixture(r.f), gh: r.gh, ga: r.ga}); }
  const last = new Map();
  for await (const page of s.iterate(`SELECT p.as_of,p.kickoff_at,p.payload,g.payload grade,f.payload fx,COALESCE(i.canonical_id,p.fixture_id) cid FROM analysis_forecasts p JOIN analysis_grades g ON g.id=p.id JOIN fixtures f ON f.id=p.fixture_id LEFT JOIN fixture_identities i ON i.fixture_id=p.fixture_id WHERE p.model_version='poisson-temporal-1' AND p.as_of<p.kickoff_at AND p.kickoff_at>=? ORDER BY p.as_of,p.id`, since))
    for (const r of page) { const p = JSON.parse(r.payload), g = JSON.parse(r.grade); last.set(r.cid, {asOf: Number(r.as_of), kickoff: Number(r.kickoff_at), mk: r.cid, f: slimFixture(JSON.parse(r.fx)), prod: p.probabilities, gh: g.homeScore, ga: g.awayScore}); }
  const evalRows = [...last.values()]
    .filter(r => Array.isArray(r.prod) && Number.isInteger(r.gh) && Number.isInteger(r.ga)).sort((a, b) => a.asOf - b.asOf);
  const mem = new Map(), get = (k, fresh) => mem.get(k) ?? fresh(); let i = 0; const rows = [];
  for (const e of evalRows) {
    while (i < results.length && results[i].f.startsAt + 3 * HOUR <= e.asOf) {
      const r = results[i++]; if (r.mk === e.mk) continue;
      const hk = tk(r.f.home.id), ak = tk(r.f.away.id), ck = `competition:${canon.get(r.f.competition?.id) ?? r.f.competition?.id}`;
      const u = footballUpdate(get(hk, fbTeam), get(ak, fbTeam), get(ck, fbComp), r.gh, r.ga, r.f.startsAt); mem.set(hk, u.H); mem.set(ak, u.A); mem.set(ck, u.C);
    }
    const h = get(tk(e.f.home.id), fbTeam), a = get(tk(e.f.away.id), fbTeam), c = get(`competition:${canon.get(e.f.competition?.id) ?? e.f.competition?.id}`, fbComp);
    const pf = footballForecast(h, a, c), base = footballForecast(fbTeam(), fbTeam(), c), o = e.gh > e.ga ? 0 : e.gh === e.ga ? 1 : 2;
    rows.push({o, prod: e.prod, prof: pf.probabilities, base: base.probabilities, sparse: pf.sparse, comp: e.f.competition?.name ?? 'Unknown', kickoff: e.kickoff});
  }
  const summarise = list => {
    if (!list.length) return {matches: 0};
    const m = k => ({logLoss: r4(list.reduce((n, r) => n + ll(r[k], r.o), 0) / list.length), brier: r4(list.reduce((n, r) => n + brier(r[k], r.o), 0) / list.length), hitRate: r4(list.filter(r => r[k].indexOf(Math.max(...r[k])) === r.o).length / list.length),
      calibration: calibrationError(list.flatMap(r => r[k].map((p, j) => [p, j === r.o ? 1 : 0])))});
    const d = list.map(r => ll(r.prof, r.o) - ll(r.prod, r.o)), ci = bootstrap(d), db = list.reduce((n, r) => n + brier(r.prof, r.o) - brier(r.prod, r.o), 0) / list.length;
    return {matches: list.length, production: m('prod'), profile: m('prof'), competitionBaseline: m('base'), logLossDelta: r4(d.reduce((a, b) => a + b, 0) / d.length), ci95: ci, brierDelta: r4(db),
      verdict: !ci ? 'too-few' : ci[1] < 0 && db <= 0 ? 'improved' : ci[0] > 0 ? 'deteriorated' : 'inconclusive'};
  };
  const eligible = rows.filter(r => !r.sparse), half = Math.floor(eligible.length / 2);
  const comps = new Map(); for (const r of eligible) (comps.get(r.comp) ?? comps.set(r.comp, []).get(r.comp)).push(r);
  return {sport: 'football', rule: PROFILE_RULES.football, gate: PROFILE_GATE, matches: rows.length, sparseExcluded: rows.length - eligible.length,
    all: summarise(eligible), earlierHalf: summarise(eligible.slice(0, half)), laterHalf: summarise(eligible.slice(half)),
    byCompetition: [...comps].filter(([, l]) => l.length >= 40).map(([k, l]) => ({competition: k, ...summarise(l)})).sort((a, b) => b.matches - a.matches).slice(0, 8),
    pointInTime: 'Profile state includes only results with kickoff at least 3 h before each forecast as_of; the evaluated match itself is excluded.'};
}

/** Basketball: the profile rule vs production bball-elo-2 (same replay, same games), current-season games. */
export async function basketballProfileEvaluation(s) {
  const {replay, features, fitCalibration, predict} = await import('../basketball/model.mjs');
  const games = (await s.all('SELECT payload FROM basketball_games ORDER BY starts_at,id')).map(r => JSON.parse(r.payload));
  const seasons = [...new Set(games.map(g => g.season))].sort(); if (seasons.length < 2) return {sport: 'basketball', state: 'collecting'};
  const test = seasons.at(-1), train = []; replay(games.filter(g => g.season < test), (st, g) => { if (g.status === 'FT' && Number.isInteger(g.homeScore)) train.push({f: features(st, g), game: g}); });
  const cal = fitCalibration(train); if (!cal) return {sport: 'basketball', state: 'collecting'};
  const mem = new Map(), get = (k, fresh) => mem.get(k) ?? fresh(), rows = [];
  const fin = games.filter(g => g.status === 'FT' && Number.isInteger(g.homeScore) && g.homeScore !== g.awayScore);
  const leagueTotals = [];
  replay(games, (st, g) => {
    if (g.status !== 'FT' || !Number.isInteger(g.homeScore) || g.homeScore === g.awayScore) return;
    const pf = basketballForecast(get(g.home.id, bbTeam), get(g.away.id, bbTeam), get('league:NBA', bbLeague));
    if (g.season === test) { const pr = predict(features(st, g), cal, 'probability'); if (pr.state === 'ok' && !pf.sparse) {
      const line = leagueTotals.length >= 50 ? Math.round(leagueTotals.slice(-300).reduce((a, b) => a + b, 0) / Math.min(300, leagueTotals.length)) + 0.5 : null;
      rows.push({y: g.homeScore > g.awayScore ? 1 : 0, prod: pr.winner.home, prof: pf.pHome, margin: g.homeScore - g.awayScore, total: g.homeScore + g.awayScore, prodMargin: pr.margin.expected, profMargin: pf.margin, prodTotal: pr.total.expected, profTotal: pf.total,
        line, prodOver: line ? 1 - Phi((line - pr.total.expected) / cal.totalSd) : null, profOver: line ? 1 - Phi((line - pf.total) / pf.sdTotal) : null}); } }
    const ot = Math.max(0, (g.period ?? 4) - 4), u = basketballUpdate(get(g.home.id, bbTeam), get(g.away.id, bbTeam), get('league:NBA', bbLeague), g.homeScore, g.awayScore, ot, g.startsAt);
    mem.set(g.home.id, u.H); mem.set(g.away.id, u.A); mem.set('league:NBA', u.N); leagueTotals.push(g.homeScore + g.awayScore);
  });
  if (!rows.length) return {sport: 'basketball', state: 'collecting', testSeason: test};
  const mean = (l, f) => r4(l.reduce((n, r) => n + f(r), 0) / l.length), d = rows.map(r => ll2(r.prof, r.y) - ll2(r.prod, r.y)), ci = bootstrap(d), ov = rows.filter(r => r.line != null);
  const db = mean(rows, r => (r.prof - r.y) ** 2 - (r.prod - r.y) ** 2);
  return {sport: 'basketball', rule: PROFILE_RULES.basketball, gate: PROFILE_GATE, testSeason: test, games: rows.length, finals: fin.length,
    winner: {production: {logLoss: mean(rows, r => ll2(r.prod, r.y)), brier: mean(rows, r => (r.prod - r.y) ** 2), hitRate: mean(rows, r => (r.prod >= 0.5) === (r.y === 1) ? 1 : 0), calibration: calibrationError(rows.map(r => [r.prod, r.y]))},
      profile: {logLoss: mean(rows, r => ll2(r.prof, r.y)), brier: mean(rows, r => (r.prof - r.y) ** 2), hitRate: mean(rows, r => (r.prof >= 0.5) === (r.y === 1) ? 1 : 0), calibration: calibrationError(rows.map(r => [r.prof, r.y]))},
      logLossDelta: r4(d.reduce((a, b) => a + b, 0) / d.length), ci95: ci, brierDelta: db, verdict: !ci ? 'too-few' : ci[1] < 0 && db <= 0 ? 'improved' : ci[0] > 0 ? 'deteriorated' : 'inconclusive'},
    marginMae: {production: mean(rows, r => Math.abs(r.margin - r.prodMargin)), profile: mean(rows, r => Math.abs(r.margin - r.profMargin))},
    totalMae: {production: mean(rows, r => Math.abs(r.total - r.prodTotal)), profile: mean(rows, r => Math.abs(r.total - r.profTotal))},
    totalOverLeagueLine: ov.length ? {games: ov.length, definition: 'Full-game total including overtime vs the trailing league-average line (x.5)', production: {brier: mean(ov, r => (r.prodOver - (r.total > r.line ? 1 : 0)) ** 2)}, profile: {brier: mean(ov, r => (r.profOver - (r.total > r.line ? 1 : 0)) ** 2)}, baseRate: mean(ov, r => r.total > r.line ? 1 : 0)} : null};
}

/** Cached evaluation (daily) used by reports; computed in scheduled jobs only. */
export async function profileEvaluationStage(service) {
  const s = service.store, prev = (await s.cache('profiles:evaluation'))?.data; if (prev && s.now() - prev.at < 20 * HOUR) return {outcome: 'success', state: 'not-due'};
  const football = await footballProfileEvaluation(s), basketball = await basketballProfileEvaluation(s).catch(e => ({error: String(e.message).slice(0, 120)}));
  await s.putCache('profiles:evaluation', {at: s.now(), football, basketball}, 7 * DAY);
  return {outcome: 'success', football: football.all?.verdict, basketball: basketball.winner?.verdict};
}

/** Report section: what the profiles learned since `since` (counts, latency, notable changes with sample size). */
export async function profileReport(s, since) {
  const rows = await s.all("SELECT sport,family,state,observed_at,applied_at,payload FROM profile_updates WHERE applied_at>=? AND rule_version IN (?,?)", since, PROFILE_RULES.football, PROFILE_RULES.basketball);
  const by = sport => rows.filter(r => r.sport === sport && r.family === 'score'), lat = list => { const l = list.filter(r => !JSON.parse(r.payload).replay).map(r => (Number(r.applied_at) - Number(r.observed_at)) / 60000).filter(x => x >= 0 && x < 3 * 24 * 60).sort((a, b) => a - b); return l.length ? {n: l.length, medianMin: Math.round(l[Math.floor(l.length / 2)]), p90Min: Math.round(l[Math.floor(l.length * 0.9)]), p95Min: Math.round(l[Math.floor(l.length * 0.95)]), maxMin: Math.round(l.at(-1))} : null; };
  const notable = list => list.map(r => JSON.parse(r.payload)).map(p => ({names: p.names, score: p.score, change: r4(Math.abs((p.updated.home.att ?? p.updated.home.off) - (p.prior.home.att ?? p.prior.home.off)) + Math.abs((p.updated.away.att ?? p.updated.away.off) - (p.prior.away.att ?? p.prior.away.off))), n: [p.updated.home.n, p.updated.away.n], preLogLoss: p.preResult?.logLoss})).sort((a, b) => b.change - a.change).slice(0, 3);
  const st = (await s.cache('profiles:state'))?.data ?? null, ev = (await s.cache('profiles:evaluation'))?.data ?? null;
  // The public football model is read at report time (model_runtime), never written into the text.
  const rt = await s.one("SELECT model_version, updated_at FROM model_runtime WHERE id='primary'").catch(() => null);
  const rtSince = rt?.updated_at ? new Date(Number(rt.updated_at)).toISOString().slice(0, 10) : null;
  const publicFootball = !rt ? 'the public model' : rt.model_version === 'sf1-pt2-1' ? `the public model sf1-pt2-1 since ${rtSince}: home/draw/away from stat-features-1, goal markets from poisson-temporal-2` : `the public model, ${rt.model_version}${rtSince ? ` since ${rtSince}` : ''}`;
  return {football: {updates: by('football').length, corrections: rows.filter(r => r.sport === 'football' && r.state === 'superseded').length, statsApplied: rows.filter(r => ['stats', 'corners', 'cards'].includes(r.family) && r.state === 'applied').length, statsMissing: rows.filter(r => ['stats', 'corners', 'cards'].includes(r.family) && r.state === 'missing').length, latency: lat(by('football')), notable: notable(by('football'))},
    basketball: {updates: by('basketball').length, latency: lat(by('basketball')), notable: notable(by('basketball'))}, backlog: st?.backlog ?? null, caughtUp: st?.caughtUp ?? null,
    evaluation: ev ? {at: ev.at, football: ev.football?.all ? {matches: ev.football.all.matches, logLossDelta: ev.football.all.logLossDelta, ci95: ev.football.all.ci95, brierDelta: ev.football.all.brierDelta, verdict: ev.football.all.verdict, later: ev.football.laterHalf?.verdict} : null,
      basketball: ev.basketball?.winner ? {games: ev.basketball.games, logLossDelta: ev.basketball.winner.logLossDelta, ci95: ev.basketball.winner.ci95, verdict: ev.basketball.winner.verdict, totalMae: ev.basketball.totalMae} : null} : null,
    rules: PROFILE_RULES, numericUse: `Shadow only: profiles do not change published probabilities until the chronological gate passes. Public forecasts use new results through their own models: football (${publicFootball}) is re-forecast from the full result history at each capture; an NBA game (bball-elo-2) is re-forecast after a verified final of either team, keeping the published selection unchanged.`};
}

/** Basketball shadow prediction (same payload shape as production so grading works; filtered out of public views). */
export async function basketballProfileShadow(s, g) {
  const rule = PROFILE_RULES.basketball, h = await loadProfile(s, 'basketball', g.home.id, rule, bbTeam), a = await loadProfile(s, 'basketball', g.away.id, rule, bbTeam), L = await loadProfile(s, 'basketball', `league:${g.league ?? 'NBA'}`, rule, bbLeague);
  const p = basketballForecast(h, a, L); if (p.sparse) return null;
  return {state: 'ok', model: PROFILE_SHADOW.basketball, shadow: true, winner: {home: p.pHome, away: 1 - p.pHome}, margin: {expected: p.margin, sd: p.sdMargin}, total: {expected: p.total, sd: p.sdTotal},
    teamTotals: {home: {expected: p.homePts}, away: {expected: p.awayPts}}, pOvertime: p.pOvertime, firstHalf: null, profile: {home: pick(h), away: pick(a), league: {L: L.L, hca: L.hca, n: L.n}}};
}
