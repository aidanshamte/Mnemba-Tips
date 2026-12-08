// TheStatsAPI trial collector (server-side only; run manually on the mnemba-import job, never from a visitor request).
//
// Scope: one deep, verified match-level cohort (season match list + per-match team statistics) within a small, fixed
// trial quota. Every request is reserved atomically in the database before it is sent, so concurrent workers can never
// overspend; the reservation also refuses when the provider-reported remaining quota would fall to the protected reserve,
// when the persistent trial cutoff has passed, or when an operator has paused or stopped collection.
//
// Retention: raw responses are kept gzip-compressed with a SHA-256 checksum and provenance (path, parameters, time,
// HTTP status, schema version) so normalised records can be rebuilt without spending requests again.
import {gzipSync, gunzipSync} from 'node:zlib';
import {createHash, randomUUID} from 'node:crypto';

export const TSA_SOURCE = 'thestatsapi';
export const TSA_SCHEMA = 'tsa-1';
export const TSA_API = 'https://api.thestatsapi.com/api';
const MIN = 60000;

export const tsaMigration = [
  // One row per budget (the trial). used = requests reserved (sent or about to be sent). server_remaining is the
  // provider's X-Monthly-Quota-Remaining seen after request number obs_used.
  `CREATE TABLE IF NOT EXISTS tsa_budget (id TEXT PRIMARY KEY, quota INTEGER NOT NULL, reserve INTEGER NOT NULL, used INTEGER NOT NULL, server_remaining INTEGER, obs_used INTEGER NOT NULL DEFAULT 0, reset_at INTEGER, cutoff_at INTEGER, state TEXT NOT NULL, reason TEXT, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tsa_requests (id TEXT PRIMARY KEY, budget_id TEXT NOT NULL, ordinal INTEGER NOT NULL, worker TEXT NOT NULL, task_id TEXT, path TEXT NOT NULL, params TEXT NOT NULL, reserved_at INTEGER NOT NULL, finished_at INTEGER, status INTEGER, code TEXT, ms INTEGER, quota_remaining INTEGER, rate_remaining INTEGER, raw_id TEXT)`,
  `CREATE TABLE IF NOT EXISTS tsa_raw (id TEXT PRIMARY KEY, path TEXT NOT NULL, params TEXT NOT NULL, fetched_at INTEGER NOT NULL, status INTEGER NOT NULL, schema_version TEXT NOT NULL, bytes INTEGER NOT NULL, body_gz TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tsa_queue (id TEXT PRIMARY KEY, kind TEXT NOT NULL, target TEXT NOT NULL, params TEXT NOT NULL, priority INTEGER NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until INTEGER, not_before INTEGER, last_error TEXT, raw_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tsa_coverage (id TEXT PRIMARY KEY, competition_id TEXT NOT NULL, name TEXT, season_name TEXT, status TEXT, finished INTEGER, total INTEGER, team_stats_pct REAL, xg_pct REAL, lineups_pct REAL, player_stats_pct REAL, payload TEXT NOT NULL, raw_id TEXT NOT NULL, fetched_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tsa_matches (id TEXT PRIMARY KEY, competition_id TEXT NOT NULL, season_id TEXT NOT NULL, utc_date INTEGER NOT NULL, status TEXT NOT NULL, matchday INTEGER, stage TEXT, home_team_id TEXT NOT NULL, home_name TEXT NOT NULL, away_team_id TEXT NOT NULL, away_name TEXT NOT NULL, home_score INTEGER, away_score INTEGER, xg_available INTEGER, state TEXT NOT NULL, issues TEXT NOT NULL, payload TEXT NOT NULL, raw_id TEXT NOT NULL, schema_version TEXT NOT NULL, fetched_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tsa_match_stats (id TEXT PRIMARY KEY, detailed TEXT, state TEXT NOT NULL, issues TEXT NOT NULL, stats TEXT NOT NULL, raw_id TEXT, schema_version TEXT NOT NULL, fetched_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tsa_checks (id TEXT PRIMARY KEY, match_id TEXT NOT NULL, kind TEXT NOT NULL, other_provider TEXT NOT NULL, other_id TEXT, outcome TEXT NOT NULL, detail TEXT NOT NULL, checked_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS tsa_rate (id TEXT PRIMARY KEY, used INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS tsa_queue_pick ON tsa_queue(state, priority, id)`,
  `CREATE INDEX IF NOT EXISTS tsa_matches_season ON tsa_matches(season_id, utc_date)`,
];

export class TsaStop extends Error { constructor(reason, code) { super(reason); this.name = 'TsaStop'; this.code = code; } }

