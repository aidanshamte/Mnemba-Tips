# Selection options study — pre-registered protocol (selection-options-1)

Purpose: compare ways of choosing what Mnemba shows for a football match, beyond "single most likely outcome". This is research only. It changes no production model, policy or threshold.

## Data
- Saved forecasts only: the last forecast saved before kick-off per match and model. analysis_forecasts enforces as_of < kickoff.
- Outcome: the verified regulation-time score from analysis_grades. Only status FT.
- Odds: FDFA 1X2 opening and closing prices from the odds cache, where present. Opening prices are the ones that could have been bet.
- **Development set (DEV):** poisson-temporal-1, kick-off before 2026-12-01. Every threshold is chosen here.
- **Held-out set (HOLD):** poisson-temporal-2, kick-off 2026-12-03 to 2026-12-14 inclusive. It is scored once, after this file's hash is recorded. 1X2 is also reported for sf1-pt2-1, the public 1X2 model, on the same window as a secondary result.

## Part 1. Does the model know anything about each market? (skill, not hit rate)
- **Markets:**
  - result 1X2;
  - double chance;
  - BTTS;
  - total goals over/under 0.5, 1.5, 2.5, 3.5;
  - home and away team totals 0.5, 1.5;
  - correct score, as the probability given to the actual score.
- **Metrics:**
  - Brier score and log loss of the model;
  - the same for a base-rate forecast, meaning each outcome's frequency in DEV (no model);
  - Brier skill score BSS = 1 − Brier_model / Brier_base, with a 95% bootstrap CI by match (2,000 resamples);
  - calibration as expected calibration error over 10 equal-width bins.
- **Reading:** BSS > 0 with a CI above 0 means the model adds information beyond "how often this usually happens".

## Part 2. Selection strategies (one selection or none per match)
| Strategy | Rule |
|---|---|
| S0 | Most likely selection across all markets. This is the current policy. |
| S1 | Most likely among totals 1.5 and 2.5 only (Over or Under). |
| S2 | Correct score: the single most likely score. |
| S3 | 1X2: the most likely result. |
| S4 | BTTS: the more likely side. |
| S5 | "Contested band": the most likely selection among selections with model probability in [0.55, 0.80), across 1X2, double chance, BTTS, totals 1.5/2.5/3.5 and team totals 0.5/1.5. Abstain when nothing is in the band. |
| S6 | 1X2 value: the outcome with the largest edge p × opening_odds − 1. Bet only if the edge ≥ T. T is chosen in DEV from {0.00, 0.05, 0.10, 0.15, 0.20}, as the T with the highest DEV ROI among those with ≥ 100 bets. Then evaluated once on HOLD. |

- **Reported for each strategy:**
  - coverage;
  - hit rate;
  - expected hit rate (mean model probability);
  - base-rate hit rate: how often the same selections would land using DEV frequencies, so the "easiness" of the picks is visible;
  - lift = hit rate − base-rate hit rate.
- **S6 only:** ROI at opening odds and at closing odds (flat 1-unit stakes), with 95% bootstrap CI, and the number of bets.

## Part 3. Corners
No production model forecasts corners. Corners are evaluated only from the prospective count-cand-1 shadow (count_shadow_predictions, captured since 2026-12-08), on settled rows. This is in line with the earlier rule: shadow rows only, no reconstruction.

## Decision rules (fixed now)
- A strategy is "worth a prospective shadow" only if all of the following hold on HOLD:
  - lift > 0 with its 95% CI above 0;
  - calibration error ≤ 0.05;
  - coverage ≥ 20% of matches.
  - For S6, in addition: ROI at opening odds has its 95% CI above 0.
- Nothing is promoted from this study. A strategy that passes goes to a pre-registered prospective shadow first, and only then to the owner for decision.
- HOLD is not rescored. A changed strategy needs a new version and a new hold-out period.
