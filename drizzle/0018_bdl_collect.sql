-- BALLDONTLIE ALL-ACCESS trial collector (bdl-collect.mjs, 2026-12-08). Raw evidence, queue, lanes and accounting; additive.
CREATE TABLE IF NOT EXISTS bdl_collect_state (id TEXT PRIMARY KEY, cutoff_at INTEGER NOT NULL, state TEXT NOT NULL, reason TEXT, used INTEGER NOT NULL DEFAULT 0, compute_cap_s INTEGER NOT NULL, compute_used_s INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bdl_requests (id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL, worker TEXT NOT NULL, task_id TEXT, path TEXT NOT NULL, params TEXT NOT NULL, reserved_at INTEGER NOT NULL, finished_at INTEGER, status INTEGER, ms INTEGER, raw_id TEXT);
CREATE TABLE IF NOT EXISTS bdl_raw (id TEXT PRIMARY KEY, path TEXT NOT NULL, params TEXT NOT NULL, fetched_at INTEGER NOT NULL, status INTEGER NOT NULL, schema_version TEXT NOT NULL, bytes INTEGER NOT NULL, body_gz TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bdl_queue (id TEXT PRIMARY KEY, lane TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, params TEXT NOT NULL, priority INTEGER NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until INTEGER, not_before INTEGER, last_error TEXT, raw_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bdl_entities (id TEXT PRIMARY KEY, league TEXT NOT NULL, season INTEGER, ext_id TEXT NOT NULL, starts_at INTEGER, status TEXT, raw_id TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bdl_lanes (lane TEXT PRIMARY KEY, weight INTEGER NOT NULL, served INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS bdl_planned (entity_id TEXT NOT NULL, path TEXT NOT NULL, task_id TEXT NOT NULL, PRIMARY KEY(entity_id, path));
CREATE INDEX IF NOT EXISTS bdl_queue_pick ON bdl_queue(lane, state, priority, id);
CREATE INDEX IF NOT EXISTS bdl_entities_league ON bdl_entities(league, season, starts_at);
