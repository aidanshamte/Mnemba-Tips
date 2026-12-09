# BALLDONTLIE ALL-ACCESS trial (data collection)

## What this is
- A 7-day ALL-ACCESS trial on the production key, started on 2026-12-08.
- The owner's dashboard shows the trial ending on **2026-12-15**. The exact time and timezone are not yet recorded.
- The collector's cutoff is **2026-12-14 12:00 UTC**. The trial began on 8 December during the European morning, so a 7-day trial ends around that time on 15 December, roughly a day after the cutoff. This is an inference until the exact time is recorded.
- If access ends earlier, the first 401 stops collection.
- The owner confirmed they would schedule "Cancel at trial end" in the dashboard. After the trial, subscriptions paused for it resume.
- Code: `lib/basketball/bdl-collect.mjs`. Runner: `scripts/azure/bdl-collect.mjs`.
  - It runs manually on `mnemba-import` and has no schedule.
  - Visitors and scheduled jobs never call it.
- **Terms (read 2026-12-08):**
  - Allowed: storage, commercial use, model training, and keeping the data after the subscription ends.
  - Not allowed: offering the data as a substitute API feed, or evading rate limits.

## Protecting production
- The account has one limit: **5 requests per minute during the trial, shared by every key**. Production's live scores and hourly sync use the same counter: `source_request_usage`, `balldontlie`, `m:<minute>`.
- The collector takes a slot only while fewer than 3 are used that minute, or fewer than 2 while an NBA game is live. Production therefore always keeps at least 2 slots a minute (3 during live games).
- The collector spaces its requests at least 20 s apart. On a 429 it waits at least 30 s, and it stops after 3 consecutive 429s.
- **Stop rules:**
  - **First 401: collection stops for good.** The provider uses 401 for "your tier does not have access", which is what the end of the trial looks like.
  - A stop for "access ended" cannot be resumed by the runner.
  - The cutoff is persistent and can only move earlier. It is currently **2026-12-14 12:00 UTC**, a day before the assumed expiry.
- Production's free endpoints (`/v1/teams`, `/v1/games`) use their own code path (`balldontlie.mjs`), so they keep working after the trial.

## Storage and accounting
| Table | Contents |
|---|---|
| `bdl_raw` | Every response body, gzip-compressed, with path, parameters, status and sha256. Missing values stay missing. |
| `bdl_requests` | One row per request: ordinal, path, parameters, status, duration. The key is never stored. |
| `bdl_queue` | A resumable, leased queue. Cursor pages are chained as new tasks, so an interrupted run resumes where it stopped. |
| `bdl_entities` | Matches and games seen in list responses, used to plan follow-up batches. |
| `bdl_planned` | Which follow-up request already covers each match or game, so nothing is requested twice. |
| `bdl_lanes` | Lane weights and how many tasks each lane has had (weighted rotation). |

## Catalogue (docs read 2026-12-08)
- **Football:** BALLDONTLIE documents 8 competitions, and all 8 are on the requested list: Premier League, LaLiga, Bundesliga, Serie A, Ligue 1, Champions League, MLS and FIFA World Cup (2018, 2022 and 2026 editions only).
- **Not documented, so not collected:** Europa League, Conference League and any African competition.
- **Basketball:** NBA plus 18 other leagues. Of those, WNBA, EuroLeague and NCAAB were read: each has games and GOAT-tier player statistics, but their fields differ from the NBA's. They get a one-page inventory only, and are kept separate from the NBA in identity, rules and evaluation.
- **Collection order** is by competition and season, never by team.

## Collection plan and request allocation
Football and basketball run in **separate lanes with a 55 : 45 weighted rotation**, so neither waits for the other. Within a lane, lower priority numbers go first.

| Pass | Lane | What | Estimated requests |
|---|---|---|---|
| Breadth | football | Match lists, 2 recent seasons × 8 competitions | ~80 |
| Breadth | football | Finished matches: team statistics (25 per request), events (6), lineups (2), player statistics (3) | ~4,900 |
| Breadth | basketball | NBA 2025-26 and 2026-27: games, box scores (`/v1/stats`), advanced full-game stats (`period=0`), odds (from 2025), lineups (from 2025-26) | ~1,700 |
| Breadth | basketball | Inventory: one page of WNBA, EuroLeague and NCAAB games | 3 |
| Depth | football | Older seasons (2023-24, 2024-25; MLS 2024; World Cup 2018): the same follow-ups | ~7,500 |
| Depth | basketball | NBA 2023-24 and 2024-25: games, box scores, advanced stats | ~900 |
| **Total** | | | **~15,000** |

