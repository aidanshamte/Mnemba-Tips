// BALLDONTLIE ALL-ACCESS trial collector (2026-12): historical NBA, LaLiga and Champions League data, collected once
// and kept as raw evidence. Runs manually on the mnemba-import job; visitors and scheduled jobs never call it.
//
// - Trial limit is 5 requests/minute for the whole account, shared with production's live scores and sync. Every
//   collector request takes a slot in the same per-minute counter production uses (source_request_usage,
//   'balldontlie', 'm:<minute>') but only while fewer than COLLECT_CAP slots are taken. Production always keeps
//   at least 2 slots a minute, 3 while an NBA game is live. Requests are also spaced 20 s apart.
// - Collection stops for good (state 'stopped') at the first 401: the docs use 401 for "your tier does not have
//   access", which is what the end of the trial looks like. It also stops at the persistent cutoff, which can only
//   move earlier. Production's free endpoints (teams, games) are a separate code path and keep working.
// - Each response body is stored gzip-compressed with its path, parameters, status and a sha256 checksum.
//   Normalisation happens later, from raw, at no request cost.
import {createHash, randomUUID} from 'node:crypto';
import {gzipSync, gunzipSync} from 'node:zlib';
import {BDL} from './balldontlie.mjs';

export const BDL_API = 'https://api.balldontlie.io';
export const BDL_SCHEMA = 'bdl-1';
const MIN = 60000;
export const COLLECT_CAP = 3, COLLECT_CAP_LIVE = 2, SPACING_MS = 20000;

