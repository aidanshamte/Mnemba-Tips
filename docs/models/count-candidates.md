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

## Recorded result (2026-12-06; historical reconstruction)
- **Records:** `count-cand-1:preregistration` 03:42 UTC (hash `075faecb35c158e7`), then `count-cand-1:evaluation` 03:47 UTC, scored once.
- **Decision:** `count-cand-1:decision`, **not promoted**.
- **Tuned on the tuning block:**
  - goals: xG signal, `h` 6, `k` 5;
  - corners: `h` ∞, `k` 10;
  - shots and shots on target: `h` 12, `k` 10;
  - fouls: `h` 6, `k` 10.

The tables show paired per-match Brier differences on identical matches, with bootstrap 95% intervals. Negative is better.

**Dataset B** (5DollarFootballAPI, 2026-06-01 onward, all leagues; never used for tuning):

| Family | Half | n | cand − base | cand − special-nb-1 | Calibration (cand / special / base) |
|---|---|---|---|---|---|
| Corners | earlier | 6,458 | −0.0029 [−0.0041, −0.0018] | −0.0016 [−0.0025, −0.0007] | 0.068 / 0.069 / 0.065 |
| Corners | later | 6,466 | −0.0039 [−0.0050, −0.0028] | −0.0016 [−0.0027, −0.0005] | 0.067 / 0.065 / 0.063 |
| Goals (count signal; B has no xG) | earlier | 6,469 | −0.0033 [−0.0042, −0.0025] | −0.0006 [−0.0013, 0.0000] | 0.044 / 0.044 / 0.044 |
| Goals (count signal) | later | 6,471 | −0.0040 [−0.0049, −0.0032] | −0.0011 [−0.0017, −0.0004] | 0.022 / 0.031 / 0.044 |

**Dataset A held-out block** (Premier League 25/26, last 140 matches):

| Family | cand − base | cand − special-nb-1 | Calibration (cand) |
|---|---|---|---|
| Goals (xG signal) | −0.0036 [−0.0074, 0.0004] | −0.0011 [−0.0052, 0.0028] | 0.093 |
| Corners | −0.0044 [−0.0125, 0.0039] | −0.0061 [−0.0124, 0.0004] | 0.090 |
| Shots | −0.0108 [−0.0220, 0.0001] | −0.0096 [−0.0164, −0.0029] | 0.105 |
| Shots on target | −0.0034 [−0.0105, 0.0041] | +0.0001 [−0.0047, 0.0053] | 0.071 |
| Fouls | +0.0026 [−0.0063, 0.0119] | −0.0032 [−0.0114, 0.0050] | 0.196 |

**Why not promoted:**
- **Corners:** better than both baselines in both halves of B, but calibration error is 0.067, above the 0.05 limit. The baselines fail it too.
- **Goals:**
  - Dataset B tested the goal-count variant, because B has no xG.
  - Goals were not compared with the incumbent production goals model.
  - Premier League held-out calibration error is 0.093.
- **Shots, shots on target and fouls:** one season only, with no data source after the trial. Fouls were worse than base on held-out matches, so the tuning gain did not hold.
- **Cards:** blocked; the definition is unresolved.

One Premier League season does not validate other competitions.

## Prospective shadow (`count-shadow`, capturing from 2026-12-08)
- **What is captured:** every 5DollarFootballAPI fixture 15 minutes to 6 hours before kickoff, with base, special-nb-1 and the locked candidate, for corners and goals.
- **Inputs:** only results already final at capture time.
- **Storage:** `count_shadow_predictions`. Rows are insert-once, never displayed, and never used for Top picks.
- **Grading:** the private view `view=count-shadow` grades settled rows on identical fixtures. These are genuine pre-kickoff records, unlike the reconstructions above.