- **Capacity.** About 3 requests a minute (2 while an NBA game is live) until the cutoff. That is roughly 24,000 requests if the collector runs every hour.
- **Adjustments.** The allocation is revised from measured throughput and completeness in the progress log. Depth is seeded only after breadth has shown what each competition actually returns.
- **Overlap with existing data.** TheStatsAPI already holds Premier League 2025-26 team statistics. BALLDONTLIE's statistics for that season (about 16 requests) are collected on purpose, as a cross-provider check of statistic and card definitions. They are not combined with TheStatsAPI's.

## Observed behaviour (probe, 2026-12-08: 15 requests, all HTTP 200)
- **Bundesliga ignores `seasons[]`.** It returns every match since 2010, newest first, and each row carries its own `season`.
  - The first season task to notice walks the full list once, which is about 50 requests. Every other season task for that path is skipped without a request.
  - Each match is indexed by its own season.
- **Match rows** carry:
  - `status_state: "final"`;
  - first- and second-half scores;
  - referee, formations and managers (null in some older rows);
  - attendance.
- **NBA games** filter by season correctly. They carry quarter and overtime scores and `status_state`.
- **Raw storage** compresses about 10:1 (1.2 MB of responses to 115 KB).

## Compute control
- Every collect run adds its wall time, plus 30 s of start-up, to `bdl_collect_state.compute_used_s`.
- Once the persistent cap of **150 hours** is reached, a run refuses to start. The last run is shortened to fit.
- At 0.25 vCPU / 0.5 GiB, Azure Container Apps consumption pricing gives about $0.027 an hour, so 150 hours is about $4. That is within the approved ~$5, before any free grant.
- A restart can never raise the cap.

## Competition status
The status is updated after each pass. "Partial" always says what is missing.

Measured 2026-12-08 at about 17:30 UTC, from `bdl-normalize-1` (validated records only).
- "Finals" counts matches with a verified final score.
- "Statistics" counts finished matches whose two team-statistics rows pass every check.
- Requests are successful responses to date.

| Competition | Status | Finals validated (seasons) | Statistics | Requests | Validated per request |
|---|---|---|---|---|---|
| Premier League | **collected** (2025-26 full; 2026-27 to date) | 520 (2025, 2026) | 520 of 520 | 132 | 11.8 |
| La Liga | **collected** (2025-26 full; 2026-27 to date) | 531 | 531 of 531 | 174 | 9.2 |
| Serie A | **partial**: results 2010–2026; statistics 2025 onward | 6,083 | 520 | 86 | 82.8 |
| Bundesliga | **partial**: results 2010–2026; statistics still being collected | 4,961 | 414 | 169 | 34.3 |
| Ligue 1 | **partial**: results 2010–2026; statistics still being collected | 5,871 (103 void) | 422 | 129 | 52.1 |
| Champions League | **partial**: results 2010–2026; statistics still being collected | 2,221 | 279 | 35 | 79.4 |
| MLS | **collected** (2025, 2026) | 1,077 | 1,076 (2 rows quarantined) | 56 | 57.7 |
| FIFA World Cup | **collected** (2022, 2026). The first run quarantined all 168 because of a normaliser defect, fixed in PR #126 | 168 | 168 | 67 | 7.5 |
| NBA | **collected** (2025-26 full; 2026-27 to date): games, box scores, advanced statistics | 1,662 | 1,662 (team box scores reconcile with final scores) | 695 | 7.2 |
| WNBA, EuroLeague, NCAAB | **inventory only** (one page each) | — | — | 3 | — |
| Other basketball leagues (CBA, EuroCup, BCL, ACB, BSL, GBL, LBA, BBL, LNB, ABA, LKL, VTB, BNXT, Israel) | **deferred**: no current product use | — | — | 0 | — |
| Europa League, Conference League, African competitions | **unavailable**: not offered by the provider | — | — | 0 | — |

