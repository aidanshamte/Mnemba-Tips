# Basketball shadows: fair paired comparison (2026-12-16)

`fair.mjs` compares `bball-elo-2` (production) with the pre-registered shadows `bball-hca-1` and `bball-drift-1`.

## Rules

- **Same games only.** A game counts only if all three models have a latest forecast recorded before tip-off (the
  row production grades) and the game has a verified final.
- **Overtime.** Finals include overtime, so winner, margin, spreads and totals are all settled on the full game.
- **Spreads.** Home +/-3.5 and +/-7.5 are half-point lines, so they cannot push. Cover probabilities for each model
  use the margin standard deviation recovered from production's own recorded spread prices; the shadows use the
  same calibration.
- **Totals.** Both shadows copy production's total unchanged, which the script verifies, so totals cannot separate
  the models.
- **No odds.** No bookmaker odds were recorded for published picks, so nothing here measures profit.
- **Data.** `extract.sql` exports the rows. `results-2026-12-16.json` is the output on 41 paired games, 2026-12-09
  to 2026-12-15.

## Verdict on 2026-12-16

**Inconclusive.** Promotion needs 150 or more paired games, and the paired log-loss intervals still include 0.
