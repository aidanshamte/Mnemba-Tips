# Live-integrity fixes, report reconciliation, goal-market evaluation and revenue readiness

Date: 9 December 2026. Base: `main` at `30081803d0f0` (PR #137), production revision `r-98199543d748`.
Status: review-only. Nothing in this branch is deployed. No production record was changed for this work. All production reads were bounded `SELECT` statements run through the existing import job at 0.25–0.5 vCPU, outside :00–:05 UTC.

Evidence levels used below:
- **Local**: fixed and tested on SQLite test databases.
- **PostgreSQL**: verified on an isolated PostgreSQL 18 cluster, running as the application role.
- **Production (read)**: measured from production records, read-only.
- **Not shown**: inconclusive or blocked.

## 1. The two reproduced defects (patch `mnemba-live-integrity.patch`)

The patch was written against the current `main`, applied cleanly, and was not already present.

| Check | Result | Level |
|---|---|---|
| Six new regression tests against the original code | All 6 fail | Local |
| Same tests with the patch | All 6 pass | Local |
| Full unit and system suite (`npm test`, exit 0) | 537 passed, 0 failed, 0 skipped (68 unit, 469 system) | Local |
| Type check (`tsc --noEmit`) | Passed | Local |
| Lint on changed files | 0 errors, 5 pre-existing warnings | Local |
| `git diff --check` | Clean | Local |
| New `tests/azure/live-integrity-postgres.test.mjs`, run as `mnemba_app` | Passes; fails on the original code (an empty scope graded 3 forecasts) | PostgreSQL |

### How the PostgreSQL test was run

The cluster was a disposable PostgreSQL 18 instance on localhost:55432. The test:
- builds the schema the way `scripts/azure/migrate.mjs` does, including the `_sqlite_rowid` identity columns;
- grants `mnemba_app` production's privilege rule. That rule was read from production on 2026-12-09: read/write on application tables, read-only on `bdl_*` and `tsa_*` tables, insert/read on shadow tables;
- runs every query under test as `mnemba_app`;
- drops its schema afterwards.

### What the PostgreSQL test covers

- Scoped grading of a finished match and its linked provider record.
- An unrelated match: its audit row is untouched.
- Idempotent repeat grading.
- A corrected final:
  - regrades both records;
  - keeps the earlier audit row;
  - leaves forecasts unchanged.
- The full scheduled audit agrees with the scoped result.
- An empty scope is a no-op.
- A stale live observation after a final changes neither the scoreboard nor the evidence; a genuine correction still applies.
- Legacy match-local grading (`prediction_results`) still works.

### Pre-existing problem found

The four existing `tests/azure` PostgreSQL tests fail the same way on unpatched `main`:
- `source_registry` / `fixtures` missing: their own schema setup is out of date;
- `_sqlite_rowid` missing: their schema builder omits that column.

This is test-harness drift, not a production defect. It is not fixed here.

### Production signature of defect A

In the last 60 days, 4 fixtures have a final scoreboard while their current evidence claim is non-final:
- `livescore:1831314`
- `fivedollar:3882243388`
- `fivedollar:2912587005`
- `fivedollar:1254540087`

They are not repaired here. A repair needs its own evidence-backed audit.

### Behaviour changes to review

- **Live finals.** Finals arriving through the 5DollarFootball live tick no longer recompute `team_form` or upcoming predictions straight away. The hourly models stage already owns that, and the live worker updates team profiles every 2 minutes.
- **Evidence season ID.** Evidence is now recorded with the resolved season ID. In production, 358 of 11,683 current fixture claims from the last 30 days carry a different season ID from the scoreboard row. Their next observation will write one new claim version each. This happens once; earlier versions are kept.

## 2. The 76% → 64% change

**Editions.** The figures are the email headline "Hit rate" of the shown-estimate population (`shown-card-1`):

| Report date (NY) | Headline | Correct / decisive |
|---|---|---|
| 2026-12-06 v2 | 65% | 133 / 206 |
| 2026-12-07 | 76% | 35 / 46 |
| 2026-12-08 | 64% | 36 / 56 |

The football "primary pick" headline has been empty since the 2026-12-03 edition: 0 qualifying picks in every report. Earlier editions showed 52% (Nov 30), 64% (Dec 1) and 78% (Dec 2) on 21, 22 and 9 decisive picks.

**Reconstruction.** Every headline was rebuilt today from the stored rows, and the same builder (`shownFootball`) was re-run on current data. Counts reproduce exactly: 133/73, 35/11 and 36/20. There were **0 settlement changes** on identical matches in all three editions. Row-set differences are identity relinks (for example, 9 rows replaced by 9 on Dec 7) and change no counts.

**Football**:

| | Dec 6 v2 | Dec 7 | Dec 8 |
|---|---|---|---|
| Matches listed / with pre-kickoff forecast | 339 / 212 | 82 / 47 | 114 / 56 |
| Correct–incorrect (void, pending, unresolved) | 133–73 (1, 4, 1) | 35–11 (0, 1, 0) | 36–20 (0, 0, 0) |
| Hit rate | 64.6% | 76.1% | 64.3% |
| Mean stated probability of decisive picks | 67.7% | 71.5% | 65.2% |
| Observed minus expected correct (SD) | −6.4 (6.5) | +2.1 (3.0) | −0.5 (3.5) |
| Double chance share of decisive picks | 31% | 50% | 32% |
| Match-winner share of decisive picks | 40% | 20% | 39% |
| Leans among decisive picks | 38 | 1 | 16 |
| Model | temporal-2 | temporal-2 | composite 22–11 (exp. 21.9); temporal-2 14–9 (exp. 14.5) |
| No forecast: listed too late / after kickoff | 67 | 33 | 26 |
| No forecast: fewer than 3 results per team | 55 | 2 | 28 |
| Duplicates counted | 0 | 0 | 0 |

**Attribution of the 11.8-point fall:**

- **Market and pick mix: about 6.3 points.** The stated probability of what was shown fell from 71.5% to 65.2%. On Dec 8 there were more match-winner picks and leans. The composite model, promoted 2026-12-08 15:10 UTC, supplied 33 of the 56 picks.
- **Sampling variation: about 5.5 points.** Dec 7 ran 2.1 hits above its stated probabilities; Dec 8 was at expectation. Two-proportion test: z ≈ 1.3, p ≈ 0.2.
- **Reporting or settlement errors: none found.** Counts reproduce and no settlements changed.
- **The two patched defects: not involved.** None of the 4 affected fixtures was a shown pick in these editions. The live-worker memory defect does not touch settlement.
- **Genuine predictive deterioration: not supported.** Each model hit at its stated rate on Dec 8.

**Basketball** (NBA, leans only): Dec 6 4–3, Dec 7 2–2, Dec 8 0–1 with 1 pending (now 1–1). The samples are too small to conclude anything.

## 3. Goal markets: chronological evaluation of existing models (no new candidate)

**Measured weakness.** The reports' 30-day lines show double chance at 73% stated / 65% observed and Over 2.5 at 68% / 60%. Those windows mix in `poisson-temporal-1` forecasts from before goal calibration.

**Population.**
- 590 canonical matches, each with a graded latest pre-kickoff forecast from `poisson-temporal-2` (public goal model), `poisson-temporal-1` and `dc-candidate-1` (existing low-score-dependence shadow).
- Development half: 294 matches (Dec 3–5). Untouched test half: 296 matches (Dec 5–9).
- Baseline: the constant rate from the development half.
- Scores are regulation scores from the grades. No lineups or post-match data are used as inputs.

### Test-half Brier differences (negative = better; 95% CI)

| Market | Stated / observed (temporal-2) | temporal-2 − baseline | temporal-2 − temporal-1 | dc-candidate-1 − temporal-2 |
|---|---|---|---|---|
| Over 0.5 | 93.6 / 93.2% | −0.0005 [−0.002, +0.001] | −0.0006 [−0.001, +0.000] | +0.0006 [−0.000, +0.001] |
| Over 1.5 | 76.2 / 77.0% | −0.0006 [−0.006, +0.005] | −0.0049 [−0.009, −0.001] | +0.0043 [+0.000, +0.008] |
| Over 2.5 | 52.4 / 51.7% | −0.0047 [−0.013, +0.004] | −0.0054 [−0.012, +0.001] | +0.0053 [−0.002, +0.012] |
| Over 3.5 | 30.4 / 33.4% | −0.0032 [−0.010, +0.003] | −0.0016 [−0.009, +0.006] | +0.0012 [−0.007, +0.009] |
| Both teams score | 52.3 / 56.4% | −0.0002 [−0.008, +0.008] | −0.0041 [−0.011, +0.002] | +0.0049 [−0.002, +0.011] |
| Home over 1.5 | 45.2 / 50.0% | **−0.0188 [−0.033, −0.004]** | −0.0021 [−0.006, +0.002] | +0.0009 [−0.004, +0.006] |
| Away over 1.5 | 34.2 / 31.8% | −0.0098 [−0.023, +0.003] | **−0.0128 [−0.021, −0.005]** | +0.0128 [+0.004, +0.022] |
| Home clean sheet | 31.3 / 30.4% | −0.0048 [−0.017, +0.007] | −0.0038 [−0.010, +0.002] | +0.0040 [−0.002, +0.010] |
| Away or draw | 54.7 / 51.7% | **−0.0208 [−0.040, −0.002]** | −0.0042 [−0.009, +0.001] | +0.0032 [−0.002, +0.009] |
| Home or draw | 68.8 / 78.0% | −0.0075 [−0.022, +0.007] | **−0.0128 [−0.018, −0.008]** | +0.0129 [+0.007, +0.019] |
| Draw no bet, home (no draws) | 59.2 / 68.8% | **−0.0275 [−0.050, −0.005]** | **−0.0162 [−0.024, −0.008]** | +0.0148 [+0.007, +0.023] |

### Match result (1X2), test-half log loss (296 matches)

| Model | Log loss | Correct call |
|---|---|---|
| Baseline | 1.0687 | — |
| `poisson-temporal-2` | 1.0283 | 47.6% |
| `poisson-temporal-1` | 1.0528 | 46.3% |
| `dc-candidate-1` | 1.0516 | 46.6% |
| `stat-features-1` | 1.0069 | 49.7% |

Paired difference, `stat-features-1` − `temporal-2`: −0.021 [−0.043, −0.000]. This is consistent with the composite promotion.

### Selection hit rates (temporal-2, favoured side at 65% or more)

| Market | Hit | Stated | n |
|---|---|---|---|
| Over 1.5 | 76.7% | 76.5% | 288 |
| Over/Under 3.5 (mostly under) | 70.8% | 71.7% | 236 |
| Home or draw | 84.3% | 78.0% | 191 |
| Away or draw | 66.4% | 73.5% | 116 |

Away or draw is overconfident; home or draw is underconfident.

No competition has 15 or more test matches, so there is no reliable per-competition breakdown yet.

### Findings

1. **The totals over-prediction is fixed in public.** `temporal-2` states 52.4% for Over 2.5 against 51.7% observed; `temporal-1` stated 55.9%.
2. **Goal totals and BTTS show no skill beyond the base rate** on ~300 untouched matches; every confidence interval includes zero. Result-side markets do show skill: draw no bet, away or draw, and home over 1.5.
3. **`dc-candidate-1` is not better than production** and is worse on 5 markets. It stays unpromoted. It is built on uncalibrated `temporal-1` totals, so its dependence term cannot recover calibration.
4. **Next experiment, chosen from finding 2:** test whether the existing `profile-football-1` shadow (2,753 graded forecasts) carries a team-level totals signal, on these same matches, before building anything new.

**Not evaluated here:**
- Half-time markets: no model or settlement exists.
- Corners: the count shadow is running and needs prospective data.
- Cards: excluded.
- Basketball candidates: 1 paired prospective game so far. The historical results are in `docs/models/bball-*.md`; there is no prospective decision.

## 4. Continuous learning: traced on production records

Five recent finals were traced (Chivas Guadalajara, Rosario Central, Once Caldas, CD Antofagasta, Independiente Medellín, 6–7 Dec).

**What worked in all five:**
- a pre-kickoff `temporal-2` forecast;
- a grade 1.5–2 h after kickoff;
- profile updates applied for the score and corners families;
- the team's next forecast lists that final as its latest form result (D, W, L, W, W, matching 1-1, 2-0, 0-1, 1-0, 2-0).

**One anomaly:** in one case (`fivedollar:3563313193`) the profile update came 26 h after the grade; the other four took about 1 h. The cause is not yet investigated.

## 5. Revenue readiness (short assessment)

**Two separate questions.**
- *A, does Mnemba earn revenue from customers?* Today, no: there is no payment, subscription or checkout code in the repository.
- *B, do users' selections produce betting returns?* This cannot be calculated. Football fixtures carry no odds (the field is null), and the NBA odds collected during the trial cover only about 6 hours (333 responses). Hit rate establishes neither A nor B.

**Operating cost (Azure actual cost, Nov 9 – Dec 8): $53.59.**

| Service | Cost |
|---|---|
| Container Apps | $36.78 |
| Virtual Network | $7.19 |
| Container Registry | $4.99 |
| Storage | $3.53 |
| DNS | $0.52 |
| PostgreSQL | $0.49 |
| Load Balancer | $0.08 |
| Email | $0.01 |

Not included:
- OpenAI usage;
- 5DollarFootballAPI;
- BALLDONTLIE, which converts to paid on 15 Dec unless cancelled;
- the domain.

The $0.49 PostgreSQL charge suggests a free allowance; confirm when it ends.

**Cost per analysed match.** About 110 football matches a day got a pre-kickoff forecast (667 over the Dec 3–8 reports), plus 3–7 NBA games. That is roughly 3,500 a month, or about **$0.015 per analysed match** (Azure only).

**One offering grounded in verified functionality:** a subscription to the midnight New York report and site access. It would provide:
- calibrated probabilities for every listed football match and NBA game;
- each forecast frozen before kickoff and graded against verified results, with its audit history;
- no tips, returns or accuracy promises.

**Break-even (assumptions are labelled, not prices):** 5% payment fees.

| Assumed monthly cost | at $9 / month | at $19 / month |
|---|---|---|
| $54 (Azure only) | 7 customers | 3 customers |
| $150 (assumed provider fees added) | 18 customers | 9 customers |

**Missing before charging for performance claims:**
1. Commercial licence terms for every data source shown. The TheSportsDB free key is dev/test only; LiveScore has retention and no-training terms; 5DollarFootballAPI and BALLDONTLIE commercial terms are unchecked.
2. Prospective evidence: the composite guard is at 33/150 matches and basketball at 1/150 paired games.
3. Timestamped odds before any returns claim.
4. Payment, terms, privacy and responsible-gambling wording, which needs your approval.

## Rollback

There is no schema change and no data migration.

- **Before release:** close the PR.
- **After a release:**
  1. Shift traffic back to the previous revision with `azure-deploy.yml action=shift-traffic`.
  2. Set the job images back to the previous image.
  3. Revert the merge commit.

Grades written by the scoped path are ordinary append-only audit rows. The scheduled full audit re-checks them either way.
