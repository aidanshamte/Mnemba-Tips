-- Adaptive team profiles and their audit ledger (team-profiles.mjs, 2026-12-02). Additive.
CREATE TABLE IF NOT EXISTS team_profiles(sport TEXT NOT NULL,team_key TEXT NOT NULL,rule_version TEXT NOT NULL,state TEXT NOT NULL,matches INTEGER NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(sport,team_key,rule_version));
CREATE TABLE IF NOT EXISTS profile_updates(id TEXT PRIMARY KEY,sport TEXT NOT NULL,match_key TEXT NOT NULL,family TEXT NOT NULL,rule_version TEXT NOT NULL,seq INTEGER NOT NULL,kickoff_at INTEGER NOT NULL,observed_at INTEGER NOT NULL,applied_at INTEGER NOT NULL,result_hash TEXT NOT NULL,state TEXT NOT NULL,payload TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_profile_updates_match ON profile_updates(sport,match_key,family,rule_version);
CREATE INDEX IF NOT EXISTS idx_profile_updates_applied ON profile_updates(sport,applied_at);