// ---------------------------------------------------------------------------------------------------------------- budget
/** Creates the budget row once. Later calls never raise the quota, lower the reserve or move the cutoff later. */
export async function ensureBudget(s, {id = 'trial', quota, reserve, cutoffAt, used = 0}) {
  if (!(quota > 0) || !(reserve >= 0) || !(cutoffAt > 0)) throw new TsaStop('Budget needs quota, reserve and trial cutoff');
  await s.run(`INSERT INTO tsa_budget(id,quota,reserve,used,cutoff_at,state,updated_at) VALUES(?,?,?,?,?,'run',?) ON CONFLICT(id) DO NOTHING`, id, quota, reserve, used, cutoffAt, s.now());
  await s.run(`UPDATE tsa_budget SET quota=CASE WHEN quota<? THEN quota ELSE ? END, reserve=CASE WHEN reserve>? THEN reserve ELSE ? END, cutoff_at=CASE WHEN cutoff_at<? THEN cutoff_at ELSE ? END, updated_at=? WHERE id=?`, quota, quota, reserve, reserve, cutoffAt, cutoffAt, s.now(), id);
  return s.one('SELECT * FROM tsa_budget WHERE id=?', id);
}
export async function setBudgetState(s, state, reason, id = 'trial') {
  if (!['run', 'paused', 'stopped'].includes(state)) throw new Error('Invalid collection state');
  await s.run('UPDATE tsa_budget SET state=?, reason=?, updated_at=? WHERE id=?', state, reason ?? null, s.now(), id);
}
/** Atomically reserves one request; returns its ordinal or the reason it was refused. */
export async function reserveRequest(s, {id = 'trial', margin = 15 * MIN} = {}) {
  const now = s.now();
  const row = await s.one(`UPDATE tsa_budget SET used=used+1, updated_at=? WHERE id=? AND state='run' AND cutoff_at>? AND used<quota-reserve
    AND (server_remaining IS NULL OR server_remaining-(used-obs_used)>reserve) RETURNING used`, now, id, now + margin);
  if (row) return {ordinal: Number(row.used)};
  const b = await s.one('SELECT * FROM tsa_budget WHERE id=?', id);
  if (!b) return {refused: 'no budget configured'};
  if (b.state !== 'run') return {refused: `collection ${b.state}${b.reason ? `: ${b.reason}` : ''}`, state: b.state};
  if (Number(b.cutoff_at) <= now + margin) return {refused: 'trial cutoff reached'};
  return {refused: 'request reserve reached'};
}
async function observeQuota(s, ordinal, quotaRemaining, resetAt, id = 'trial') {
  if (quotaRemaining == null) return;
  await s.run('UPDATE tsa_budget SET server_remaining=?, obs_used=?, reset_at=COALESCE(?,reset_at), updated_at=? WHERE id=? AND obs_used<=?', quotaRemaining, ordinal, resetAt, s.now(), id, ordinal);
}

/** Per-minute window shared by every worker, kept below the provider's 30/min. */
export async function reserveMinute(s, perMinute) {
  const m = Math.floor(s.now() / MIN);
  return Boolean(await s.one('INSERT INTO tsa_rate(id,used) VALUES(?,1) ON CONFLICT(id) DO UPDATE SET used=tsa_rate.used+1 WHERE tsa_rate.used<? RETURNING used', `m:${m}`, perMinute));
}

