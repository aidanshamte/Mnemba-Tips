# bball-rest-form-1: rest and recent form. Result: not passed, not proposed

[PROTOCOL.md](PROTOCOL.md) was committed first, as d029450 (sha256 in PROTOCOL.sha256). It fixed the candidates,
the splits and the pass criteria before any result was computed. Research only: no production model, forecast or
selection changed.

## Data

- 4,343 finished NBA games (2023-10-24 to 2026-12-15) from production `basketball_games`.
- Only schedule and final scores, which the free BALLDONTLIE tier keeps supplying.
- Injuries: not used. No licensed, timestamped pre-match injury observations exist in the database, and the injuries
  endpoint is not on the free tier.
- Box scores, lineups and odds from the trial: not used, because production could not keep receiving them.

## Development

Rolling origin; the 2026 season was not read. Log loss, lower is better:

| Test season | Baseline `bball-elo-2` | C1 rest | C2 form | C3 rest+form |
|---|---|---|---|---|
| 2024 (fit 2023) | 0.6272 | 0.6233 | 0.6266 | **0.6226** |
| 2025 (fit 2023–24) | 0.6120 | 0.6145 | **0.6099** | 0.6124 |
| Mean | 0.6196 | 0.6189 | 0.6183 | **0.6175** → selected |

- The selection was by the pre-registered rule. The gain was not consistent: C3 helped in 2024, not in 2025.
- The back-to-back effect is real in the raw data. Home teams on the second night of a back-to-back won 46.7% of 441
  games, against 55.5% when neither team was. The fitted effect was about −0.46 to −0.50 logit.

## Held-out

Season 2026, 381 games, 2026-10-20 to 2026-12-15, scored once. C3 coefficients fitted on 2023–2025:
b2b −0.326, rest −0.016, threeInFour −0.028, form +0.016.

| | Baseline | C3 | Paired difference (C3 − baseline), 95% CI |
|---|---|---|---|
| Log loss | 0.6679 | 0.6611 | −0.0068 [−0.0160, +0.0028] |
| Brier | 0.2351 | 0.2328 | – |
| Winner accuracy | 62.2% | 62.7% | – |
| Margin MAE | 12.198 | 12.188 | −0.010 [−0.173, +0.143] |

## Verdict

**Not passed.** The log-loss interval includes 0, so criterion 1 fails. Margin MAE was not worse, so criterion 2
passes.

- The direction is favourable, but the evidence is not strong enough to claim an improvement.
- No shadow is proposed from this study.
- A different feature set, window or rule would be a new version (for example, back-to-back only, or the effect fitted
  on top of `bball-hca-1`). It would need a fresh held-out period: the 2026 games used here are no longer untouched
  for rest or form features.

## Reproduce

```
node evaluate.mjs games.ndjson dev    # writes dev-results.json, dev-choice.json
node evaluate.mjs games.ndjson hold   # writes hold-results.json
```

`games.ndjson` is an export of `SELECT payload FROM basketball_games WHERE status='FT'`. It is not committed, because
it is provider data.
