# Basketball shadow `bball-drift-1` (pre-registered 2026-12-08)

The criteria below were fixed before any prospective scoring. The model is never shown. Published numbers stay `bball-elo-2`.

## Measured weakness

`bball-elo-2` overstates the home side. Home teams finish 3.3–4.0 points worse than its predicted margin in every test season:

| Season | Home-margin bias |
|---|---|
| 2024 | −3.26 |
| 2025 | −3.36 |
| 2026 (to date) | −4.00 |

Home-court advantage is a fixed 100 Elo.

On its own prospective record (70 graded NBA games, 2026-11-27..12-08), the model also scores poorly:
- Win Brier 0.2645, against 0.25 for a constant 50%.
- Margin bias −4.06.
- Total bias −4.17.

## Candidate

The candidate is `bball-elo-2` with the margin shifted by its mean margin error over the previous **150** finished games. Each of those games is predicted only from games before it.
- P(home) = Φ(μ / marginSd).
- Totals and team totals are unchanged.

## Historical evidence

The backtest used `bball-elo-2` calibration fitted on prior seasons, on the same games, with paired 95% bootstrap intervals:

| Test season | Games | Margin MAE Δ | Win log-loss Δ | Total abs-error Δ |
|---|---|---|---|---|
| 2024 | 1,321 | [−0.41, −0.03] | [−0.025, −0.005] | [−0.07, +0.12] |
| 2025 | 1,322 | [−0.43, −0.06] | [−0.020, −0.001] | [−0.04, +0.20] |
| 2026 to date | 340 | [−0.83, −0.11] | [−0.043, −0.000] | [−0.16, +0.38] |

The same correction for **totals did not help**, so it is not part of the candidate.

## Promotion criteria (fixed now)

1. At least **150** graded prospective NBA games with both forecasts saved before tip-off.
2. The paired win log-loss 95% interval is entirely below zero.
3. Margin MAE is not worse (the point estimate is ≤ `bball-elo-2`'s).
4. The owner approves the reviewed release.

If any of these fails, the shadow stays a shadow. It is not retuned after seeing results: a new window or rule would be a new version.

## Data and post-trial availability

The candidate uses only final scores and the schedule, which are available on the existing plan. It does not depend on trial-only box scores.