export const bdlCollectMigration = [
  // compute_*: seconds of collector run time approved (cap) and spent (used); a restart can never raise the cap.
  `CREATE TABLE IF NOT EXISTS bdl_collect_state (id TEXT PRIMARY KEY, cutoff_at INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT, used INTEGER NOT NULL DEFAULT 0, compute_cap_s INTEGER NOT NULL, compute_used_s INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS bdl_requests (id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL, worker TEXT NOT NULL, task_id TEXT, path TEXT NOT NULL, params TEXT NOT NULL, reserved_at INTEGER NOT NULL, finished_at INTEGER, status INTEGER, ms INTEGER, raw_id TEXT)`,
  `CREATE TABLE IF NOT EXISTS bdl_raw (id TEXT PRIMARY KEY, path TEXT NOT NULL, params TEXT NOT NULL, fetched_at INTEGER NOT NULL, status INTEGER NOT NULL, schema_version TEXT NOT NULL, bytes INTEGER NOT NULL, body_gz TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS bdl_queue (id TEXT PRIMARY KEY, lane TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, params TEXT NOT NULL, priority INTEGER NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until INTEGER, not_before INTEGER, last_error TEXT, raw_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS bdl_entities (id TEXT PRIMARY KEY, league TEXT NOT NULL, season INTEGER, ext_id TEXT NOT NULL, starts_at INTEGER, status TEXT, raw_id TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
  // Weighted rotation between lanes (football, basketball): the lane with the lowest served/weight goes next.
  `CREATE TABLE IF NOT EXISTS bdl_lanes (lane TEXT PRIMARY KEY, weight INTEGER NOT NULL, served INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS bdl_planned (entity_id TEXT NOT NULL, path TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY(entity_id, path))`,
  `CREATE INDEX IF NOT EXISTS bdl_queue_pick ON bdl_queue(lane, state, priority, id)`,
  `CREATE INDEX IF NOT EXISTS bdl_entities_league ON bdl_entities(league, season, starts_at)`,
];

export class BdlStop extends Error { constructor(reason, code) { super(reason); this.name = 'BdlStop'; this.code = code; } }

// ----------------------------------------------------------------------------------------------------------- state
/** Creates the state row once; later calls can only move the cutoff earlier. */
export async function ensureCollectState(s, {cutoffAt, computeCapSeconds, id = 'trial'}) {
  if (!(cutoffAt > 0)) throw new BdlStop('A trial cutoff is required', 'NO_CUTOFF');
  if (!(computeCapSeconds > 0)) throw new BdlStop('A compute cap is required', 'NO_COMPUTE_CAP');
  await s.run(`INSERT INTO bdl_collect_state(id,cutoff_at,state,used,compute_cap_s,compute_used_s,updated_at) VALUES(?,?,'run',0,?,0,?) ON CONFLICT(id) DO NOTHING`, id, cutoffAt, computeCapSeconds, s.now());
  await s.run('UPDATE bdl_collect_state SET cutoff_at=CASE WHEN cutoff_at<? THEN cutoff_at ELSE ? END, compute_cap_s=CASE WHEN compute_cap_s<? THEN compute_cap_s ELSE ? END, updated_at=? WHERE id=?', cutoffAt, cutoffAt, computeCapSeconds, computeCapSeconds, s.now(), id);
  for (const [lane, weight] of Object.entries(LANE_WEIGHTS)) await s.run('INSERT INTO bdl_lanes(lane,weight,served) VALUES(?,?,0) ON CONFLICT(lane) DO NOTHING', lane, weight);
  return s.one('SELECT * FROM bdl_collect_state WHERE id=?', id);
}
export async function setCollectState(s, state, reason, id = 'trial') {
  if (!['run', 'paused', 'stopped'].includes(state)) throw new Error('Invalid collection state');
  // A stop caused by lost access is final: resuming needs a new state row, i.e. a deliberate decision.
  const cur = await s.one('SELECT state, reason FROM bdl_collect_state WHERE id=?', id);
  if (state === 'run' && cur?.state === 'stopped' && /^access ended/.test(cur.reason ?? '')) throw new BdlStop('Access ended; collection cannot be resumed', 'ACCESS_ENDED');
  await s.run('UPDATE bdl_collect_state SET state=?, reason=?, updated_at=? WHERE id=?', state, reason ?? null, s.now(), id);
}
async function reserveOrdinal(s, id = 'trial') {
  const now = s.now();
  const row = await s.one(`UPDATE bdl_collect_state SET used=used+1, updated_at=? WHERE id=? AND state='run' AND cutoff_at>? RETURNING used`, now, id, now);
  if (row) return {ordinal: Number(row.used)};
  const st = await s.one('SELECT * FROM bdl_collect_state WHERE id=?', id);
  if (!st) return {refused: 'no collection state'};
  if (st.state !== 'run') return {refused: `collection ${st.state}${st.reason ? `: ${st.reason}` : ''}`};
  return {refused: 'trial cutoff reached'};
}

/** Takes a slot in production's per-minute counter only while fewer than `cap` are taken. */
export async function reserveCollectSlot(s, cap) {
  const m = Math.floor(s.now() / MIN);
  return Boolean(await s.one('INSERT INTO source_request_usage(source_id,day,used) VALUES(?,?,1) ON CONFLICT(source_id,day) DO UPDATE SET used=source_request_usage.used+1 WHERE source_request_usage.used<? RETURNING used', BDL, `m:${m}`, cap));
}
async function liveGames(s) {
  try { return Number((await s.one("SELECT COUNT(*) n FROM basketball_games WHERE status IN ('LIVE','HT')"))?.n ?? 0); } catch { return 0; }
}

/** Seconds of run time this execution may use: the smaller of the request and what is left of the approved cap. */
export async function computeAllowance(s, wantedSeconds, id = 'trial') {
  const st = await s.one('SELECT compute_cap_s, compute_used_s FROM bdl_collect_state WHERE id=?', id);
  return Math.max(0, Math.min(wantedSeconds, Number(st.compute_cap_s) - Number(st.compute_used_s)));
}
export async function recordCompute(s, seconds, id = 'trial') {
  await s.run('UPDATE bdl_collect_state SET compute_used_s=compute_used_s+?, updated_at=? WHERE id=?', Math.max(0, Math.ceil(seconds)), s.now(), id);
}
export const LANE_WEIGHTS = {football: 55, basketball: 45};
const BASKETBALL = /^\/(v1|v2|nba|wnba|euroleague|ncaab|ncaaw)\//;
export const laneOf = path => BASKETBALL.test(path) ? 'basketball' : 'football';

// ------------------------------------------------------------------------------------------------------------- raw
const sha = x => createHash('sha256').update(x).digest('hex');
export async function saveRaw(s, {path, params, status, body}) {
  const id = sha(`${path}?${params}\n${body}`);
  await s.run('INSERT INTO bdl_raw(id,path,params,fetched_at,status,schema_version,bytes,body_gz) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING',
    id, path, params, s.now(), status, BDL_SCHEMA, Buffer.byteLength(body), gzipSync(body).toString('base64'));
  return id;
}
export async function readRaw(s, id) {
  const r = await s.one('SELECT * FROM bdl_raw WHERE id=?', id);
  if (!r) return null;
  const body = gunzipSync(Buffer.from(r.body_gz, 'base64')).toString('utf8');
  if (sha(`${r.path}?${r.params}\n${body}`) !== id) throw new Error(`Raw response ${id.slice(0, 12)} failed its checksum`);
  return {...r, body, json: JSON.parse(body)};
}

// ---------------------------------------------------------------------------------------------------------- client
/** Query string with array parameters written as name[]=v (as the docs do). */
export function queryString(q = {}) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) {
    if (v == null) continue;
    if (Array.isArray(v)) for (const x of v) u.append(`${k}[]`, String(x)); else u.append(k, String(v));
  }
  return u.toString();
}
const sleepReal = ms => new Promise(r => setTimeout(r, ms));

export class BdlCollector {
  constructor(s, {key, fetch = globalThis.fetch, sleep = sleepReal, worker = randomUUID(), maxRequests = Infinity, timeoutMs = 30000, spacingMs = SPACING_MS, random = Math.random} = {}) {
    if (!key) throw new BdlStop('BALLDONTLIE_API_KEY is missing', 'NO_KEY');
    Object.assign(this, {s, fetch, sleep, worker, maxRequests, timeoutMs, spacingMs, random});
    Object.defineProperty(this, 'key', {value: key, enumerable: false});
    this.requests = 0; this.byStatus = {}; this.stopRequested = false; this.lastAt = -Infinity; this.waitedMs = 0;
  }
  async slot() {
    for (let w = 0; ; w++) {
      if (this.stopRequested) throw new BdlStop('stop requested', 'STOP');
      const gap = this.lastAt + this.spacingMs - this.s.now();
      if (gap > 0) { await this.sleep(gap); this.waitedMs += gap; continue; }
      const cap = await liveGames(this.s) ? COLLECT_CAP_LIVE : COLLECT_CAP;
      if (await reserveCollectSlot(this.s, cap)) return;
      if (w > 30) throw new BdlStop('shared minute window stayed full', 'WINDOW');
      const ms = MIN - (this.s.now() % MIN) + 1000; await this.sleep(ms); this.waitedMs += ms;
    }
  }
  async get(path, query = {}, taskId = null) {
    const qs = queryString(query);
    for (let attempt = 0; ; attempt++) {
      if (this.requests >= this.maxRequests) throw new BdlStop('per-run request limit reached', 'RUN_LIMIT');
      await this.slot();
      const r = await reserveOrdinal(this.s);
      if (r.refused) throw new BdlStop(r.refused, 'STATE');
      this.requests++; this.lastAt = this.s.now();
      const reqId = randomUUID(), t0 = Date.now();
      await this.s.run('INSERT INTO bdl_requests(id,ordinal,worker,task_id,path,params,reserved_at) VALUES(?,?,?,?,?,?,?)', reqId, r.ordinal, this.worker, taskId, path, qs, this.s.now());
      let res = null, body = '';
      try {
        const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), this.timeoutMs);
        try { res = await this.fetch(`${BDL_API}${path}${qs ? `?${qs}` : ''}`, {headers: {Authorization: this.key, Accept: 'application/json'}, signal: ctl.signal}); body = await res.text(); }
        finally { clearTimeout(timer); }
      } catch { res = null; }
      const status = res?.status ?? 0;
      const rawId = res ? await saveRaw(this.s, {path, params: qs, status, body}) : null;
      await this.s.run('UPDATE bdl_requests SET finished_at=?, status=?, ms=?, raw_id=? WHERE id=?', this.s.now(), status, Date.now() - t0, rawId, reqId);
      this.byStatus[status] = (this.byStatus[status] ?? 0) + 1;
      let json = null; try { json = body ? JSON.parse(body) : null; } catch { json = null; }
      if (status >= 200 && status < 300 && json) return {status, json, rawId};
      if (status === 401) { // tier lacks access: the trial is over (or was never active). Final.
        await setCollectState(this.s, 'stopped', `access ended (401 on ${path})`);
        throw new BdlStop(`access ended (401 on ${path})`, 'ACCESS_ENDED');
      }
      if (status === 429) { // rate limited: someone else used the window. Back off, bounded; never retry fast.
        if (attempt >= 3) throw new BdlStop('rate limited repeatedly', 'RATE_LIMITED');
        const wait = Math.min(Math.max(Number(res?.headers?.get?.('retry-after')) || 60, 30), 300) * 1000;
        await this.sleep(wait); this.waitedMs += wait; continue;
      }
      if ([400, 404, 406].includes(status)) return {status, json, rawId};
      if (attempt >= 2) return {status, json, rawId, transient: true};
      await this.sleep(Math.round(2 ** attempt * 5000 * (0.5 + this.random())));
    }
  }
}

// ----------------------------------------------------------------------------------------------------------- queue
const taskKey = (kind, target, cursor) => `${kind}:${target}${cursor ? `:c${cursor}` : ''}`;
/** params: {path, query, cursor?, entity?: {league, season}} */
export async function enqueue(s, {kind = 'list', target, params, priority = 50}) {
  const id = taskKey(kind, target, params.cursor);
  await s.run(`INSERT INTO bdl_queue(id,lane,kind,target,params,priority,state,created_at,updated_at) VALUES(?,?,?,?,?,?,'pending',?,?) ON CONFLICT(id) DO NOTHING`, id, laneOf(params.path), kind, target, JSON.stringify(params), priority, s.now(), s.now());
  return id;
}
export async function leaseTask(s, owner, {ttl = 10 * MIN} = {}) {
  const now = s.now(), ready = `(state='pending' OR (state='leased' AND lease_until<?)) AND (not_before IS NULL OR not_before<=?)`;
  // Weighted rotation: of the lanes with ready work, the one furthest behind its share goes next.
  const lanes = await s.all(`SELECT l.lane, l.weight, l.served FROM bdl_lanes l WHERE EXISTS (SELECT 1 FROM bdl_queue q WHERE q.lane=l.lane AND ${ready.replace(/state|lease_until|not_before/g, m => `q.${m}`)})`, now, now);
  lanes.sort((a, b) => Number(a.served) / Number(a.weight) - Number(b.served) / Number(b.weight) || a.lane.localeCompare(b.lane));
  for (const {lane} of lanes) for (let i = 0; i < 5; i++) {
    const cand = await s.one(`SELECT id FROM bdl_queue WHERE lane=? AND ${ready} ORDER BY priority, id LIMIT 1`, lane, now, now);
    if (!cand) break;
    const got = await s.one(`UPDATE bdl_queue SET state='leased', lease_owner=?, lease_until=?, attempts=attempts+1, updated_at=? WHERE id=? AND ${ready} RETURNING *`, owner, now + ttl, now, cand.id, now, now);
    if (got) { await s.run('UPDATE bdl_lanes SET served=served+1 WHERE lane=?', lane); return {...got, params: JSON.parse(got.params)}; }
  }
  return null;
}
async function finishTask(s, task, owner, state, {error = null, rawId = null, notBefore = null} = {}) {
  await s.run('UPDATE bdl_queue SET state=?, lease_owner=NULL, lease_until=NULL, last_error=?, raw_id=COALESCE(?,raw_id), not_before=?, updated_at=? WHERE id=? AND lease_owner=?', state, error, rawId, notBefore, s.now(), task.id, owner);
}
export async function releaseLeases(s, owner) {
  await s.run(`UPDATE bdl_queue SET state='pending', lease_owner=NULL, lease_until=NULL, attempts=CASE WHEN attempts>0 THEN attempts-1 ELSE 0 END, updated_at=? WHERE lease_owner=? AND state='leased'`, s.now(), owner);
}

// -------------------------------------------------------------------------------------------------------- entities
// A full timestamp when the provider gives one; a bare date counts as the end of that day (never settles early).
const startOf = r => { for (const v of [r.datetime, r.date_time, r.kickoff, r.start_time, r.utc_date, r.date]) { if (v == null) continue; const x = String(v); if (/^\d{4}-\d{2}-\d{2}$/.test(x)) return Date.parse(`${x}T23:59:59Z`); const t = Date.parse(x); if (Number.isFinite(t)) return t; } return null; };
async function saveEntities(s, entity, rows, rawId) {
  let n = 0;
  for (const r of rows) {
    if (r?.id == null) continue;
    // The row's own season wins: some leagues ignore the season filter (Bundesliga, 2026-12-08).
    await s.upsert('bdl_entities', {id: `${entity.league}:${r.id}`, league: entity.league, season: Number.isInteger(r.season) ? r.season : entity.season ?? null, ext_id: String(r.id), starts_at: startOf(r), status: String(r.status_state ?? r.status ?? ''), raw_id: rawId, updated_at: s.now()});
    n++;
  }
  return n;
}

/**
 * Enqueues batched follow-up requests (e.g. team_match_stats by match_ids[]) for finished entities not yet planned
 * for that path. Finished = kicked off more than `settledMs` ago and status matching `finalPattern`.
 */
export async function planBatches(s, {league, season = null, path, idParam, batch, priority, query = {}, finalPattern = /final|finish|full|ft|complete|ended/i, settledMs = 6 * 3600000}) {
  const rows = await s.all(`SELECT e.id, e.ext_id, e.status, e.starts_at FROM bdl_entities e LEFT JOIN bdl_planned p ON p.entity_id=e.id AND p.path=? WHERE e.league=?${season == null ? '' : ' AND e.season=?'} AND p.entity_id IS NULL AND e.starts_at IS NOT NULL AND e.starts_at<? ORDER BY e.starts_at, e.id`,
    path, league, ...(season == null ? [] : [season]), s.now() - settledMs);
  const due = rows.filter(r => finalPattern.test(r.status ?? ''));
  let tasks = 0;
  for (let i = 0; i < due.length; i += batch) {
    const part = due.slice(i, i + batch), ids = part.map(r => r.ext_id);
    const target = `${path}:${ids[0]}-${ids.at(-1)}:${ids.length}`;
    const taskId = await enqueue(s, {kind: 'list', target, params: {path, query: {...query, [idParam]: ids, per_page: 100}}, priority});
    for (const r of part) await s.run('INSERT INTO bdl_planned(entity_id,path,task_id) VALUES(?,?,?) ON CONFLICT(entity_id,path) DO NOTHING', r.id, path, taskId);
    tasks++;
  }
  return {entities: due.length, skippedNotFinal: rows.length - due.length, tasks};
}

// ------------------------------------------------------------------------------------------------------------ plan
/** Seed lists. Season = start year (2025 = 2025-26). Priorities: lower first. */
// Football competitions BALLDONTLIE documents (2026-12-08). Season = start year (2025 = 2025-26); MLS and the World
// Cup use the calendar year. `param` is how each league's matches endpoint takes the season.
export const FOOTBALL_LEAGUES = [
  {league: 'laliga', base: '/laliga/v1', param: 'season', recent: [2026, 2025], older: [2024, 2023]},
  {league: 'ucl', base: '/ucl/v1', param: 'seasons', recent: [2026, 2025], older: [2024, 2023]},
  {league: 'epl', base: '/epl/v2', param: 'season', recent: [2026, 2025], older: [2024, 2023]},
  {league: 'seriea', base: '/seriea/v1', param: 'seasons', recent: [2026, 2025], older: [2024, 2023]},
  {league: 'bundesliga', base: '/bundesliga/v1', param: 'seasons', recent: [2026, 2025], older: [2024, 2023]},
  {league: 'ligue1', base: '/ligue1/v1', param: 'seasons', recent: [2026, 2025], older: [2024, 2023]},
  {league: 'mls', base: '/mls/v1', param: 'season', recent: [2026, 2025], older: [2024]},
  {league: 'fifa', base: '/fifa/worldcup/v1', param: 'seasons', recent: [2026, 2022], older: [2018]},
];
const seasonQuery = (l, season) => ({[l.param]: l.param === 'seasons' ? [season] : season, per_page: 100});
const matchList = (l, season, priority) => ({target: `${l.league}-matches-${season}`, params: {path: `${l.base}/matches`, query: seasonQuery(l, season), entity: {league: l.league, season}}, priority});
const nbaList = (what, path, season, priority, extra = {}) => ({target: `nba-${what}-${season}`, params: {path, query: {seasons: [season], per_page: 100, ...extra}, ...(what === 'games' ? {entity: {league: 'nba', season}} : {})}, priority});
/** One page of another basketball league's games: an inventory of access and fields, nothing more. */
const inventory = (league, path, season) => ({target: `${league}-inventory-${season}`, params: {path, query: {seasons: [season], per_page: 100}, maxPages: 1}, priority: 15});

/** Seeds. Football and basketball run in separate lanes (weighted rotation), so neither waits for the other.
 * breadth: every documented football competition's recent match lists, NBA recent seasons, other basketball inventory.
 * depth: older seasons, after the breadth pass has shown what each competition returns. */
export const BDL_SEEDS = {
  breadth: [
    ...FOOTBALL_LEAGUES.flatMap(l => l.recent.map(season => matchList(l, season, 10))),
    ...[2026, 2025].flatMap(season => [nbaList('games', '/v1/games', season, 10), nbaList('stats', '/v1/stats', season, 25), nbaList('adv2', '/nba/v2/stats/advanced', season, 30, {period: 0})]),
    inventory('wnba', '/wnba/v1/games', 2025), inventory('euroleague', '/euroleague/v1/games', 2025), inventory('ncaab', '/ncaab/v1/games', 2025),
  ],
  depth: [
    ...FOOTBALL_LEAGUES.flatMap(l => l.older.map(season => matchList(l, season, 50))),
    ...[2024, 2023].flatMap(season => [nbaList('games', '/v1/games', season, 40), nbaList('stats', '/v1/stats', season, 40), nbaList('adv2', '/nba/v2/stats/advanced', season, 42, {period: 0})]),
  ],
};
/** Follow-up batches per finished match or game. Batch sizes keep a batch near one 100-row page. Team statistics and
 * events come first (they feed the count and goal-timing models), then lineups and player statistics. */
export const BDL_PLANS = [
  ...FOOTBALL_LEAGUES.flatMap(l => [...l.recent.map(season => [season, 0]), ...l.older.map(season => [season, 40])].flatMap(([season, later]) => [
    {league: l.league, season, path: `${l.base}/team_match_stats`, idParam: 'match_ids', batch: 25, priority: 20 + later},
    {league: l.league, season, path: `${l.base}/match_events`, idParam: 'match_ids', batch: 6, priority: 22 + later},
    {league: l.league, season, path: `${l.base}/match_lineups`, idParam: 'match_ids', batch: 2, priority: 35 + later},
    {league: l.league, season, path: `${l.base}/player_match_stats`, idParam: 'match_ids', batch: 3, priority: 36 + later},
  ])),
  ...[2026, 2025].flatMap(season => [
    {league: 'nba', season, path: '/v2/odds', idParam: 'game_ids', batch: 5, priority: 32},
    {league: 'nba', season, path: '/nba/v1/lineups', idParam: 'game_ids', batch: 3, priority: 45},
  ]),
];

// --------------------------------------------------------------------------------------------------------- running
// A list whose rows come back with other seasons than requested ignored the season filter: the first task to notice
// keeps walking the full list and every other season task for that path is skipped without a request.
const unfilteredKey = path => `bdl:unfiltered:${path}`;
async function unfilteredBy(s, path) {
  const f = await s.one('SELECT payload FROM football_cache WHERE id=?', unfilteredKey(path));
  return f ? JSON.parse(f.payload).by : null;
}
async function noteUnfiltered(s, p, target, rows) {
  if (!p.entity || !rows.some(r => Number.isInteger(r.season) && r.season !== p.entity.season)) return;
  await s.run('INSERT INTO football_cache(id,payload,updated_at,expires_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING', unfilteredKey(p.path), JSON.stringify({by: target, at: s.now()}), s.now(), s.now() + 365 * 86400000);
}

export async function runTask(s, client, task) {
  const p = task.params, query = {...p.query, ...(p.cursor ? {cursor: p.cursor} : {})};
  if (p.entity) { const by = await unfilteredBy(s, p.path); if (by && by !== task.target) return {state: 'done', error: `covered by ${by}: the provider ignored the season filter`, rows: 0}; }
  const r = await client.get(p.path, query, task.id);
  if (r.status !== 200 || !r.json) return {state: r.transient ? 'retry' : 'failed', error: `${r.status}`, rawId: r.rawId};
  const rows = Array.isArray(r.json.data) ? r.json.data : r.json.data ? [r.json.data] : [];
  const out = {state: 'done', rawId: r.rawId, rows: rows.length};
  if (p.entity) { out.entities = await saveEntities(s, p.entity, rows, r.rawId); await noteUnfiltered(s, p, task.target, rows); }
  const next = r.json.meta?.next_cursor;
  const page = p.page ?? 1;
  if (next != null && rows.length > 0 && String(next) !== String(p.cursor ?? '') && !(p.maxPages && page >= p.maxPages)) {
    await enqueue(s, {kind: task.kind, target: task.target, params: {...p, cursor: next, page: page + 1}, priority: task.priority});
    out.next = true;
  }
  return out;
}

/** Rebuilds bdl_entities (and the unfiltered-list notes) from stored raw pages, oldest first. No requests. */
export async function reindexEntities(s) {
  const tasks = await s.all("SELECT target, params, raw_id FROM bdl_queue WHERE state='done' AND raw_id IS NOT NULL ORDER BY updated_at, id");
  let pages = 0, entities = 0;
  for (const t of tasks) {
    const p = JSON.parse(t.params); if (!p.entity) continue;
    const raw = await readRaw(s, t.raw_id), rows = Array.isArray(raw?.json?.data) ? raw.json.data : [];
    entities += await saveEntities(s, p.entity, rows, t.raw_id); await noteUnfiltered(s, p, t.target, rows); pages++;
  }
  return {pages, entities};
}

/** Works the queue until it is empty, the run ends or collection must stop. Never throws for an expected stop. */
export async function collect(s, client, {owner = client.worker, stopAt = Infinity, maxTaskAttempts = 3} = {}) {
  const summary = {tasks: 0, rows: 0, entities: 0, failed: 0};
  try {
    while (s.now() < stopAt && !client.stopRequested) {
      const task = await leaseTask(s, owner);
      if (!task) { summary.queueEmpty = true; break; }
      if (task.attempts > maxTaskAttempts) { await finishTask(s, task, owner, 'failed', {error: 'too many attempts'}); summary.failed++; continue; }
      let r;
      try { r = await runTask(s, client, task); } catch (e) { await releaseLeases(s, owner); throw e; }
      if (r.state === 'retry') r = task.attempts < maxTaskAttempts ? {...r, state: 'pending', notBefore: s.now() + 15 * MIN} : {...r, state: 'failed'};
      if (r.state === 'failed') summary.failed++;
      await finishTask(s, task, owner, r.state, {error: r.error ?? null, rawId: r.rawId ?? null, notBefore: r.notBefore ?? null});
      summary.tasks++; summary.rows += r.rows ?? 0; summary.entities += r.entities ?? 0;
    }
  } catch (e) {
    if (!(e instanceof BdlStop)) throw e;
    summary.stoppedBecause = e.message; summary.stopCode = e.code;
  } finally { await releaseLeases(s, owner); }
  summary.requests = client.requests; summary.byStatus = client.byStatus; summary.waitedSeconds = Math.round(client.waitedMs / 1000);
  return summary;
}

export async function bdlCollectView(s) {
  const state = await s.one("SELECT id, cutoff_at, state, reason, used, compute_cap_s, compute_used_s FROM bdl_collect_state WHERE id='trial'");
  const queue = Object.fromEntries((await s.all('SELECT state, COUNT(*) n FROM bdl_queue GROUP BY state')).map(r => [r.state, Number(r.n)]));
  const raw = await s.one('SELECT COUNT(*) n, COALESCE(SUM(bytes),0) bytes, COALESCE(SUM(LENGTH(body_gz)),0) stored FROM bdl_raw');
  const statuses = Object.fromEntries((await s.all('SELECT status, COUNT(*) n FROM bdl_requests GROUP BY status')).map(r => [String(r.status), Number(r.n)]));
  const entities = Object.fromEntries((await s.all('SELECT league, COUNT(*) n FROM bdl_entities GROUP BY league')).map(r => [r.league, Number(r.n)]));
  const byPath = (await s.all("SELECT path, COUNT(*) n FROM bdl_requests GROUP BY path ORDER BY path")).map(r => `${r.path}:${r.n}`);
  const lanes = (await s.all('SELECT l.lane, l.served, (SELECT COUNT(*) FROM bdl_queue q WHERE q.lane=l.lane AND q.state=\'pending\') pending FROM bdl_lanes l ORDER BY l.lane')).map(r => `${r.lane}:served ${r.served}, pending ${r.pending}`);
  return {state: state && {...state, cutoff: new Date(Number(state.cutoff_at)).toISOString()}, lanes, queue, raw: {responses: Number(raw.n), bytes: Number(raw.bytes), storedBytes: Number(raw.stored)}, statuses, entities, byPath};
}
