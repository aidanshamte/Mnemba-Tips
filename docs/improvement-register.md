# Improvement register

Each entry follows: change → hypothesis → dataset/version → test population → measured effect → production decision.

**Scope** says what the change affects: public probabilities, shadow, explanations or operations.
Historical backtests and prospective results are listed separately and never pooled.

| # | Date | Change | Hypothesis | Data / version | Test population | Measured effect | Scope | Decision |
|---|---|---|---|---|---|---|---|---|
| 1 | 2026-12-08 | `sf1-pt2-1`: 1X2 / DC / DNB from `stat-features-1`; goal markets from `poisson-temporal-2` | Opponent-adjusted ratings and form improve 1X2 over goal-model 1X2 | Frozen `stat-features-1:frozen`, `goal-cal-1` | **Prospective**: 552 graded matches, 2026-12-03..08, same captures | Log loss −0.031 [−0.046, −0.015]; Brier −0.023; correct call 48.4% vs 44.0%. Priority leagues alone (42): −0.020 [−0.085, +0.041], inconclusive. No competition yet has 15+ matches | Public probabilities (1X2 family only) | **Promoted** 2026-12-08 15:10:27 UTC (owner-approved); guard: ≥150 matches, CI above 0 → `poisson-temporal-2` |
| 2 | 2026-12-08 | Public-model refresh targets the current public model | Matches captured before a promotion should get the new version before kickoff | PR #123 | 122 upcoming matches at 16:27 UTC: 48 on the fallback, all captured pre-release | Regression test fails on the old query | Operations | Released (`r-610ef6bafbb1`) |
| 3 | 2026-12-08 | count-shadow runs before slow stages | Deferral for time, not a data or logic defect, caused zero captures | PR #121 | Natural run 15:20 UTC | 29 due, 29 captured before kickoff, 0 withheld, 0 failed | Shadow (count-cand-1) | Released; count-cand-1 stays unpromoted |
| 4 | 2026-12-08 | BALLDONTLIE evidence normalised and validated | Validated records per request measure collection value, not downloads | `bdl-normalize-1` | All stored trial responses | See the report's pipeline section | Operations / data | Released with PR #124 |
| 5 | 2026-12-08 | `bball-drift-1` shadow: margin drift correction | Fixed home-court advantage overstates home margins | NBA finals 2023–2026; pre-registered window of 150 | **Historical**: 2024 (1,321), 2025 (1,322), 2026 (340) test seasons | Margin MAE and win log loss better in all three seasons (CI < 0); totals not improved | Shadow only | Shadow from release; promotion needs 150 prospective games (criteria in `docs/models/bball-drift-1.md`) |
| 6 | 2026-12-08 | (finding) `bball-elo-2` prospective record | — | Production forecasts since 2026-11-27 | **Prospective**: 70 graded NBA games | Win Brier 0.2645 vs constant 0.25; total bias −4.17; margin bias −4.06 | — | Recorded; addressed by #5 (margin). Totals bias remains open |
