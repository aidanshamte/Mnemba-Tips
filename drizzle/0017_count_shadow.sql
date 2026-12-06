-- Prospective shadow records for count-cand-1 (count-shadow.mjs, 2026-12-06). Research only; additive.
CREATE TABLE IF NOT EXISTS count_shadow_predictions (id TEXT PRIMARY KEY, fixture_id TEXT NOT NULL, model_version TEXT NOT NULL, captured_at INTEGER NOT NULL, kickoff_at INTEGER NOT NULL, history_through INTEGER NOT NULL, payload TEXT NOT NULL, CHECK(captured_at < kickoff_at), CHECK(history_through <= captured_at));
CREATE INDEX IF NOT EXISTS idx_count_shadow_kickoff ON count_shadow_predictions(kickoff_at);