How to read these figures:
- The per-request rate is high where one list response holds many finished matches (unfiltered league lists).
- It is lower where requests fetch statistics 25 matches at a time, plus events and lineups. Those carry the fields the models need: corners, cards, shots, xG and box scores.
- Downloaded data is not an accuracy improvement. Measured effects are in `docs/improvement-register.md`.

## Normalisation (`bdl-normalize-1`, PRs #124 and #126)
- **Source:** stored responses only; the normaliser makes no provider requests. It re-runs every 5 hours during collection.
- **Football regulation score:** taken from the two halves. Extra time is separate, and penalties are never counted as goals.
- **NBA regulation score:** Q1–Q4, with overtime counted separately. Quarters plus overtime must equal the final score.
- **Missing values:** stay null.
- **Inconsistent rows:** quarantined with a reason.
- **Provider half-score inconsistencies (resolved from raw evidence, `bdl-normalize-2`):** 18 finished matches had half scores that did not add up to the provider's own final. In every record the fields are interval scores (first half, second half), not cumulative ones. The provider's own goal events (`match_events`) were used as an independent check.
  - **How reliable the events are:** across 3,912 verified finals, events credit own goals to the benefiting team (306 of 306 decidable cases) and reproduce 95% of finals (3,714 of 3,912).
  - **13 FT matches:** the goal events reproduce the final.
    - In 11, the second-half field omits a stoppage-time goal (event minute 90); in 2 (Ligue 1), the second-half field is higher than the final.
    - The final stands. The second-half field is not used, and the half-time score is kept only where the events confirm it.
  - **2 Champions League AET matches:** the provider leaves the extra-time fields empty. Goal events in periods 3–4 give extra time of 0–2 and 2–0, and the halves give regulation 3–0, reconciling with the finals. The extra time is taken from the events.
  - **3 matches stay quarantined:**
    - Premier League 3818207: events agree with the halves (1–2), not the final (2–2).
    - MLS 246320: events and halves give 5–3, the final 4–3.
    - MLS 246260: only one goal event against a 1–2 final.
  - A quarantine is never cleared just to raise counts. A match whose events don't reproduce the final stays quarantined, with the reason recorded.
  - Two MLS statistics rows are quarantined for possession not summing to 100.

## Open questions
- **Card definitions.** The docs do not say how second yellows and red cards are encoded in match events or in team statistics. Until that is settled from the raw data, cards from this source are kept separate and are not combined with other providers.
- **Trial end.**
  - The owner's dashboard shows December 15. The exact time and timezone, and confirmation that cancellation at trial end is scheduled, are still pending from the owner.
  - Collection stops at the persisted cutoff, 2026-12-14 12:00 UTC (`bdl_collect_state.cutoff_at` 1797249600000). A restart can only move this earlier.
- **Post-trial.** Box scores, advanced statistics, team match statistics and events need trial-tier access.
  - After the trial, only what the existing plan serves can be used live.
  - `bball-drift-1` needs only final scores and is unaffected.

## Unattended operation (2026-12-09)

Collection and normalisation run from the existing `mnemba-import` job's own hourly schedule (`scripts/azure/bdl-scheduled.mjs`),
not from an operator's laptop. Each pass: collect (lease `bdl-collect`, persistent compute cap and cutoff, production keeps
its per-minute slots) until 14 minutes before the pass ends when normalisation is due, else for the whole pass; then, every
4 hours (and once after collection ends), normalise under lease `bdl-normalize`, unless the hourly forecasting run holds
its lock or the database is busy. A pass that hits its deadline is recorded as unfinished. Every pass is logged in
`bdl_ops_runs`; the daily report shows passes, last collection, last normalisation, queue age, skipped work and failures.

Account status (read-only `GET /account/v1/subscriptions`, 2026-12-09): ALL-ACCESS trial `trialing`, trial end
2026-12-15 06:16:32 UTC, `cancel_at_period_end` false. Every per-sport subscription (NBA included) is the free tier, so after
the trial production keeps only teams and games, which is all it uses. The collection cutoff (2026-12-14 12:00 UTC) is
before the trial end. Whether to cancel before conversion is the account owner's decision.
