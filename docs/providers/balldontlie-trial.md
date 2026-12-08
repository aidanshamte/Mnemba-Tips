# BALLDONTLIE ALL-ACCESS trial (data collection)

## What this is
- A 7-day ALL-ACCESS trial on the production key, started on 2026-12-08. Expiry is taken as about 2026-12-15, pending the date on the dashboard.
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

## Collection order (fixed before collection)
1. LaLiga and Champions League match lists for 2026-27 and 2025-26. Then, for finished matches at least 6 hours old:
   - team match statistics, batched 25 matches per request;
   - match events, batched 6;
   - lineups, batched 2;
   - player match statistics, batched 2.
2. NBA:
   - game lists for 2026-27 and 2025-26;
   - player box scores (`/v1/stats`, whole seasons by cursor);
   - advanced stats (`/nba/v2/stats/advanced`, full game, `period=0`: pace, possessions, ratings);
   - odds for finished games (`/v2/odds`, from 2025);
   - lineups (from 2025-26).
3. Older blocks, if the trial allows: NBA 2024-25 and 2023-24; LaLiga and Champions League 2022-23 to 2024-25.

The order is by competition and season, never by team. Normalisation into model features happens afterwards from `bdl_raw`, at no request cost.

## Open questions
- **Card definitions.** The docs do not say how second yellows and red cards are encoded in match events or in team statistics. Until that is settled from the raw data, cards from this source are kept separate and are not combined with other providers.
- **Trial end.** The exact expiry and confirmation that cancellation is scheduled are pending from the owner.