// ------------------------------------------------------------------------------------------------------------------ raw
const sha = x => createHash('sha256').update(x).digest('hex');
export async function saveRaw(s, {path, params, status, body}) {
  const id = sha(`${path}?${params}\n${body}`);
  await s.run(`INSERT INTO tsa_raw(id,path,params,fetched_at,status,schema_version,bytes,body_gz) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    id, path, params, s.now(), status, TSA_SCHEMA, Buffer.byteLength(body), gzipSync(body).toString('base64'));
  return id;
}
/** Reads a stored raw response back and verifies its checksum. */
export async function readRaw(s, id) {
  const r = await s.one('SELECT * FROM tsa_raw WHERE id=?', id);
  if (!r) return null;
  const body = gunzipSync(Buffer.from(r.body_gz, 'base64')).toString('utf8');
  if (sha(`${r.path}?${r.params}\n${body}`) !== id) throw new Error(`Raw response ${id.slice(0, 12)} failed its checksum`);
  return {...r, body, json: JSON.parse(body)};
}

// --------------------------------------------------------------------------------------------------------------- client
const capabilityOf = path => path.startsWith('/coverage') ? 'coverage' : path.match(/^\/football\/matches\/[^/]+\/([a-z-]+)/)?.[1] ?? (path === '/football/matches' ? 'matches' : path.split('/')[2] ?? 'other');
const sleepReal = ms => new Promise(r => setTimeout(r, ms));

/**
 * One request through the shared budget. Returns {status, code, json, rawId, headers} for answers the caller must
 * interpret (2xx, 400, 404, 409, 403 ADDON_REQUIRED) and throws TsaStop for answers that must end collection.
 */
export class TsaClient {
  constructor(s, {key, fetch = globalThis.fetch, sleep = sleepReal, perMinute = 20, timeoutMs = 20000, worker = randomUUID(), maxRequests = Infinity, random = Math.random, log = () => {}} = {}) {
    if (!key) throw new TsaStop('THESTATSAPI_API_KEY is missing', 'NO_KEY');
    Object.assign(this, {s, fetch, sleep, perMinute, timeoutMs, worker, maxRequests, random, log});
    Object.defineProperty(this, 'key', {value: key, enumerable: false});
    this.requests = 0; this.stopRequested = false; this.byStatus = {};
  }
  async get(path, params = {}, taskId = null) {
    const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])).toString();
    for (let attempt = 0; ; attempt++) {
      if (this.stopRequested) throw new TsaStop('stop requested', 'STOP');
      if (this.requests >= this.maxRequests) throw new TsaStop('per-run request limit reached', 'RUN_LIMIT');
      for (let w = 0; !await reserveMinute(this.s, this.perMinute); w++) { if (w > 3) throw new TsaStop('minute window stayed full', 'WINDOW'); await this.sleep(MIN - (this.s.now() % MIN) + 500); }
      const r = await reserveRequest(this.s);
      if (r.refused) throw new TsaStop(r.refused, 'BUDGET');
      const reqId = randomUUID(), t0 = Date.now();
      this.requests++;
      await this.s.run('INSERT INTO tsa_requests(id,budget_id,ordinal,worker,task_id,path,params,reserved_at) VALUES(?,?,?,?,?,?,?,?)', reqId, 'trial', r.ordinal, this.worker, taskId, path, query, this.s.now());
      let res, body = '', error = null;
      try {
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), this.timeoutMs);
        try { res = await this.fetch(`${TSA_API}${path}${query ? `?${query}` : ''}`, {headers: {Authorization: `Bearer ${this.key}`, Accept: 'application/json'}, signal: ctl.signal}); body = await res.text(); }
        finally { clearTimeout(timer); }
      } catch (e) { error = e.name === 'AbortError' ? 'timeout' : 'network error'; }
      const h = k => res?.headers?.get?.(k) ?? null, num = k => h(k) == null ? null : Number(h(k));
      const quotaRemaining = num('x-monthly-quota-remaining'), resetRaw = h('x-monthly-quota-reset');
      const resetAt = resetRaw == null ? null : (/^\d+$/.test(resetRaw) ? Number(resetRaw) * (Number(resetRaw) < 1e12 ? 1000 : 1) : Date.parse(resetRaw) || null);
      let json = null; try { json = body ? JSON.parse(body) : null; } catch { json = null; }
      const status = res?.status ?? 0, code = json?.error?.code ?? (error ? error.toUpperCase().replace(' ', '_') : null);
      const rawId = res ? await saveRaw(this.s, {path, params: query, status, body}) : null;
      await this.s.run('UPDATE tsa_requests SET finished_at=?, status=?, code=?, ms=?, quota_remaining=?, rate_remaining=?, raw_id=? WHERE id=?', this.s.now(), status, code, Date.now() - t0, quotaRemaining, num('x-ratelimit-remaining'), rawId, reqId);
      await observeQuota(this.s, r.ordinal, quotaRemaining, resetAt);
      this.byStatus[status] = (this.byStatus[status] ?? 0) + 1;
      if (status >= 200 && status < 300) {
        if (json == null) { if (attempt < 2) { await this.backoff(attempt); continue; } return {status, code: 'MALFORMED', json: null, rawId}; }
        return {status, json, rawId};
      }
      if (status === 429 && code === 'USAGE_LIMIT_EXCEEDED') { await setBudgetState(this.s, 'stopped', 'provider quota exhausted'); throw new TsaStop('provider quota exhausted', code); }
      if (status === 429) { // temporary rate limit: honour Retry-After, bounded
        const wait = Math.min(Math.max(Number(h('retry-after')) || 30, 1), 120) * 1000;
        if (attempt >= 3) throw new TsaStop('rate limited repeatedly', 'RATE_LIMITED');
        await this.sleep(wait); continue;
      }
      if (status === 401 || (status === 403 && code !== 'ADDON_REQUIRED')) {
        await setBudgetState(this.s, 'stopped', `credentials rejected (${status} ${code ?? ''})`.trim());
        throw new TsaStop(`credentials rejected (${status} ${code ?? ''})`.trim(), code ?? 'UNAUTHORIZED');
      }
      if (status === 403) { await markCapability(this.s, capabilityOf(path), code); return {status, code, json, rawId}; }
      if ([400, 404, 409].includes(status)) return {status, code, json, rawId};
      // 5xx, timeouts, network errors: bounded retries with exponential backoff and jitter (each attempt is counted)
      if (attempt >= 2) return {status, code: code ?? 'TRANSIENT', json, rawId};
      await this.backoff(attempt);
    }
  }
  backoff(attempt) { return this.sleep(Math.round((2 ** attempt) * 2000 * (0.5 + this.random()))); }
}
async function markCapability(s, capability, code) {
  await s.putCache(`tsa:capability:${capability}`, {available: false, code, at: s.now()}, 365 * 86400000);
}

// ---------------------------------------------------------------------------------------------------------------- queue
export async function enqueue(s, {kind, target, params = {}, priority = 50}) {
  const id = `${kind}:${target}${params.page ? `:p${params.page}` : ''}`;
  await s.run(`INSERT INTO tsa_queue(id,kind,target,params,priority,state,created_at,updated_at) VALUES(?,?,?,?,?,'pending',?,?) ON CONFLICT(id) DO NOTHING`, id, kind, target, JSON.stringify(params), priority, s.now(), s.now());
  return id;
}
/** Leases the next pending (or lease-expired) task; a lease that is never completed returns to the queue. */
export async function leaseTask(s, owner, {ttl = 5 * MIN, kinds = null} = {}) {
  const now = s.now();
  for (let i = 0; i < 5; i++) {
    const cand = await s.one(`SELECT id FROM tsa_queue WHERE (state='pending' OR (state='leased' AND lease_until<?)) AND (not_before IS NULL OR not_before<=?)${kinds ? ` AND kind IN (${kinds.map(() => '?').join(',')})` : ''} ORDER BY priority, id LIMIT 1`, now, now, ...(kinds ?? []));
    if (!cand) return null;
    const got = await s.one(`UPDATE tsa_queue SET state='leased', lease_owner=?, lease_until=?, attempts=attempts+1, updated_at=? WHERE id=? AND (state='pending' OR (state='leased' AND lease_until<?)) RETURNING *`, owner, now + ttl, now, cand.id, now);
    if (got) return {...got, params: JSON.parse(got.params)};
  }
  return null;
}
export async function finishTask(s, task, owner, state, {error = null, rawId = null, notBefore = null} = {}) {
  await s.run(`UPDATE tsa_queue SET state=?, lease_owner=NULL, lease_until=NULL, last_error=?, raw_id=COALESCE(?,raw_id), not_before=?, updated_at=? WHERE id=? AND lease_owner=?`, state, error, rawId, notBefore, s.now(), task.id, owner);
}
export async function releaseLeases(s, owner) {
  await s.run(`UPDATE tsa_queue SET state='pending', lease_owner=NULL, lease_until=NULL, attempts=CASE WHEN attempts>0 THEN attempts-1 ELSE 0 END, updated_at=? WHERE lease_owner=? AND state='leased'`, s.now(), owner);
}

// ------------------------------------------------------------------------------------------------------- normalisation
const int = x => x == null || x === '' ? null : Number.isInteger(Number(x)) ? Number(x) : null;
const numOrNull = x => x == null || x === '' || !Number.isFinite(Number(x)) ? null : Number(x);
const pair = v => v == null ? null : {home: numOrNull(v.home), away: numOrNull(v.away)};
/** The statistics a corners/cards/shots/xG model needs, full match and halves, preserving null (missing) vs 0. */
export const STAT_FIELDS = {
  possession: ['overview', 'ball_possession'], xg: ['overview', 'expected_goals'], big_chances: ['overview', 'big_chances'],
  shots: ['overview', 'total_shots'], shots_on_target: ['overview', 'shots_on_target'], saves: ['overview', 'goalkeeper_saves'],
  corners: ['overview', 'corner_kicks'], fouls: ['overview', 'fouls'], yellow_cards: ['overview', 'yellow_cards'], red_cards: ['overview', 'red_cards'],
  free_kicks: ['overview', 'free_kicks'], passes: ['overview', 'passes'], accurate_passes: ['overview', 'accurate_passes'], tackles: ['overview', 'tackles'],
  shots_off_target: ['shots', 'shots_off_target'], blocked_shots: ['shots', 'blocked_shots'], shots_inside_box: ['shots', 'shots_inside_box'],
  shots_outside_box: ['shots', 'shots_outside_box'], hit_woodwork: ['shots', 'hit_woodwork'],
};
const RANGES = {possession: [0, 100], xg: [0, 10], big_chances: [0, 20], shots: [0, 60], shots_on_target: [0, 30], saves: [0, 25], corners: [0, 30], fouls: [0, 50], yellow_cards: [0, 12], red_cards: [0, 5], free_kicks: [0, 60], passes: [0, 1500], accurate_passes: [0, 1500], tackles: [0, 80], shots_off_target: [0, 40], blocked_shots: [0, 30], shots_inside_box: [0, 50], shots_outside_box: [0, 40], hit_woodwork: [0, 6]};

export function normalizeMatch(raw) {
  const sc = raw?.score ?? {};
  return {
    id: String(raw?.id ?? ''), competition_id: String(raw?.competition_id ?? ''), season_id: String(raw?.season_id ?? ''),
    utc_date: Date.parse(raw?.utc_date ?? '') || 0, status: String(raw?.status ?? ''), matchday: int(raw?.matchday), stage: raw?.stage ?? null,
    home_team_id: String(raw?.home_team?.id ?? ''), home_name: String(raw?.home_team?.name ?? ''), away_team_id: String(raw?.away_team?.id ?? ''), away_name: String(raw?.away_team?.name ?? ''),
    home_score: int(sc.home), away_score: int(sc.away), xg_available: raw?.xg_available == null ? null : raw.xg_available ? 1 : 0,
    extra: {regulation: sc.regulation ?? null, after_extra_time: sc.after_extra_time ?? null, penalty_shootout: sc.penalty_shootout ?? null, went_to_extra_time: sc.went_to_extra_time ?? null, went_to_penalties: sc.went_to_penalties ?? null, winner: sc.winner ?? null, venue: raw?.venue ?? null, referee: raw?.referee ?? null},
  };
}
export function validateMatch(m) {
  const issues = [];
  if (!/^mt_/.test(m.id)) issues.push('bad id');
  if (!/^tm_/.test(m.home_team_id) || !/^tm_/.test(m.away_team_id)) issues.push('bad team id');
  if (m.home_team_id && m.home_team_id === m.away_team_id) issues.push('same team both sides');
  if (!m.utc_date) issues.push('no kickoff');
  if (m.status === 'finished') {
    for (const k of ['home_score', 'away_score']) if (m[k] == null) issues.push(`finished without ${k}`); else if (m[k] < 0 || m[k] > 15) issues.push(`${k} out of range`);
  }
  return issues;
}
export function normalizeStats(json) {
  const data = json?.data ?? {}, out = {};
  for (const [k, [g, f]] of Object.entries(STAT_FIELDS)) {
    const item = data[g]?.[f];
    out[k] = item == null ? null : {all: pair(item.all), first_half: pair(item.first_half), second_half: pair(item.second_half)};
  }
  return {detailed: json?.meta?.detailed_stats ?? null, stats: out};
}
export function validateStats({detailed, stats}) {
  const issues = [];
  for (const [k, v] of Object.entries(stats)) for (const p of ['all', 'first_half', 'second_half']) for (const side of ['home', 'away']) {
    const x = v?.[p]?.[side]; if (x == null) continue;
    const [lo, hi] = RANGES[k];
    if (x < lo || x > hi) issues.push(`${k}.${p}.${side} out of range (${x})`);
    if (k !== 'xg' && k !== 'possession' && !Number.isInteger(x)) issues.push(`${k}.${p}.${side} not an integer`);
  }
  const all = k => stats[k]?.all;
  const pos = all('possession');
  if (pos?.home != null && pos?.away != null && Math.abs(pos.home + pos.away - 100) > 2) issues.push('possession does not sum to 100');
  for (const side of ['home', 'away']) {
    if (all('shots')?.[side] != null && all('shots_on_target')?.[side] != null && all('shots_on_target')[side] > all('shots')[side]) issues.push(`${side} shots on target exceed shots`);
    for (const k of ['corners', 'yellow_cards', 'red_cards', 'shots', 'fouls']) {
      const v = stats[k]; const a = v?.all?.[side], h1 = v?.first_half?.[side], h2 = v?.second_half?.[side];
      if (a != null && h1 != null && h2 != null && h1 + h2 !== a) issues.push(`${k} halves do not sum (${side})`);
    }
  }
  if (detailed === 'available' && all('corners') == null && all('shots') == null) issues.push('detailed stats claimed but empty');
  return issues;
}
/** Which model families a stored stats row can support (missing is never counted as zero). */
export function familiesPresent(stats) {
  const has = k => stats?.[k]?.all?.home != null && stats?.[k]?.all?.away != null;
  return {corners: has('corners'), cards: has('yellow_cards') && has('red_cards'), fouls: has('fouls'), shots: has('shots') && has('shots_on_target'), xg: has('xg')};
}

// ------------------------------------------------------------------------------------------------------------- handlers
async function saveMatches(s, list, rawId) {
  let saved = 0, quarantined = 0;
  for (const raw of list) {
    const m = normalizeMatch(raw), issues = validateMatch(m);
    if (!m.id) continue;
    const {extra, ...row} = m;
    await s.upsert('tsa_matches', {...row, state: issues.length ? 'quarantined' : 'ok', issues: JSON.stringify(issues), payload: JSON.stringify(extra), raw_id: rawId, schema_version: TSA_SCHEMA, fetched_at: s.now()});
    saved++; if (issues.length) quarantined++;
  }
  return {saved, quarantined};
}
/** Executes one leased task. Returns the queue state to record. */
export async function runTask(s, client, task, summary) {
  const p = task.params;
  if (task.kind === 'coverage') {
    const r = await client.get(`/coverage/leagues/${task.target}`, {}, task.id);
    if (r.status !== 200 || !r.json) return {state: r.status === 404 ? 'unavailable' : 'failed', error: `${r.status} ${r.code ?? ''}`.trim(), rawId: r.rawId};
    const d = r.json.data ?? {};
    for (const se of d.seasons ?? []) {
      const dt = se.data_types ?? {}, pct = k => dt[k]?.coverage_pct == null ? null : Number(dt[k].coverage_pct);
      await s.upsert('tsa_coverage', {id: `${d.id}:${se.id}`, competition_id: String(d.id ?? task.target), name: d.name ?? null, season_name: se.name ?? se.year ?? null, status: se.status ?? null, finished: int(se.events?.finished), total: int(se.events?.total), team_stats_pct: pct('team_stats'), xg_pct: pct('xg'), lineups_pct: pct('lineups'), player_stats_pct: pct('player_stats'), payload: JSON.stringify(se), raw_id: r.rawId, fetched_at: s.now()});
    }
    summary.coverage = (summary.coverage ?? 0) + 1;
    return {state: 'done', rawId: r.rawId};
  }
  if (task.kind === 'season') { // match list page: competition_id + season_id, finished only, 100 per page
    const r = await client.get('/football/matches', {competition_id: p.competition_id, season_id: task.target, status: 'finished', per_page: 100, page: p.page ?? 1}, task.id);
    if (r.status === 400 && r.code === 'PAGE_OUT_OF_RANGE') return {state: 'done', error: 'page out of range', rawId: r.rawId};
    if (r.status !== 200 || !Array.isArray(r.json?.data)) return {state: 'failed', error: `${r.status} ${r.code ?? (r.json ? 'MALFORMED' : '')}`.trim(), rawId: r.rawId};
    const list = r.json.data ?? [], meta = r.json.meta ?? r.json.pagination ?? {};
    const res = await saveMatches(s, list, r.rawId);
    summary.matches = (summary.matches ?? 0) + res.saved; summary.matchesQuarantined = (summary.matchesQuarantined ?? 0) + res.quarantined;
    if ((p.page ?? 1) === 1) for (let pg = 2; pg <= Number(meta.total_pages ?? 1); pg++) await enqueue(s, {kind: 'season', target: task.target, params: {...p, page: pg}, priority: task.priority});
    if (p.stats) for (const raw of list) if (raw?.status === 'finished' && /^mt_/.test(String(raw.id))) await enqueue(s, {kind: 'stats', target: String(raw.id), priority: task.priority + 10});
    return {state: 'done', rawId: r.rawId};
  }
  if (task.kind === 'stats') {
    const r = await client.get(`/football/matches/${task.target}/stats`, {}, task.id);
    if (r.status === 404 && r.code === 'STATS_NOT_AVAILABLE_AT_SOURCE') {
      await s.upsert('tsa_match_stats', {id: task.target, detailed: 'unavailable', state: 'unavailable', issues: '[]', stats: '{}', raw_id: r.rawId, schema_version: TSA_SCHEMA, fetched_at: s.now()});
      summary.statsUnavailable = (summary.statsUnavailable ?? 0) + 1; return {state: 'unavailable', error: r.code, rawId: r.rawId};
    }
    if (r.status === 409 && r.code === 'MATCH_IS_LIVE') return {state: 'pending', error: r.code, notBefore: s.now() + 3 * 3600000, rawId: r.rawId};
    if (r.status !== 200 || !r.json?.data || !r.json?.meta) return {state: 'failed', error: `${r.status} ${r.code ?? 'MALFORMED'}`.trim(), rawId: r.rawId};
    const n = normalizeStats(r.json), issues = validateStats(n);
    await s.upsert('tsa_match_stats', {id: task.target, detailed: n.detailed, state: issues.length ? 'quarantined' : 'ok', issues: JSON.stringify(issues), stats: JSON.stringify(n.stats), raw_id: r.rawId, schema_version: TSA_SCHEMA, fetched_at: s.now()});
    summary.stats = (summary.stats ?? 0) + 1; if (issues.length) summary.statsQuarantined = (summary.statsQuarantined ?? 0) + 1;
    return {state: 'done', rawId: r.rawId};
  }
  return {state: 'failed', error: `unknown task kind ${task.kind}`};
}

/** Works the queue until it is empty, the run ends or collection must stop. Never throws for an expected stop. */
export async function collect(s, client, {owner = client.worker, stopAt = Infinity, kinds = null, maxTaskAttempts = 3} = {}) {
  const summary = {tasks: 0};
  try {
    while (s.now() < stopAt && !client.stopRequested) {
      const task = await leaseTask(s, owner, {kinds});
      if (!task) { summary.queueEmpty = true; break; }
      if (task.attempts > maxTaskAttempts) { await finishTask(s, task, owner, 'failed', {error: 'too many attempts'}); continue; }
      let r;
      try { r = await runTask(s, client, task, summary); }
      catch (e) { await releaseLeases(s, owner); throw e; }
      if (r.state === 'failed' && task.attempts < maxTaskAttempts && /TRANSIENT|TIMEOUT|NETWORK|MALFORMED|^5\d\d/.test(r.error ?? '')) r = {...r, state: 'pending', notBefore: s.now() + 10 * MIN};
      await finishTask(s, task, owner, r.state, {error: r.error ?? null, rawId: r.rawId ?? null, notBefore: r.notBefore ?? null});
      summary.tasks++;
    }
  } catch (e) {
    if (!(e instanceof TsaStop)) throw e;
    summary.stoppedBecause = e.message; summary.stopCode = e.code;
  } finally { await releaseLeases(s, owner); }
  summary.requests = client.requests; summary.byStatus = client.byStatus;
  return summary;
}

// --------------------------------------------------------------------------------------------------- cross-provider checks
const norm = x => String(x ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/\b(fc|afc|cf|sc|ac|ssc|as|us|rc|club|calcio|de|the|1\.|vfb|vfl|tsg|sv|fsv|bv|bsc|sk|cd|ud|rcd|ca)\b/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const ALIASES = [[/\bman\b/g, 'manchester'], [/\butd\b/g, 'united'], [/\bspurs\b/g, 'tottenham'], [/\bwolves\b/g, 'wolverhampton'], [/\bnott m\b|\bnottm\b/g, 'nottingham'], [/\bsheff\b/g, 'sheffield'], [/\bqpr\b/g, 'queens park rangers']];
export const teamTokens = x => { let t = norm(x); for (const [r, v] of ALIASES) t = t.replace(r, v); return t.split(' ').filter(Boolean); };
/** Same team when every token of the shorter name appears in the longer one ("Newcastle" ~ "Newcastle United", but
 *  "Manchester City" !~ "Leicester City": shared generic words such as City or United never match on their own). */
/*  A youth, reserve or women's side is a different team: the marker sets must be identical ("Sabah FK" !~ "Sabah FK U19"). */
const SIDE_MARKER = /^(u\d{2}|ii|iii|b|w|women|womens|ladies|femenino|feminin|femminile|frauen|reserves|youth|juniors?|academy)$/;
const markers = t => t.filter(x => SIDE_MARKER.test(x)).sort().join(' ');
export const teamMatch = (a, b) => { const x = teamTokens(a), y = teamTokens(b); if (!x.length || !y.length || markers(x) !== markers(y)) return false; const [short, long] = x.length <= y.length ? [x, new Set(y)] : [y, new Set(x)]; return short.every(t => long.has(t)); };
/**
 * Compares stored TheStatsAPI matches of a season with other providers' records of the same match (same calendar day,
 * both team names agree): scores against any provider, corners and cards against 5DollarFootballAPI where it has them.
 * A score disagreement quarantines the TheStatsAPI record (corner/card differences are recorded, not quarantined); it
 * never changes the other provider's data. Checks are derived records: each run replaces them and recomputes the state.
 */
export async function crossCheck(s, seasonId) {
  const out = {matches: 0, scoreCompared: 0, scoreAgree: 0, scoreDisagree: 0, cornersCompared: 0, cornersAgree: 0, cardsCompared: 0, cardsAgree: 0, unmatched: 0};
  const rows = await s.all("SELECT m.*, st.stats FROM tsa_matches m LEFT JOIN tsa_match_stats st ON st.id=m.id WHERE m.season_id=? AND m.status='finished'", seasonId);
  for (const m of rows) {
    out.matches++;
    await s.run('DELETE FROM tsa_checks WHERE match_id=?', m.id);
    const day = Math.floor(Number(m.utc_date) / 86400000) * 86400000;
    const cands = (await s.all('SELECT id,provider,home_score,away_score,payload FROM fixtures WHERE starts_at>=? AND starts_at<? AND home_score IS NOT NULL', day - 86400000, day + 2 * 86400000))
      .map(f => ({...f, p: JSON.parse(f.payload)})).filter(f => teamMatch(f.p.home?.name, m.home_name) && teamMatch(f.p.away?.name, m.away_name));
    const own = validateMatch({...m, home_score: m.home_score == null ? null : Number(m.home_score), away_score: m.away_score == null ? null : Number(m.away_score), utc_date: Number(m.utc_date)});
    const setState = async problems => { const issues = [...own, ...problems]; await s.run('UPDATE tsa_matches SET state=?, issues=? WHERE id=?', issues.length ? 'quarantined' : 'ok', JSON.stringify(issues), m.id); };
    if (!cands.length) { out.unmatched++; await setState([]); continue; }
    const st = m.stats ? JSON.parse(m.stats) : {}, problems = [];
    for (const f of cands) {
      out.scoreCompared++;
      const agree = Number(f.home_score) === Number(m.home_score) && Number(f.away_score) === Number(m.away_score);
      if (agree) out.scoreAgree++; else { out.scoreDisagree++; problems.push(`score differs from ${f.provider}`); }
      await s.upsert('tsa_checks', {id: `${m.id}:score:${f.id}`, match_id: m.id, kind: 'score', other_provider: f.provider, other_id: f.id, outcome: agree ? 'agree' : 'disagree', detail: JSON.stringify({tsa: [m.home_score, m.away_score], other: [f.home_score, f.away_score]}), checked_at: s.now()});
      if (f.provider !== 'fivedollar') continue;
      for (const [kind, ours, theirs] of [['corners', st.corners?.all, f.p.corners], ['cards', st.yellow_cards?.all, f.p.cards ? {home: f.p.cards.home?.yellow, away: f.p.cards.away?.yellow} : null]]) {
        if (ours?.home == null || theirs?.home == null) continue;
        out[`${kind}Compared`]++;
        const ok = Number(ours.home) === Number(theirs.home) && Number(ours.away) === Number(theirs.away);
        if (ok) out[`${kind}Agree`]++;
        await s.upsert('tsa_checks', {id: `${m.id}:${kind}:${f.id}`, match_id: m.id, kind, other_provider: f.provider, other_id: f.id, outcome: ok ? 'agree' : 'disagree', detail: JSON.stringify({tsa: ours, other: theirs}), checked_at: s.now()});
      }
    }
    await setState(problems);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------- completeness/ops
/** Field-by-field completeness of a season: never calls a season complete just because its loaded matches finished. */
export async function seasonCompleteness(s, seasonId) {
  const cov = await s.one('SELECT * FROM tsa_coverage WHERE id LIKE ?', `%:${seasonId}`);
  const matches = await s.all("SELECT m.id, m.state, st.state sst, st.detailed, st.stats FROM tsa_matches m LEFT JOIN tsa_match_stats st ON st.id=m.id WHERE m.season_id=? AND m.status='finished'", seasonId);
  const fam = {corners: 0, cards: 0, fouls: 0, shots: 0, xg: 0};
  let statsRows = 0, unavailable = 0, quarantined = 0, detailedAvailable = 0;
  for (const m of matches) {
    if (m.state === 'quarantined' || m.sst === 'quarantined') quarantined++;
    if (m.sst === 'unavailable') unavailable++;
    if (!m.sst || m.sst === 'unavailable') continue;
    statsRows++; if (m.detailed === 'available') detailedAvailable++;
    const f = familiesPresent(JSON.parse(m.stats)); for (const k of Object.keys(fam)) if (f[k]) fam[k]++;
  }
  const expected = cov?.finished == null ? null : Number(cov.finished);
  return {seasonId, seasonName: cov?.season_name ?? null, providerFinished: expected, providerTotal: cov?.total == null ? null : Number(cov.total), matchesStored: matches.length, statsStored: statsRows, statsUnavailableAtSource: unavailable, detailedAvailable, quarantined, families: fam,
    matchListComplete: expected != null && matches.length >= expected, statsComplete: expected != null && statsRows + unavailable >= expected};
}
/** Private ops view: reads stored metrics only; never calls the provider. */
export async function tsaOpsView(s) {
  const budget = await s.one("SELECT id,quota,reserve,used,server_remaining,obs_used,reset_at,cutoff_at,state,reason,updated_at FROM tsa_budget WHERE id='trial'").catch(() => null);
  if (!budget) return {configured: false};
  const queue = await s.all('SELECT kind,state,COUNT(*) n FROM tsa_queue GROUP BY 1,2 ORDER BY 1,2');
  const requests = await s.all('SELECT status,code,COUNT(*) n FROM tsa_requests GROUP BY 1,2 ORDER BY 3 DESC');
  const last = await s.one('SELECT path,status,code,finished_at FROM tsa_requests ORDER BY ordinal DESC LIMIT 1');
  const seasons = (await s.all("SELECT DISTINCT season_id FROM tsa_matches")).map(r => r.season_id);
  const raw = await s.one('SELECT COUNT(*) n, SUM(bytes) bytes, SUM(LENGTH(body_gz)) stored FROM tsa_raw');
  return {configured: true, budget, queue, requests, lastRequest: last, raw, seasons: await Promise.all(seasons.map(id => seasonCompleteness(s, id)))};
}
