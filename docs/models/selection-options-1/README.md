# selection-options-1: results

The protocol is in `PROTOCOL.md`. Its SHA-256 (`PROTOCOL.sha256`) was recorded before any scoring. The held-out set was scored once (`hold-results.txt`). Production is unchanged.

- **Development set:** poisson-temporal-1, 1,053 matches, 9 Oct – 30 Nov 2026.
- **Held-out set:** poisson-temporal-2 (the public goals model), 1,528 matches, 3 – 14 Dec 2026.
- **Corners:** count-cand-1 prospective shadow, 528 settled matches, 8 – 14 Dec 2026.

"Base" means how often the same pick lands on its own, measured as its frequency in the development set. "Lift" = hit rate − base.

## Held-out strategies
| Strategy | Hit | Model expected | Base | Lift [95% CI] | Calibration error | Passes pre-registered rule |
|---|---|---|---|---|---|---|
| S0 most likely, all markets (current) | 96.7% | 97.4% | 93.4% | +3.3 [+2.6, +4.0] | 0.007 | yes (baseline) |
| S1 Over/Under 1.5 or 2.5 | 76.7% | 76.7% | 75.7% | +1.0 [−0.9, +2.6] | 0.007 | **no**: no gain over base. 98% of picks are Over 1.5 |
| S2 correct score | 11.6% | 12.1% | 9.0% | +2.6 [+1.0, +4.0] | 0.007 | yes, but about 1 in 9 |
| S3 match result 1X2 | 45.5% | 52.5% | 42.0% | +3.5 [+0.6, +5.0] | **0.070** | **no**: overconfident |
| S4 BTTS | 54.2% | 56.5% | 51.3% | +2.9 [−0.4, +3.2] | 0.025 | **no** |
| S5 contested band (55–80%) | 75.4% | 77.6% | 72.2% | +3.2 [+0.5, +5.3] | 0.022 | **yes** |
| S6 1X2 value vs opening odds, T=0 (pt2) | 26.0% | – | – | ROI −21.6% [−31.4, −10.6] | – | **no**: loses money |
| S6 same rule, sf1-pt2-1 (public 1X2) | 26.8% | – | – | ROI −7.1% [−23.3, +14.7] | – | **no** |

## Which markets the model has real information on (held-out Brier skill vs base rate)
- **Some skill:** goals over/under 2.5 and 3.5 (BSS ≈ 0.02–0.03); team totals; double chance and 1X2 (0.03–0.04).
- **Barely any or none:** Over 0.5, Over 1.5 and BTTS.

## Corners (count-cand-1 shadow)
- **Total corners:** no better than the base rate on any line (Brier difference ≈ 0).
- **Team corners:** a little better than the base rate, but no better than the existing `special` estimate.
- **Strategies:** both corners strategies tested had negative lift (most likely line −1.6; 55–80% band −2.6). The data doesn't support showing corners picks.

## Conclusion
S5 is the only option that is both meaningfully harder than the current picks (about 75% instead of about 97%) and better than the base rate on unseen data. It's a candidate for a pre-registered prospective shadow, which is an owner decision. Nothing here is promoted.
