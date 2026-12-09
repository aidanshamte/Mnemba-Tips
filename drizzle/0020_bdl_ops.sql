-- Unattended BALLDONTLIE trial worker: one row per scheduled pass (bdl-worker.mjs, 2026-12-09). Additive.
CREATE TABLE IF NOT EXISTS bdl_ops_runs (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER, outcome TEXT NOT NULL, payload TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS bdl_ops_runs_started ON bdl_ops_runs(started_at);
