# bball-rest-form-1: pre-registered protocol

Written 2026-12-16 before any result of this study was computed. This is research only: nothing here changes a
production model, a shown forecast or a selection policy. Any candidate that passes becomes a *proposal* for a
prospective shadow, which needs the owner's approval.

## Question

Can rest (days off, back-to-backs, three games in four nights) and recent form improve the production basketball
model `bball-elo-2`? The test uses only data the free BALLDONTLIE tier keeps supplying (game schedule and final scores).

## Data

- Production `basketball_games` with status FT, regular season and postseason, seasons 2023, 2024, 2025 and 2026
  (the 2026-27 season through 2026-12-15). 4,343 games.
- Excluded: box scores, advanced stats, lineups and odds collected during the BALLDONTLIE trial. The free tier no
  longer supplies them, so a model that needs them could not run in production.
- Excluded: injuries. No timestamped, licensed pre-match injury observations were ever collected, and the
  injuries endpoint is not on the free tier.

## Baseline

`bball-elo-2` exactly as `lib/basketball/model.mjs` computes it:

- `replay` and `features`;
- calibration from `fitCalibration` on all seasons before the test season;
- `predict` in 'probability' mode (production's mode);
- margin = marginSd · Φ⁻¹(p).

Rows without team history are skipped, as in production.

## Features

Each feature uses only games that started at least 6 hours before the game being predicted.

| Feature | Definition |
|---|---|
| `b2b` | 1 if the team's previous game started less than 36 h earlier |
| `rest` | whole days since the team's previous game start, capped to 0..3 |
| `threeInFour` | 1 if the team played at least 2 games in the previous 96 h |
| `form` | the team's mean pre-game margin residual over its last 10 games of the same season, from the team's perspective. The residual is actual margin minus the `bball-elo-2` predicted margin, with the same calibration. It is 0 below 5 games. |

Each feature enters the model as a home-minus-away difference.

## Candidates

The candidates are fixed now:

    logit p = logit p_base + β · x

β is fitted by maximum likelihood (no intercept, so the home advantage stays as in the baseline). The margin is
recomputed coherently: mu = marginSd · Φ⁻¹(p).

| Candidate | x |
|---|---|
| C1 rest | b2bDiff, restDiff, threeInFourDiff |
| C2 form | formDiff |
| C3 rest + form | all four |

## Splits

**Development (rolling origin).** Each test season is predicted with β and calibration fitted on earlier seasons
only:

- test 2024 ← fit 2023
- test 2025 ← fit 2023–2024

The selected candidate is the one with the lowest mean development log loss across the two test seasons. If none
beats the baseline's development log loss, the study stops and reports "no candidate".

**Held-out (untouched, scored once).** Season 2026 games through 2026-12-15, with β and calibration fitted on
2023–2025. Only the selected candidate is scored.

Earlier work (the `bball-hca-1` and `bball-drift-1` backtests) examined the 2026 home-margin bias. It did not examine
rest or form features on 2026.

## Pass criteria (held-out, all required)

1. The paired log-loss difference (candidate − baseline), as a game-level mean, has a 95% bootstrap CI (4,000
   resamples, seed 20261216) entirely below 0.
2. Margin MAE is not worse than the baseline (point estimate).
3. Brier score and winner accuracy are reported, but neither is a criterion.

## If it passes

Propose a prospective shadow `bball-rest-1`, recorded before tip-off beside production and never shown. It would use
the same promotion criteria as the existing shadows: at least 150 paired graded games, a paired log-loss CI below 0,
margin MAE not worse, and owner approval. Nothing is activated by this study.

## If it fails

Reject it and record the result. A new feature set, window or rule would be a new version.

## Known limitation

Production records forecasts up to 48 h ahead and refreshes them after each team final. The backtest uses every
result that started at least 6 h before tip-off, which matches production's latest pre-tip forecast (the one that is
graded) in most cases.
