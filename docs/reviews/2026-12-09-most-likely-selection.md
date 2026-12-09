# Most likely selection per game: policy `most-likely-1`, evaluation and activation plan

Date: 9 December 2026. Branch `feat/most-likely-selection`, stacked on `fix/live-integrity` (PR #138). Production revision `r-98199543d748`.

Status: review-only. Nothing here is deployed or activated. No production record was changed. Production reads were `SELECT` statements run through the existing import job (0.25 vCPU / 0.5 GiB). Each session set `default_transaction_read_only = on`, and the setting was confirmed as `on` in the output.

Evidence levels:
- **Synthetic**: constructed forecasts and scores in tests.
- **PostgreSQL 18**: isolated cluster, run as the application role. Production runs **PostgreSQL 17.11**; see §8.
- **Production (read)**: stored production records, read-only.
- **Not shown**: inconclusive or blocked.

## 1. Restrictions changed

| Old restriction (`matchday-preference-2`, `bball-selection-2`) | `most-likely-1` / `bball-most-likely-1` |
|---|---|
| Options kept only between 60% and 85% | No probability band. Probabilities are never clamped or rescaled. |
| Candidates limited to 1X2, double chance, BTTS and match totals 1.5 / 2.5 / 3.5. No 0.5 lines. | Every supported, settleable pre-match option: 83 per match (§2). This includes match and team over/under 0.5. |
| Ranked by distance above a fixed neutral distribution (1.4 v 1.1 goals) | Ranked by the option's own chance of winning. A refund (push) or half result is never counted as a win. Ties go to the lower refund chance, then registry order. |
| Cards fell back to the most likely 1X2 outcome, labelled a lean | No fallback. The top-ranked option is shown with its actual chance, labelled "Most likely selection · not validated". The next five options are listed in match details. |
| Fewer than 8 earlier matches, more than 90 days' rest, or a women's/youth competition: no pick | Same facts are shown as stated limitations; the estimate is no longer hidden. |
| Basketball: probability ≥ 60% and ≥ 5 points above base rate, behind a policy gate | Most likely among the stored items (winner incl. OT, total, team totals, spreads ±3.5) |

Two line families stay in match details but are not candidates. Measured on 1,500 stored forecasts, a pure ranking turns them into near-certainties unrelated to the game:
- **Team total lines of 2 or more:** team under 3.5 would be chosen in 87% of matches, at a median 97%.
- **Asian handicaps of one goal or more.**

Basketball spreads of ±7.5 are excluded for the same reason: the old `bball-selection-1` chose "home +7.5" in 107 of 156 games. No line was added to manufacture certainty. The 0.5 lines are standard, settleable lines that were previously excluded.

## 2. Availability by market category

| Market | Status | Reason |
|---|---|---|
| Match result, double chance, draw no bet | Candidate | DNB is ranked by its unconditional win chance; its refund chance is shown separately |
| Match goals 0.5, 1.5, 2, 2.25, 2.5, 2.75, 3.5 | Candidate | Settled on regulation time. Whole and quarter lines can push or half-settle. |
| Team goals 0.5 and 1.5 | Candidate | |
| Team goals 2 and above | Details only | Near-certain unders (measured above) |
| BTTS, clean sheet, win to nil, odd/even, exact goals, goal range, winning margin, correct score, result + BTTS, result + over 2.5, Asian handicap within one goal, −1 three-way handicap | Candidate | |
| Asian handicap of one goal or more | Details only | Extreme line |
| Half-time and second-half markets | Unavailable | No validated period model or per-half settlement history |
| Corners | Unavailable | Provisional count model in shadow only |
| Cards | Unavailable | Card definition unverified (second yellows, straight reds, bench cards); estimates withheld (register #14, #18) |
| Extra time, penalties, player markets | Unavailable | No model or settlement history |
| Basketball winner (incl. OT); total and team totals | Candidate | |
| Basketball spreads ±3.5 / ±7.5 | Candidate / details only | Extreme line |
| Basketball quarter, half and player markets | Unavailable | No validated period settlement |

These tables are `FOOTBALL_AVAILABILITY` and `BASKETBALL_AVAILABILITY` in `lib/football/selection-policy.mjs`.

## 3. Before and after on the same matches (Production, read)

**Population**
- 1,872 canonical football matches with a pre-kickoff forecast, kicked off up to 9 December 05:48 UTC.
- One forecast per match: the latest pre-kickoff one, in public-model order (`sf1-pt2-1`, then `poisson-temporal-2`, then `poisson-temporal-1`).
- The resulting mix is 1,209 `poisson-temporal-1`, 628 `poisson-temporal-2` and 35 `sf1-pt2-1` forecasts.
- Both selectors read the same forecast. Both are settled by the production rule `football-settlement-2` (regulation score).
- Outcomes are identical for each selector: 59 pending, 6 void, 0 push, 0 unresolved.

| Selector | Decisive | Correct | Hit rate (95% Wilson) | Mean stated chance | Most frequent selection |
|---|---|---|---|---|---|
| Old, as shown (preference + lean fallback) | 1,807 | 1,166 | **64.5%** (62.3–66.7) | 68.8% | Away or draw 441, Over 2.5 418 |
| Old, preferences only | 1,651 | 1,092 | 66.1% (63.8–68.4) | 70.6% | |
| Old, leans only | 156 | 74 | 47.4% (39.8–55.2) | 49.8% | 1X2 favourite |
| **`most-likely-1`** | 1,807 | 1,682 | **93.1%** (91.8–94.2) | 94.3% | **Over 0.5 goals in 1,825 of 1,872 (97.5%)**, median 94.5% |
| Variant: no 0.5 lines (comparison only) | 1,807 | 1,419 | 78.5% (76.6–80.4) | 82.3% | Over 1.5 in 1,043, home or draw 322, under 3.5 246 |

**What this means**
- **The hit rate rises because the selected events are easier, not because any prediction improved.** Under `most-likely-1`, the most likely supported outcome is "at least one goal" in 97.5% of matches. That is the honest result of the requested rule.
- **The two selectors never chose the same option** (0 of 1,872). Paired on 1,807 matches, only the new selection was correct in 570 and only the old one in 54.
- **The new card would show Over 0.5 in almost every match.** That gives little information to tell games apart. Forcing variety would contradict the brief, so the choice of rule is the owner's (§7).
- **The variant without 0.5 lines is overconfident.** Its 90–95% bin hit 82.2% against 91.8% stated (n = 135).

**Calibration of the selected chance (decisive matches)**

| Stated band | Old as shown: n, hit vs stated | `most-likely-1`: n, hit vs stated |
|---|---|---|
| < 50% | 104, 43.3% vs 43.6% | — |
| 60–65% | 460, 57.8% vs 62.2% | — |
| 65–70% | 351, 60.1% vs 67.3% | — |
| 70–75% | 317, 66.9% vs 72.6% | — |
| 75–80% | 416, 74.8% vs 77.6% | — |
| 80–85% | 130, 78.5% vs 81.4% | — |
| 85–90% | — | 120, 85.8% vs 88.3% |
| 90–95% | — | 931, 92.2% vs 93.2% |
| 95%+ | — | 756, 95.4% vs 96.5% |

- **Old rule:** overconfident by 3 to 7 points in every band from 60% upward.
- **`most-likely-1`:** overconfident by about 1 to 2.5 points, but it separates its bands (85.8% → 92.2% → 95.4%).
- **Brier and log loss:** these were computed on the selected outcome. Old: 0.223 and 0.638. New: 0.064 and 0.249. They are not a skill comparison, because the two selectors predict different events.

**By period** (the policy has no fitted parameters)

| Period | `most-likely-1` | Old as shown |
|---|---|---|
| Before 5 Dec | 93.2% (1,269) | 64.0% |
| 5–9 Dec, previously inspected | 92.8% (538) | 65.8% |
| After 9 Dec 07:00 UTC (untouched) | 0 settled matches | — |

So **no untouched evaluation exists yet.** The extreme-line exclusion was chosen by looking at stored forecasts only, not at results.

**By competition:** largest by decisive count. Each cell is new hit rate / old hit rate; n is the same for both.

| Competition | Decisive | New / old |
|---|---|---|
| Bundesliga | 73 | 93.2% / 61.6% |
| 2. Bundesliga | 72 | 90.3% / 61.1% |
| Championship | 39 | 94.9% / 56.4% |
| Serie B | 37 | 100% / 70.3% |
| UEFA Champions League | 27 | 96.3% / 40.7% |
| Segunda | 28 | 82.1% / 67.9% |

All competition samples are small. None has its own qualification.

**Market of the new selection**
- Over 0.5: 1,825 selections, 93.3% correct.
- Under 3.5: 23 selections, 90.5% correct.
- Away under 1.5: 10, 77.8%. Home under 1.5: 7, 83.3%.
- Home or draw: 6, 75%. Away or draw: 1, 100%.

### Basketball (Production, read)

- **Population:** 72 finished NBA games with a pre-start `bball-elo-2` prediction. None went to overtime.
- **Old selections:** `bball-selection-2` never qualified a pick (0 of 72), because its policy gate did not pass. Every shown estimate was the winner lean: 41 of 72 correct, 56.9% (45.4–67.7).
- **Stored market items** exist only for 20 games, those predicted since 3 December 06:03 UTC.
- **Paired on those 20 games:** old lean 11 correct, `bball-most-likely-1` 14 correct (70%, 48.1–85.5). The new selection was home +3.5 in 13 games, away +3.5 in 4, and a total in 3.
- **Conclusion: not shown** (sample too small). For games without stored items, the card keeps the winner estimate and states that no market comparison is available.

## 4. Did any model improve?

**No model was changed or promoted in this work.** This is a selection-policy change only. Model evidence gathered at the same time:

- **`profile-football-1` as a goals signal** (Production, read): 639 paired finished matches, latest pre-kickoff forecasts, compared with `poisson-temporal-2`. Negative differences mean the profile model is better.
  - Over 2.5 log loss: +0.010 (95% bootstrap −0.008 to +0.026).
  - Over 2.5 Brier: +0.004 (−0.003 to +0.011).
  - BTTS log loss: +0.010 (−0.004 to +0.026).
  - 1X2 log loss: −0.022 (−0.043 to +0.000).
  - **Not better for goals. For 1X2 it is borderline**: the interval touches zero, and these are mostly previously inspected matches. It does not meet `PROFILE_GATE`. It is a candidate for a pre-registered prospective test only.
- **Profile update lag** (Production, read), for matches kicked off in the last 14 days:
  - Football, 4,342 applied updates: kickoff → applied median 37 h, p90 125 h; 2,285 (53%) were applied more than 24 h after kickoff. Observed → applied median 9.1 h, p90 107 h. A further 2,512 updates are in state `missing`.
  - Basketball, 81 updates: median 40 h.
  - The 26 h case in register #27 is therefore typical, not an outlier. **Cause not established in this phase.** Recorded as an open finding.

## 5. Real stored traces (Production, read; selection as it would be after activation)

| Match | Forecast (saved → kickoff) | Evidence → probabilities | Ranked candidates (top 3) | Old shown | New selection | Settlement (regulation) |
|---|---|---|---|---|---|---|
| Aston Villa v PSG, UCL | `3a82ecfd…` `sf1-pt2-1`, 8 Dec 15:01 → 20:00 | 10 earlier matches each; xG 1.15 / 2.00; 1X2 23.6 / 26.5 / 50.0 | Over 0.5 95.7%; PSG over 0.5 86.5%; Over 1.5 82.3% | Away or draw 76.4%: correct | Over 0.5 goals 95.7%: **correct** | 1–1 |
| Roma v Sporting, UCL | `0da9170b…` `sf1-pt2-1`, 8 Dec 15:01 → 20:00 | xG 2.03 / 1.20; 1X2 53.8 / 24.7 / 21.6 | Over 0.5 96.1%; Roma over 0.5 86.9%; Over 1.5 83.3% | Over 2.5 62.7%: incorrect | Over 0.5 goals 96.1%: **incorrect** | 0–0 |
| América de Cali v Atl. Bucaramanga | `28525d5a…` `sf1-pt2-1`, 9 Dec 00:01 → 01:15 | xG 1.35 / 1.28; 1X2 44.1 / 26.8 / 29.1 | Over 0.5 92.8%; home over 0.5 74.2%; Over 1.5 73.9% | Lean home 44.1%: incorrect | Over 0.5 goals 92.8%: **correct** | 1–2 |
| Real Cartagena v Envigado | `544c12fd…` `sf1-pt2-1`, 8 Dec 15:01 → 22:45 | xG 1.49 / 1.09; 1X2 43.9 / 28.2 / 27.9 | Over 0.5 92.4%; home over 0.5 77.6%; under 3.5 74.0% | Lean home 43.9%: correct | Over 0.5 goals 92.4%: **correct** | 2–0 |

- **What production displayed:** the old selection, because the policy is not active.
- **What the new column shows:** the output of the same code path the card uses once a forecast is saved after activation. The ranking and settlement come from the stored forecast and the stored final.

## 6. Versioning, history and reports

- **Recording the policy.** Activation is an append-only row in `model_release_decisions` (`model_version = 'selection-policy'`). Production has none (read today), so the shipped code changes no card.
- **Which forecasts use it.** A forecast uses `most-likely-1` only if it was saved inside an activated window. Earlier forecasts keep the old rule on every surface. That means historical selections and existing reports are never re-selected: one test covers cards and another covers report text.
- **One implementation everywhere.** The match page, analysis view, recommendation list, match cards, carousel and daily reports all call `decideRecommendation` with the same policy resolver.
- **Basketball** selections stay frozen in the prediction payload at creation.
- **Grading.** The primary selection is settled from its full option (side, line, score), so team totals settle on the team's own goals. Grading and learning are unchanged and idempotent.
- **Known limitation.** The application role has the ordinary read/write/delete grant on `model_release_decisions`, so the history is append-only by code, not by permission. This is documented in the PostgreSQL test.

## 7. Owner decision required before activation

Activating `most-likely-1` makes nearly every football card read "Over 0.5 goals" at about 92–97%. That is what the rule asked for ("the most likely, best-supported selection") and it measures as calibrated to within about 1–2.5 points, but it carries little match-specific information. The options:

1. **Activate `most-likely-1` as built.** Highest hit rate; mostly Over 0.5.
2. **Activate a variant without 0.5 lines.** 78.5% hit; more varied; overconfident above 90% (needs recalibration first). Not implemented as a policy; the measurement above is for comparison.
3. **Keep the previous policy.** 64.5% as shown; overconfident by 3–7 points.

**My recommendation:** do not activate before reviewing this table. If option 1 is chosen, keep the "not validated" label until the per-market qualification has 100 decisive post-activation results.

**To activate (owner-approved only):** `node scripts/azure/selection-policy.mjs activate --confirm "<note>"`, run from the import job after this branch is deployed. `status` shows the history.

## 8. Tests, limitations and rollback

**Tests**
- **Synthetic:** `tests/system/selection-policy.test.mjs`, 10 tests. They show that:
  - Over 0.5 is compared;
  - an 86%+ option is chosen but was dropped by the old band;
  - the displayed selection equals the first in the ranking, with probabilities unchanged;
  - DNB is ranked by its win chance, and a draw settles as a push;
  - limitations are stated and nothing is selected after kickoff;
  - every category has an availability status;
  - team totals, extra time, quarter and whole lines settle correctly;
  - the basketball winner includes overtime, integer lines push and ±7.5 is excluded;
  - the activation and deactivation windows work;
  - cards before and after activation behave correctly;
  - old report text is unchanged.
- **Full suite:** npm exit 0, 68 + 479 tests.
- **Static checks:** `tsc --noEmit` clean. Lint shows 83 errors, equal to the CI baseline. `git diff --check` clean.
- **PostgreSQL 18, as `mnemba_app`:** a new test covers decision insert and read, the cards versioned by forecast time, and the delete limitation. 2 of 2 pass.

**Limitations**
- **PostgreSQL 17 not tested.** Production is PostgreSQL **17.11**. The isolated runs (here and in PR #138) used 18, and I could not run a PostgreSQL 17 cluster in this session: running downloaded binaries was not permitted. This change adds no schema and uses only `INSERT` and `SELECT` on an existing table, but the version requirement is **not yet met**.
- **No untouched results yet** (§3).
- **Basketball evidence is 20 games.**
- **The new hit rate is not a model improvement** and must not be presented as one.

**Rollback**
- **Before activation:** nothing to undo; the code is inert. Revert the commit if needed.
- **After activation:** `node scripts/azure/selection-policy.mjs deactivate --confirm "<note>"`. Forecasts saved after that point use the previous rule. Forecasts saved inside the window keep the selection they were shown with, which is required for honest history.
- **No schema change** and no data migration.
