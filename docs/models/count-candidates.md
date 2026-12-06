# Count-market candidates (`count-cand-1`): evaluation protocol

Fixed on 2026-12-06, before the held-out blocks were scored. Code: `lib/football/count-models.mjs`. Runner: `scripts/azure/count-evaluation.mjs` (manual, on `mnemba-import`, read-only except for the two records below).

## Status
- **Research only.** Nothing here changes a production probability, a displayed market or Top picks.
- `special-nb-1` stays the production corners/cards method, and stays provisional.
- Promotion of any family needs the criteria in [live-and-special-markets.md](live-and-special-markets.md) and a reviewed release.

## Data
- **A. TheStatsAPI, Premier League 25/26** (380 matches; trial data): goals, corners, shots, shots on target, fouls and expected goals.
  - Every match is ordered by kickoff.
  - Blocks: the first 100 matches are history only; matches 101–240 are the **tuning block**; matches 241–380 are the **held-out block**.
- **B. 5DollarFootballAPI, all leagues** (stored results with corner counts): goals and corners.
  - Only matches kicking off on or after 2026-06-01, i.e. after block A ends.
  - This data is never used for tuning.
  - It is split into an earlier and a later half by kickoff.
- **Excluded: cards.**
  - TheStatsAPI's statistics count a second yellow as one yellow plus one red. This held in both timelines that contained a second yellow; its card totals matched its own timeline for 19 of 20 team-sides.
  - 5DollarFootballAPI's definition is unresolved: its counts are incomplete for the 2026-01-07 round, and its handling of second yellows and deep-stoppage-time cards could not be separated.
  - Until resolved, cards are excluded from candidates and from promotion.

## Leakage rules
- A match is predicted only from matches of either team that kicked off strictly before it.
- Its own xG, shots, corners or cards are never inputs. Tests enforce this.
- All results are **historical reconstructions**, not forecasts that were published before kickoff.

## Models
- **base:** the pool's base rate for each line, from the last 400 earlier matches of the two teams. This is the documented promotion baseline.
- **special-nb-1:** the production method, called through `specialMarkets()`. It needs 10 earlier matches per team.
- **count-cand-1:**
  - team attack/defence factors relative to the pool's home and away means;
  - weighted by recency, with half-life `h` in team matches;
  - shrunk with `k` pseudo-matches;
  - negative-binomial, with dispersion from the pool's match totals.
  - For goals, the rate signal is counts, earlier-match xG, or their average.
  - Grid: `h` ∈ {6, 12, 24, ∞}, `k` ∈ {2, 5, 10}.
  - The configuration with the lowest mean log loss on the **tuning block** is chosen. It is written to `model_release_decisions` (`count-cand-1:preregistration`) before the held-out block is scored. A later run with a different choice is refused.

## Lines (fixed)
| Family | Totals | Each team |
|---|---|---|
| Goals | 0.5, 1.5, 2.5, 3.5, 4.5 | 0.5, 1.5, 2.5 |
| Corners | 7.5–12.5 | 2.5–6.5 |
| Shots | 20.5–28.5 | 9.5, 11.5, 13.5 |
| Shots on target | 6.5–10.5 | 2.5, 3.5, 4.5 |
| Fouls | 18.5–24.5 | 9.5, 11.5 |

No market is chosen for having a higher probability. Every line is scored with equal weight.

## Metrics
- Brier score and log loss per match (mean over the family's lines), by line, and calibration (largest decile error over deciles with ≥ 30 forecasts).
- Paired per-match Brier differences on exactly the same matches, with a bootstrap 95% interval (2,000 draws, fixed seed).

## Decision
- The held-out block is scored once. The result is recorded as `count-cand-1:evaluation`.
- A family can qualify only through the documented criteria:
  - ≥ 300 matches;
  - better Brier than base in both halves;
  - calibration error ≤ 0.05;
  - this needs dataset B, because block A has 140 held-out matches.
- Shots, shots on target, fouls and xG-based goals have no data source after the trial (dataset A only), so they cannot qualify. They are reported as research.
