-- Prospective AI shadow experiment: immutable pre-kickoff assessments (2026-12-01).
CREATE TABLE IF NOT EXISTS ai_shadow_predictions (id TEXT PRIMARY KEY, fixture_id TEXT NOT NULL UNIQUE, kickoff_at INTEGER NOT NULL, created_at INTEGER NOT NULL, version TEXT NOT NULL, baseline_forecast_id TEXT NOT NULL, evidence_hash TEXT NOT NULL, payload TEXT NOT NULL, CHECK(created_at<kickoff_at));
CREATE TRIGGER IF NOT EXISTS immutable_ai_shadow BEFORE UPDATE ON ai_shadow_predictions BEGIN SELECT RAISE(ABORT,'Shadow predictions are immutable'); END;
CREATE TABLE IF NOT EXISTS ai_shadow_assessments (id TEXT PRIMARY KEY, package_id TEXT NOT NULL REFERENCES ai_shadow_predictions(id), fixture_id TEXT NOT NULL, provider TEXT NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL, UNIQUE(package_id, provider));
CREATE TRIGGER IF NOT EXISTS immutable_ai_shadow_assessments BEFORE UPDATE ON ai_shadow_assessments BEGIN SELECT RAISE(ABORT,'Shadow assessments are immutable'); END;
