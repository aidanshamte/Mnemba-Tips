# Progress log

Newest first. Facts only, with the evidence that supports each line. Model results always name the population.

## 2026-12-08
- **Daily report: new "Improvement pipeline" section** for each sport. It reads "collected → validated → tested → measured → decision" and is built only from stored ledgers and `model_release_decisions`.
  - Each tested item is labelled as a historical backtest, a pre-registration, a prospective record or a decision.
  - The section never states an improvement unless a promotion has been recorded.
- **Collector incident (no provider requests wasted):**
  - The collector execution that started before PR #119 kept labelling Bundesliga rows with the task's season.
  - Follow-up planning briefly queued 2,112 tasks against wrong seasons.
  - The execution was stopped, the pending tasks were deleted (none had been sent), the index was rebuilt from raw with the fixed code, and planning was redone.
  - Bundesliga history is complete back to 2010 (52 pages). 2019-20 has 259 matches at the provider, where 306 were played; this is recorded as a provider gap.
- **BALLDONTLIE trial collector released** (PR #118, revision `r-48dd7dda5880`).
  - Pre-change backup `pre-bdl-collect/all-20261208T075015Z.ndjson.gz`: 2,576,783 rows across 78 tables, sha256 verified after download, 0 mismatches.
  - Seven additive `bdl_*` tables created. Scheduled jobs have SELECT only.
  - Cutoff 2026-12-14 12:00 UTC; compute cap 150 h (about $4); both persist across restarts.
- **Probe:** 15 requests, all HTTP 200.
  - The Bundesliga season filter is ignored. Fixed in PR #119: lists are walked once and indexed by each row's own season.
  - Collection runs hourly on `mnemba-import` (0.25 vCPU / 0.5 GiB), in weighted football/basketball lanes.
- **6 December report:** the late edition (version 2) was emailed at 08:00 UTC to both recipients. The 7 December report was sent on time at 05:00 UTC.
- **Hourly outage, 2026-12-07 05:00 to 2026-12-08 04:00 UTC:** every hourly run was killed at 300 s by an endless loop in report rendering. Fixed in PR #117 with a regression test.
- **TheStatsAPI trial:** quota exhausted (500/500).
  - Collected: Premier League 2025-26 in full; LaLiga 2026-27 matchdays 12–15 (40 matches); Champions League 2026-27 league-phase matchdays 3–5 (54 matches).
  - Youth-team pairings fixed in PR #116.
- **Baseline, 2026-11-08 to 2026-12-08** (557 matches with all three football models):
  - Production `poisson-temporal-2`: 1X2 accuracy 43.6%, Brier 0.646.
  - Shadow `stat-features-1`: Brier difference −0.024 [−0.035, −0.014].
  - Shadow `profile-football-1`: Brier difference −0.021 [−0.035, −0.007].
  - These are shadow results. Nothing has been promoted; promotion follows each model's pre-registered criteria.
- **Basketball coverage is not a defect.**
  - Basketball forecasting began on 2026-11-27: the first `bball-elo-1` and `bball-elo-2` records are from that day.
  - Every finished NBA game since then (66 of 66) has a `bball-elo-2` forecast recorded before tip-off.
  - The 137 earlier games in the 30-day window predate the feature. Basketball evaluation windows therefore start on 2026-11-28, and say so.
- **2026-12-08, composite public model `sf1-pt2-1`** (owner-approved):
  - Home/draw/away, double chance and draw no bet now come from `stat-features-1`. Goal markets stay on `poisson-temporal-2`.
  - An automatic guard returns the public model to `poisson-temporal-2` if the composite is significantly worse over at least 150 matches.
  - Published picks, cards and match pages now key qualification records by model version consistently.
  - See `docs/models/composite-sf1-pt2-1.md`.
- **2026-12-08 15:10:27 UTC: `sf1-pt2-1` activated.**
  - All 76 composites checked against their capture with no mismatch.
  - The 48 upcoming matches still served by the fallback were captured before the release. The refresh fix ships in PR #123.
- **count-shadow resolved by a natural run.**
  - At 15:20 UTC: 29 due, 29 captured, all before kickoff (0 at or after), 0 withheld, 0 failed.
  - Cause: the stage was being deferred for lack of time, which PR #121's earlier ordering fixed.
  - The 09:20 and 12:20 runs predated that image and captured 0.
