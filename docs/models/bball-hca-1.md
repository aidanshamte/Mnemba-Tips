# Basketball shadow `bball-hca-1` (pre-registered 2026-12-08)

The criteria below were fixed before any prospective scoring. The model is never shown. Published numbers stay `bball-elo-2`.

## Investigation: data defect or model miscalibration?

`bball-elo-2` overstates the home margin by 3.3–4.0 points in every test season. Data defects were checked first, on the production data (2023–2026 NBA finals):

| Check | Result |
|---|---|
| Home/away orientation and final score against the independently normalised copy (`bdl_matches`) | 1,662 of 1,662 agree |
| Season labels against the October start year | 0 mismatches |
| Teams and games per team | 30 teams; 82–84 regular-season games per team |
| Duplicates | 1 pair, two real games 22 hours apart with different scores (not a duplicate) |
| Overtime | Bias is the same in regulation: −3.26, −3.40, −4.02 |
| Quarter reconciliation | 1 provider record (game 18447958) says period 5, but its quarters sum to the 134–128 final |
| Stale inputs in stored forecasts | Stored totals match a replay of the same games within 0.24 points |

The cause is a model constant. The home advantage is a fixed 100 Elo, which works out to **+5.0 points** of predicted home margin in every season. Home teams actually won by **+1.9 (2024), +1.8 (2025) and +1.3 (2026 to date)**. Elo is zero-sum, so the ratings themselves contribute about 0.15 points on average. Essentially the whole bias is the fixed constant.

## Candidate

The ratings are the same as `bball-elo-2`. Only the prediction-time home advantage changes: it is fitted by log loss on completed seasons only (grid 0–100 Elo, step 5).
- μ = marginSd · Φ⁻¹(P).
- Team totals = (total ± μ) / 2.
- Match totals are unchanged.

Fitted values per test season (prior seasons only): 40, 35 and 40 Elo, about 1.8–2.1 points.

## Historical evidence

Out of sample per test season, on the same games, with paired 95% bootstrap intervals. Δ is candidate minus production.

| Test season | Games | Win log-loss Δ | Win Brier Δ | Margin MAE Δ | Team-total MAE Δ | vs `bball-drift-1` log loss |
|---|---|---|---|---|---|---|
| 2024 | 1,321 | −0.015 [−0.023, −0.005] | −0.006 [−0.010, −0.002] | −0.26 [−0.41, −0.10] | −0.08 [−0.14, −0.03] | −0.000 [−0.003, +0.003] |
| 2025 | 1,322 | −0.011 [−0.020, −0.002] | −0.004 [−0.008, +0.000] | −0.29 [−0.45, −0.12] | −0.09 [−0.15, −0.03] | −0.000 [−0.004, +0.004] |
| 2026 to date | 340 | −0.025 [−0.043, −0.007] | −0.010 [−0.017, −0.003] | −0.49 [−0.79, −0.19] | −0.10 [−0.22, +0.00] | −0.003 [−0.008, +0.003] |

Baselines on the same games, by season:
- Win Brier: a constant training-season home-win rate scored 0.248, 0.247 and 0.251; a coin flip scores 0.25.
- Margin MAE: the training mean margin scored 12.67, 13.15 and 12.41.

Compared with `bball-drift-1`, the candidate is indistinguishable on these backtests. It fixes the cause with one fitted constant rather than a rolling correction.

## Totals (tested separately; nothing adopted)

Absolute-error Δ against production `bball-elo-2` totals, on identical games:

| Alternative | 2024 | 2025 | 2026 to date |
|---|---|---|---|
| Previous-season mean | +0.93 | +0.86 | +1.03 |
| Rolling league mean | +1.35 [+1.00, +1.71] | +0.95 [+0.59, +1.31] | +0.71 [−0.07, +1.52] |
| 50/50 shrink to the league mean | +0.43 [+0.24, +0.62] | +0.19 [+0.01, +0.39] | +0.06 [−0.33, +0.47] |
| Pace × efficiency (validated trial box scores; both teams ≥5 prior box games) | — (no box data) | +1.59 [+1.19, +2.01], 1,243 games | +2.11 [+1.39, +2.86], 340 games |

Five alternatives were tested, counting the margin-drift correction applied to totals (in `bball-drift-1.md`). None beat production, so totals stay unchanged.

Production's historical totals bias is small: +0.47, +0.35 and −1.48. The −3.7 bias in the 75 prospective forecasts (2026-11-28 to 12-08) is about 1.6 standard errors from zero (total SD ≈ 19), so it isn't evidence of a systematic error yet. It stays monitored.

## Promotion criteria (fixed now)

1. At least **150** distinct graded prospective NBA games where both `bball-hca-1` and `bball-elo-2` were saved before tip-off. Each model's latest pre-tip-off forecast counts once per game; revisions and stored rows are not counted.
2. The paired win log-loss 95% interval is entirely below zero.
3. Margin MAE is not worse (the point estimate is ≤ `bball-elo-2`'s).
4. The owner approves the reviewed release.

If both this candidate and `bball-drift-1` pass, `bball-hca-1` is preferred, because it is the root-cause fix with one fitted constant. The exception is if `bball-drift-1` beats it with a paired log-loss interval entirely below zero on the same games.

The candidate is not retuned after seeing results; a different grid or fitting window would be a new version.

## Data and post-trial availability

The candidate uses only final scores and the schedule, which are available on the existing plan.
