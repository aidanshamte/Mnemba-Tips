# Live-result and forecast-evidence integrity — local review

Date: 9 December 2026. Base: `30081803d0f0a1d20bbfefeedc9640bbb813d8b4` (PR #137).

Status: local patch only. Nothing pushed, released or changed in Azure. No production data or provider quota was used.

## Confirmed defects and fixes

### 1. Full archive grading inside the small live worker

`fdfaLiveTick` used the full fixture-save path when a match left the live list. That path recomputed legacy predictions and invoked `ModelLab.grade`, which loaded every saved analysis forecast and latest audit payload. The write cap limited writes, not memory used by those reads.

The live tick now saves finals through lightweight ingestion, then grades only the requested fixture IDs and their canonical linked records. The forecast, conflict, audit and sibling-result queries are scoped at the database boundary. An empty target list is a no-op. Legacy match-local grading still runs; published-pick settlement and the scheduled full-archive audit remain available.

Tests verify immediate grading, linked finals, repeat-run idempotence, later score corrections with appended audit history, unchanged original forecasts, exclusion of unrelated forecast/audit payloads and the empty-scope guard.

This proves that the unwanted archive reads are removed from this path. It does **not** establish that this was the sole cause of the reported production memory crashes or measure a production memory reduction.

### 2. Rejected observations could still replace forecast evidence

`FootballService.saveFixtures` correctly rejected stale observations, but its subclass subsequently recorded evidence for every original input, including rejected rows. A synthetic regression reproduced a correct 2–1 final in the scoreboard alongside a current evidence claim saying 0–0 and still in play. `captureMemo` excludes non-final claims, so that verified result could disappear from the history used by later forecasts.

The base writer now returns accepted, season-resolved observations. Only those observations update evidence and downstream match-local processing. Tests cover scheduled and live ingestion, an older live minute, genuine lower-score corrections and preservation of earlier evidence versions.

No existing production claims have been repaired. Any affected historical records need a separate bounded, evidence-backed audit; this patch prevents recurrence after release rather than inventing historical evidence timestamps.

## Verification

- Six new regression tests failed against the original behavior and pass after these fixes.
- Full unit/system suite: **537 passed, 0 failed, 0 skipped**. Unmocked fetch was disabled during the run; databases were local test databases.
- Azure-oriented suite: **4 passed, 4 skipped**. The skipped cases require PostgreSQL; no production database connection is configured here.
- Type check: passed.
- Azure-target production build: passed; background updates and build telemetry disabled.
- Lint on changed JavaScript files: 0 errors, 5 pre-existing warnings.
- `git diff --check`: passed.
- Dependencies installed from the frozen lockfile with the repository's pinned pnpm 11.19.0 and lifecycle scripts disabled. Dependency and lock files are unchanged.

## Deliberately unchanged

Basketball Studio and models; football probability models and qualification thresholds; banners, cards, filters and all-game visibility; provider budgets, billing, trial deadlines, report schedule and schema. No model promotion or tuning based on recent losses.

The scheduler already continues after an ordinary stage exception. The daily roster incident cannot be diagnosed from the handoff alone: deadline exhaustion and lease contention can stop later stages. No speculative scheduler change was made.

## What is not established

This checkout contains code and prior evaluation write-ups, not the three saved production reports behind the reported 76% → 64% change. No accuracy improvement, 90% hit rate, financial return, production crash recovery or report-drop cause is claimed by these tests.

Next production checks, through the existing reviewed release process:

1. Verify these SQL paths against PostgreSQL and the actual application role before deployment.
2. Observe a natural final: ingest → scoped grade → published result, including a forecast on a linked provider record. Check worker memory and restart counts over a live match window.
3. Audit current final-result evidence for the reproduced inconsistency; retain provenance and historical as-of times when considering any repair.
4. Reconcile the last three report editions using their stored original selections, exact match counts, market/league mix, model versions and settlement corrections. Compare models on the same matches; do not increase the headline by hiding games or selecting winning markets afterward.

No external write, PR, deployment, paid capacity increase or automatic promotion is authorized by this local review.
