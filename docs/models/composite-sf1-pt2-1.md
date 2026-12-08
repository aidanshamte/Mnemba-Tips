# Public football model `sf1-pt2-1` (composite)

Approved by the owner on 2026-12-08 ("Promote 1X2 with guard").

- Released: PR #122 (merge `d89e4dd7be05`, revision `r-d89e4dd7be05`).
- Activated: **2026-12-08 15:10:27 UTC**.
  - `model_runtime.primary` = `sf1-pt2-1`, `updated_at` 1796742627029.
  - Decision `sf1-pt2-1:promote:1796742627029` (`promoted`) carries the evidence below.
  - Activation waited until the 15:00 UTC run had saved the first 37 composite forecasts.

## What it is

| Part | Comes from |
|---|---|
| Home / draw / away | `stat-features-1` (frozen shadow model; team ratings and recent results) |
| Double chance, draw no bet | Derived from the same home/draw/away |
| Expected goals and every goal market (totals, BTTS, team totals, correct score, handicaps) | `poisson-temporal-2` (unchanged) |

Production check, 2026-12-08 16:27 UTC:
- All 76 composites saved so far match their capture exactly:
  - 1X2 is `stat-features-1`'s;
  - expected goals and every goal market are `poisson-temporal-2`'s;
  - probabilities sum to 1;
  - double chance and draw no bet are derived correctly.
- 48 of 122 upcoming matches still showed `poisson-temporal-2`. Every one had last been captured before the release.
  - Cause: the hourly public-model refresh re-forecast only matches missing `poisson-temporal-2`, so these waited for the daily batch.
  - Fixed in PR #123: the refresh targets the current public model. There is at most one attempt per match per 6 h, and a regression test that fails on the old query.

Operational defects do not wait for the 150-match guard. A capture whose `stat-features-1` probabilities are invalid (not three values in [0, 1] summing to 1) produces no composite, and that match shows `poisson-temporal-2` immediately.

Fallback per match: composite → `poisson-temporal-2` → `poisson-temporal-1`. A match with no `stat-features-1` forecast shows `poisson-temporal-2`.
Every capture still saves `poisson-temporal-1`, `poisson-temporal-2`, `stat-features-1` and the composite, so the comparison continues.

The two parts are not one joint distribution. The 1X2 shown can therefore differ from the result implied by the correct-score grid.

## Evidence at promotion

The evidence is prospective: forecasts saved before kickoff, compared on the same captures, graded, one per distinct match.

| Comparison | Matches | Log loss difference [95% CI] | Brier |
|---|---|---|---|
| `stat-features-1` vs `poisson-temporal-1` (its pre-registered comparator) | 613 | −0.041 [−0.058, −0.022] | 0.617 vs 0.647 |
| `stat-features-1` vs `poisson-temporal-2` (public at the time), 2026-12-03..07 | 544 | −0.031 [−0.046, −0.015] | −0.023 [−0.033, −0.013] |

- Against `poisson-temporal-2`, `stat-features-1` was better in both halves of the period.
- Largest calibration error: 0.070 vs 0.142.
- Limits:
  - The evidence covers only five days of prospective data.
  - It has no breakdown by competition yet.

## Qualification records

Picks start their own records:
- Composite result-family picks (1X2, double chance, draw no bet) use the key `rule@sf1-pt2-1|…`.
- Composite goal-market picks are priced exactly like `poisson-temporal-2`'s, so they share its record (`rule@poisson-temporal-2|…`).

The qualification rule (`market-qualification-3`) is unchanged.

## Guard and rollback

`compositeGuard` runs with each capture pass. It compares the composite with `poisson-temporal-2` on the same captures since the promotion, using the latest pre-kickoff capture per match.

- When there are at least 150 graded matches and the 95% bootstrap interval of the 1X2 log-loss difference lies entirely above zero (the composite is worse), the public model returns to `poisson-temporal-2`.
- The rollback is recorded in `model_release_decisions` as `rolled-back`.

Manual rollback: set `model_runtime` primary to `poisson-temporal-2`, or use the previous web revision.
