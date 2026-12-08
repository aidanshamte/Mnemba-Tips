# TheStatsAPI (trial data)

## What this is
- A **trial** with a quota of 500 requests in total. All 500 had been used by 2026-12-08, and collection is now `stopped`.
- Code: `lib/football/thestatsapi.mjs`. Runner: `scripts/azure/thestatsapi-collect.mjs`. Both run manually on `mnemba-import`; there is no schedule, and visitors never trigger them.
- Every request was reserved in `tsa_budget` before it was sent and logged in `tsa_requests`. Request 1 was made before the ledger existed and is counted through `MNEMBA_TSA_ALREADY_USED`.
- Every response body is kept as compressed raw evidence in `tsa_raw` (gzip, sha256), together with its path, parameters and status.
- **Retention:** the provider's written permission to keep this data after the trial has not yet been recorded here. Until its wording and scope are added to this page, treat the data as trial data.

## Datasets (all are historical; none were published before kickoff)
| Dataset | Selection | Matches with team statistics | Status |
|---|---|---|---|
| Premier League 25/26 (`comp_3039`/`sn_6125938`) | whole season | 380 | complete season |
| LaLiga 26/27 (`comp_8814`/`sn_8407970`) | matchdays 12–15, the most recent complete rounds on 2026-12-08 (2026-11-06 to 2026-12-07) | 40 | **partial**: 4 of 38 rounds |
| UEFA Champions League 26/27 (`comp_3498`/`sn_8406903`) | league-phase matchdays 3–5 (2026-10-20 to 2026-11-25) | 54 | **partial**: 3 of 8 league-phase rounds, no qualifiers or knockouts |
| Lineup sample | the two earliest kickoffs of LaLiga matchday 15 and of Champions League matchday 5 | 4 lineups | **sample only**; raw evidence, not normalised |

- **Selection rule.** Rounds were chosen by recency and completeness, fixed before any statistics were fetched: 10 finished matches per LaLiga round and 18 per Champions League league-phase round. Team names and results played no part.
- **Excluded.** Two LaLiga matchday-23 matches were played early and are outside the block.
- **Match lists.** Only the newest 100 finished matches per season were listed, and stored match lists are partial.

## Fields
Each statistics record holds, for the full match and for each half:
- corners, yellow cards, red cards;
- shots, shots on target, fouls;
- xG, possession, big chances, saves;
- free kicks, passes and tackles, plus shot breakdowns.

A field the provider did not supply is stored as missing, never as zero. In the final pass, every one of these fields was present for all 94 matches. Player statistics were not collected.

## Validation (2026-12-08)
- Every response was HTTP 200 and no retries were needed.
- **Range and consistency checks.** One record is quarantined: UCL Sporting v Manchester United. Its away yellow cards for the two halves do not add up to the full-match total.
- **Corners.** They agree with 5DollarFootballAPI for every match both providers cover: 36 LaLiga and 42 Champions League.
- **Cards** are kept separate and unresolved:
  - TheStatsAPI's `yellow_cards` counts a second yellow as both a yellow and a red.
  - 5DollarFootballAPI's definition is unknown.
  - TheStatsAPI counted more yellows in 9 of 36 LaLiga matches and 4 of 42 Champions League matches.
  - Cards are not used by any candidate model (see [count-candidates.md](../models/count-candidates.md)).
- **Youth fixtures.** Champions League matches used to be paired with UEFA Youth League fixtures of the same clubs on the same day. These false pairings quarantined 52 records. The team matcher now refuses to pair names that differ in a youth, reserve or women's marker, and re-validation recomputes those states.

## What this data does not show
Collecting data does not improve accuracy. Two short blocks of one LaLiga season and one Champions League season do not validate any model for those competitions.
