# Most likely selection per game: policy `most-likely-1`, corrected evaluation

Date: 9 December 2026, revised 17:30 UTC. Branch `feat/most-likely-selection` (PR #139).

Status: review-only. **Not activated**: production has no `selection-policy` decision row (read today). No production record was changed. Production reads were `SELECT` statements run through the existing import job (0.25 vCPU / 0.5 GiB). Each session ran with `default_transaction_read_only = on`, and the output confirmed it was `on`.

Evidence levels:
- **Synthetic**: constructed forecasts, scores and database failures in tests.
- **PostgreSQL 17 (CI)**: production's major version, in a disposable service container in the existing GitHub Actions gate, run as the application role.
- **Historical replay (Production, read)**: the policy applied to stored pre-kickoff forecasts and settled on stored finals.
- **Prospective**: selections shown after an activation. **There are none**; nothing has been activated.

## 0. What changed since the first draft of this PR

| First draft | Now |
|---|---|
| Team goal lines of 2+ and Asian handicaps of one goal+ were kept out of the ranking ("extreme lines"); basketball ±7.5 spreads too | **Removed.** Every line the models price and the registry settles is a candidate. The rule is the same for every line, and Over 0.5 remains eligible. |
| `loadSelectionPolicy` read a database error as "no activation" (`.catch(() => [])`) | **Fixed.** A failed lookup is an error (`SelectionPolicyUnavailable`), and nothing is selected under an assumed policy (§4). |
| "Profile updates: median 37 h after kickoff, 53% over 24 h" | **Corrected.** That figure was dominated by the launch catch-up: 808 finals from 25 Nov–1 Dec were applied together on 2 Dec at 17:00. Fresh finals since 2 Dec are applied within a median of 0.1–0.4 h (§6). |
| PostgreSQL verified on 18 only | **PostgreSQL 17** (production's major version) now runs in CI on every PR (§7). |

## 1. Restrictions changed

| Old (`matchday-preference-2`, `bball-selection-2`) | `most-likely-1` / `bball-most-likely-1` |
|---|---|
| Options kept only between 60% and 85% | No probability band. Probabilities are never clamped or rescaled. |
| Candidates: 1X2, double chance, BTTS, match totals 1.5 / 2.5 / 3.5 | **All 107 priced, settleable options**: the full market registry plus match and team over/under 0.5 |
| Ranked by distance above a fixed neutral distribution (1.4 v 1.1 goals) | Ranked by the option's own chance of winning. A refund or half result is never a win. Ties go to the lower refund chance, then registry order. |
| Cards fell back to the 1X2 favourite, labelled a lean | No fallback. The top option is shown with its chance, labelled "Most likely selection · not validated". The next five are listed in match details. |
| Fewer than 8 earlier matches, more than 90 days' rest, women/youth: no pick | Shown as stated limitations |
| Basketball: ≥ 60% and ≥ 5 points above base rate, behind a gate | Most likely among all stored items: winner incl. OT, total, team totals, spreads ±3.5 / ±7.5 |

## 2. Availability: genuine limitations only

| Market | Status | Limitation kind | Reason |
|---|---|---|---|
| Result, double chance, draw no bet | Candidate | | DNB ranked by its unconditional win chance; refund shown separately |
| Match and team goals 0.5, 1.5, 2, 2.25, 2.5, 2.75, 3.5 | Candidate | | Regulation time; whole and quarter lines push or half-settle |
| Asian handicap −1.5…+1.5; −1 three-way handicap | Candidate | | Whole and quarter lines push or half-settle |
| BTTS, clean sheet, win to nil, odd/even, exact goals 0–5, 2–3 goals, winning margin 1–3, correct score 0–3, result + BTTS, result + over 2.5 | Candidate | | |
| Half-time / second-half markets | Unavailable | Model | No validated period model or per-half settlement history |
| Corners | Unavailable | Model | Count model in shadow only, not validated |
| Cards | Unavailable | Data | Card definition unverified (second yellows, straight reds, bench cards) |
| Extra time, penalties, player markets | Unavailable | Model | No model, no settlement history |
| Lines beyond the priced ladder (goals 4.5+, handicap beyond 1.5) | Unavailable | Model | Not priced by current models; never invented |
| Basketball winner, total, team totals, spreads ±3.5 / ±7.5 | Candidate | | Integer lines push |
| Basketball quarter / half markets, player props | Unavailable | Model | No validated period settlement |
| Basketball games predicted before 3 Dec 06:03 UTC | Unavailable | Data | No market items were stored; the winner estimate is shown |

No market is withheld as a product preference. The tables live in `lib/football/selection-policy.mjs`, and a test enforces that every unavailable row carries a `model` or `data` reason.

## 3. Same-cohort comparison: historical replay

**Population**
- 1,892 canonical football matches, each with a stored pre-kickoff forecast; 1,824 decided.
- Outcomes: 59 pending, 6 void, 3 unresolved, 0 push.
- Every selector reads the same forecast: the latest pre-kickoff one, in public-model order.
- The forecast mix is 1,209 `poisson-temporal-1`, about 640 `poisson-temporal-2` and about 40 `sf1-pt2-1`.
- Settlement is `football-settlement-2` (regulation score).

| Selector | Correct / decisive | Hit rate (95% Wilson) | Mean stated | Selections |
|---|---|---|---|---|
| Old, as shown (preference + lean) | 1,178 / 1,824 | **64.6%** (62.4–66.7) | 68.8% | Away or draw 446, Over 2.5 419, home win 347, Over 1.5 244 … |
| Old, preferences only | 1,104 / 1,667 | 66.2% (63.9–68.5) | 70.6% | |
| **`most-likely-1`, corrected** | 1,767 / 1,824 | **96.9%** (96.0–97.6) | 97.4% | **Away team under 3.5: 865 (97.6% hit); Over 0.5: 540 (95.8%); home team under 3.5: 487 (96.8%)** |
| First draft, with exclusions (reference only) | 1,699 / 1,824 | 93.2% (91.9–94.2) | 94.3% | Over 0.5: 1,844 |

**Reading the corrected result**
- **It picks the most likely option, and the most likely option is nearly always a "nothing much happens" outcome.**
  - Every match is a team scoring at most 3, or at least one goal.
  - Median stated chance: 97.4%.
  - Over 0.5 wins the ranking only where its chance is higher than both team-under-3.5 lines, which happens in 540 matches. Nothing is forced either way.
- **The hit rate rises because the selected events are easier, not because any prediction improved.** The old and new selections never coincide. On the paired decisive matches, only the new selection was right in 598 and only the old one in 9.

**Calibration of the selected chance (decisive)**

| Band | Old as shown: n, hit vs stated | Corrected `most-likely-1`: n, hit vs stated |
|---|---|---|
| 60–65% | 463, 57.7% vs 62.2% | — |
| 65–70% | 354, 60.5% vs 67.3% | — |
| 70–75% | 320, 67.2% vs 72.6% | — |
| 75–80% | 423, 74.7% vs 77.6% | — |
| 80–85% | 130, 78.5% vs 81.4% | — |
| 90–95% | — | 59, 91.5% vs 94.7% |
| 95%+ | — | 1,765, 97.1% vs 97.5% |

- **Old rule:** overconfident by 3–7 points.
- **Corrected rule:** overconfident by 0.4 points in its main band and 3.2 points in the 90–95% band (n = 59).

**Brier and log loss of the selected outcome**
- Old: 0.223 and 0.637. New: 0.030 and 0.138.
- These are not a skill comparison, because the selectors predict different events.

**By period** (historical replay; the policy has no fitted parameters)

| Kickoff | Decisive | Old as shown | Corrected `most-likely-1` |
|---|---|---|---|
| Before 5 Dec | 1,269 | 64.0% | 96.6% |
| 5–9 Dec (previously inspected) | 538 | 65.8% | 97.8% |
| After 9 Dec 07:00 UTC | 17 | 70.6% (12) | **88.2% (15), stated 97.6%** |

Seventeen matches is far too few to conclude anything. The two misses are listed in §5.

**By competition, largest by decisive count** (new / old)

| Competition | Decisive | New / old |
|---|---|---|
| Bundesliga | 73 | 97.3% / 61.6% |
| 2. Bundesliga | 72 | 93.1% / 61.1% |
| Championship | 39 | 94.9% / 56.4% |
| Serie B | 37 | 97.3% / 70.3% |
| Bolivia Primera | 31 | 96.8% / 67.7% |
| AFC Champions League Elite | 31 | 100% / 54.8% |

**Prospective performance: none.** No activation is recorded, so no selection has been shown under this policy. Nothing in this section is a prospective result.

### Basketball (historical replay)

- **Population:** 72 finished NBA games with a pre-start `bball-elo-2` prediction. Stored market items exist only for the 20 games predicted since 3 Dec 06:03 UTC.
- **Corrected rule:**
  - picks home +7.5 in 16 games and away +7.5 in 4;
  - 13 of 20 correct, 65% (43.3–81.9);
  - stated 81.6%, so overconfident by about 17 points, on a tiny sample.
- **Old lean** on the same 20 games: 11 correct.
- **Conclusion: inconclusive.** The overconfidence is a warning sign for the spread SD, not a result.

## 4. A failed policy lookup can no longer change a selection

- **`loadSelectionPolicy`** no longer swallows errors.
  - On success it stores a snapshot for that store.
  - On a database error it uses the last snapshot, and only for times at least 5 minutes before that snapshot was read. Decisions are append-only, so a row committed just after a read could carry an earlier timestamp; the margin covers that.
  - For any other time it throws `SelectionPolicyUnavailable`. With no snapshot, the load itself throws.
- **Match page, analysis view and lists** (`decideWithPolicy`): show "Selection unavailable", with no selection and no lean fallback. The decision is not made under the previous rule.
- **Cards** (`matchCards`): an affected card has `pick: null` and a `selectionError`. Forecasts the snapshot covers keep their recorded selection.
- **Reports** (`shownFootball`): if any card has a `selectionError`, the report is not built and is retried. A report is never written under an assumed policy. New report rows also record `selectionPolicy` for each selection; stored reports are not touched.
- **Basketball** (selection frozen in the prediction): no production prediction is recorded that run. The stage reports `degraded` and retries next run. Earlier predictions keep their frozen selection and rule. Shadows and grading continue.
- **Regression tests (synthetic):**
  - load fails without a snapshot;
  - the snapshot answers covered times and throws after;
  - `decideWithPolicy` gives "Selection unavailable", not the previous rule;
  - the card shows no selection and no lean, and the report is refused;
  - the same store keeps the recorded selection;
  - basketball records nothing while broken and predicts normally on the next run, under the rule read from the record.

## 5. Real stored traces (historical replay, corrected rule)

| Match | Forecast (saved → kickoff) | Probabilities (xG; 1X2) | Ranked top 3 (of 107) | Old shown | New selection | Regulation score |
|---|---|---|---|---|---|---|
| Mohun Bagan v Bengaluru, ISL | `30df18d8…` `sf1-pt2-1`, 9 Dec 12:01 → 14:00 | 1.37 / 1.25; 43.0 / 26.9 / 30.1 | Bengaluru under 3.5 96.2%; Mohun Bagan under 3.5 95.0%; Over 0.5 92.7% | Lean home 43.0%: incorrect | Bengaluru under 3.5 goals 96.2%: **correct** | 0–1 |
| Esperance v Hammam Sousse, Tunisia | `19bdd95c…` `sf1-pt2-1`, 9 Dec 12:01 → 13:00 | 2.09 / 0.15; 70.5 / 20.1 / 9.3 | Hammam Sousse under 3.5 **100.0% (rounded)**; under 2.5 99.95% | Home win 70.5%: correct | Hammam Sousse under 3.5: **correct** | 1–0 |
| Odisha v Goa, ISL | `65c26da6…` `sf1-pt2-1`, 9 Dec 00:01 → 11:30 | 1.33 / 1.32; 32.4 / 27.9 / 39.7 | Goa under 3.5 95.5%; Odisha under 3.5 95.4%; Over 0.5 93.0% | Away or draw 67.6%: correct | Goa under 3.5 95.5%: **incorrect** | 3–5 |
| Kawasaki v Yokohama F.M., Emperor's Cup | `f7d97827…` `poisson-temporal-2`, 9 Dec 09:56 → 10:00 | 1.62 / 1.27; 45.5 / 24.4 / 30.1 | Yokohama under 3.5 96.0%; Over 0.5 94.4%; Kawasaki under 3.5 91.9% | Over 1.5 78.3%: correct | Yokohama under 3.5 96.0%: **incorrect** | 0–4 |

- **What production displayed:** the old selection, because the policy is not active.
- **Display issue found:** the Esperance trace shows a chance that rounds to 100.0%; the model's value is 0.99995. Stating 100% implies certainty, so the display needs a "> 99.9%" form before any activation. This is not done yet (§8).

## 6. Learning delays: fresh finals, late finals, historical imports, supplementary statistics (Production, read)

**Population and classes**
- Football score updates for kickoffs in the last 14 days, using the first application per canonical match.
- Each match is classified from its `fixture` claims (first time listed, first time seen final):

| Class | Definition | n | Kickoff → first final seen | First final seen → applied |
|---|---|---|---|---|
| **Fresh verified final** | Listed before kickoff; final seen ≤ 4 h after kickoff | 1,912 | median 1.95 h (p90 2.74) | median 0.9 h; p90 104 h (see below) |
| **Late final** | Listed before kickoff; final first seen > 4 h after kickoff (721 LiveScore-only) | 760 | median 26.7 h (p90 123) | median 6.9 h |
| **Historical import** | First listed after kickoff (216 LiveScore) | 218 | median 24.3 h | median 27.8 h |
| No claim evidence | Claims not retained | 26 | — | kickoff → applied median 2.5 h |

**Fresh finals by kickoff day** (first final seen → applied)

| Kickoff | n | Within 3 h | Over 24 h | Median |
|---|---|---|---|---|
| 25 Nov – 1 Dec | 764 | 0 | 702 | 22–164 h |
| 2 – 6 Dec | 911 | 881 | 0 | 0.1–0.4 h |
| 7 Dec | 86 | 4 | 1 | 10.7 h |
| 8 – 9 Dec | 151 | 151 | 0 | 0.2–0.4 h |

**Findings**
1. **The long delays were the launch catch-up, not an ongoing defect.** Profile learning began on 2 Dec. The 808 updates applied at 17:00 that day were the backlog of 25 Nov–1 Dec finals. Since then, fresh finals are applied within a median of 0.1–0.4 h. The 26 h case in register #27 belongs to the 7 Dec episode: 82 updates were applied together at 06:00 on 8 Dec. **Cause not established** from these records.
2. **The 2-minute live learning path has been off since 3 Dec 09:00** (`profiles:tick` last ran then). `profileTick` runs only when `caughtUp` (backlog < 50). The backlog has been 84–86 since then:
   - 82 are AET/PEN finals with no regulation-time score (69 LiveScore, 16 openfootball, 1 5DollarFootballAPI);
   - they can never be applied (held as `invalid`), so the gate never opens.

   Fresh finals are therefore applied by the hourly runs instead: applied minutes cluster at :00–:02 (`mnemba-update-0`) and :22–:23 (`mnemba-update-1`). As a side effect, every hourly run performs the full 400-day scan. **Proposed fix, not made:** count only processable finals in the gate. This is a learning-pipeline change and needs its own review.
3. **Late finals are a data-arrival delay.** LiveScore-only matches first show a final a median 26.7 h after kickoff, then are applied in a median of 6.9 h.
4. **Historical imports** (listed after kickoff) wait a median of 27.8 h from first final to applied. They mostly arrived during the launch backlog.
5. **Supplementary statistics are separate by design** and never block goals:
   - corners are applied a median 2.3 h after kickoff (655);
   - 72 h `missing` markers are written as designed (corners 956, cards 1,453), with cards unverified;
   - 712 legacy combined `stats` records were applied a median 95 h after kickoff, as part of the launch catch-up.
6. **Basketball** (81 updates): kickoff → applied median 39.7 h; observed → applied 16.7 h. These are not separated into classes; basketball has no claim history. **Not established.**

## 7. Tests and verification

**Synthetic tests**
- `tests/system/selection-policy.test.mjs`, 13 tests:
  - every registry line and every 0.5 line is a candidate and priced;
  - formerly excluded lines settle correctly;
  - an option above 85% is chosen;
  - the displayed selection is the first in the ranking;
  - DNB push;
  - limitations are stated;
  - availability has a kind for every limitation;
  - settlement;
  - basketball including ±7.5;
  - activation windows;
  - cards before and after activation;
  - old report text unchanged;
  - lookup-failure cases (§4).
- `tests/system/basketball.test.mjs`: unreadable policy means no production prediction, and the next run retries.

**Full suite and static checks**
- npm exit 0: 68 + 483 tests.
- `tsc --noEmit` (both configs) clean.
- Lint at the 83-error baseline.
- `git diff --check` clean.

**PostgreSQL 17** (production is 17.11)
- `.github/workflows/ci.yml` now starts the official `postgres:17` image, pinned by digest, as a disposable service.
- It runs `tests/azure/live-integrity-postgres.test.mjs` as a separate `mnemba_app` role with production's grant rule.
- A version test fails if the server is not major version 17, and fails instead of skipping if the URLs are missing.
- The approved environment is the existing public-repository CI: no local binaries and no new spending. The result is on the PR's CI run.
- Locally, the same tests pass on PostgreSQL 18, and the version guard correctly fails there when 17 is required.

## 8. Limitations, open items and rollback

**Limitations and open items**
- **Owner decision.** Activation would make football cards read "Team under 3.5 goals" or "Over 0.5 goals" at a median 97.4%. That is calibrated within about 0.5 points in its main band, but carries little match-specific information. It is the owner's decision; nothing is activated.
- **Display.** Chances that round to 100% must be shown as "> 99.9%" before activation.
- **Basketball.** Spread selections are overconfident on 20 games; the spread SD needs review.
- **Evidence.** No untouched or prospective evidence exists yet; 17 later matches only.

**Rollback**
- **No schema change.**
- **Before activation:** revert.
- **After activation:** `node scripts/azure/selection-policy.mjs deactivate --confirm "<note>"`. Forecasts saved in the window keep the selection they were shown with.
- The CI change can be reverted independently.

## 9. Release addendum (owner authorised release and activation, 9 Dec 2026)

**Precision**
- Probabilities are ranked, stored and served at full precision.
- Removed rounding: selection ranking, card picks, cached analysis states, basketball market items and the list rank key.
- Every display goes through `lib/chance.mjs` `formatChance`: an estimate below 1 never reads "100%" (shown as ">99%" or ">99.9%"), and one above 0 never reads "0%".
- Whole-percent displays previously showed 0.995–0.999 as "100%".

**Labels**
- One `strengthLabels` helper covers cards, carousel, basketball cards and reports: "Most likely selection · Not validated".
- Previously a most-likely pick fell through to "Lean only", and a basketball possible selection read "Model preference".

**Independent activation per sport**
- Each decision row names one sport, and each sport has its own activation and rollback history.
- Commands:
  - `scripts/azure/selection-policy.mjs activate --sport football --confirm "<note>"`
  - `scripts/azure/selection-policy.mjs activate --sport basketball --confirm "<note>"`
  - the same with `deactivate` to roll back one sport.
