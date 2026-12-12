# Mnemba Tips on Heroku — operations and recovery

Production moved from Azure Container Apps to Heroku in December 2026. The application, image and data model are
unchanged: Heroku builds the same `Dockerfile.azure` image (`heroku.yml`) and runs the same entry points.

## Layout

| Azure (before) | Heroku (now) |
|---|---|
| `mnemba-web` container (web + live worker, `scripts/azure/start.mjs`) | `web` dyno, Basic (512 MB), `sh scripts/azure/heroku-role.sh web` |
| `mnemba-update-0` job, `0 * * * *` | Scheduler, every hour at :00 → `sh scripts/azure/heroku-role.sh update-0` |
| `mnemba-update-1` job, `20 */3 * * *` | Scheduler, every hour at :20 → `sh scripts/azure/heroku-role.sh update-1` (runs only when the UTC hour is divisible by 3) |
| `mnemba-update-2` job, `40 3 * * *` | Scheduler, daily at 04:30 UTC → `sh scripts/azure/heroku-role.sh update-2` |
| `mnemba-import` job, `5 * * * *` (BALLDONTLIE collector) | Scheduler, every hour at :10 → `sh scripts/azure/heroku-role.sh import` |
| Azure PostgreSQL 17 (`production_snapshot` schema) | Heroku Postgres Essential-1 (PostgreSQL 17, 10 GB, 20 connections), same schema |

Scheduler one-off dynos use the app's dyno type (Basic). Every scheduled run still takes the advisory lock in
`scripts/azure/job.mjs`, so overlapping runs skip instead of running twice. The daily report is the first stage of the
hourly run and is due from 00:00 America/New_York (DST handled in code); later runs are a cheap catch-up.

### Per-role environment

Heroku config vars are app-wide; Azure gave each workload its own set. `scripts/azure/heroku-role.sh` keeps exactly
each workload's former variables and removes the rest (tested in `tests/system/heroku-role.test.mjs`):

- `web`: no OpenAI/Gemini keys or settings, no email settings, no job schedule. Visitors cannot cause AI or provider
  calls beyond what the Azure web process could.
- `update-0`: OpenAI (research + AI shadow, with the same budgets), email settings, BALLDONTLIE; heap 320 MB with
  8 MB semi-spaces (see Memory).
- `update-1`: Gemini only (no OpenAI, no email, no BALLDONTLIE); heap 320 MB, 8 MB semi-spaces.
- `update-2`: neither; heap 320 MB, 8 MB semi-spaces.
- `import`: BALLDONTLIE collector only (with its cutoff and compute cap).
- Every role: `MALLOC_ARENA_MAX=2`.
- No role receives `THESTATSAPI_API_KEY` (trial quota exhausted; kept in config for the record only).

### Config inventory (names only — never commit values)

Secrets (copied from Azure inside Azure, never displayed): `DATABASE_URL` (Heroku-managed), `MNEMBA_INTERNAL_TOKEN`,
`FIVE_DOLLAR_FOOTBALL_API_KEY`, `BALLDONTLIE_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `THESTATSAPI_API_KEY`.

Settings: `MNEMBA_DATABASE_SCHEMA=production_snapshot`, `MNEMBA_SCHEMA_MANAGED=1`, `MNEMBA_RUNTIME_MODE=azure`
(a mode name used by the internal POST routes), `MNEMBA_ENABLE_UPDATES` (0 = no writers/collection; 1 = production),
`MNEMBA_LIVESCORE_ENABLED`, `OPENAI_*`, `AI_SHADOW_*`, `GEMINI_*`, `MNEMBA_BDL_CUTOFF`, `MNEMBA_BDL_COMPUTE_HOURS`,
`MNEMBA_REPORT_RECIPIENTS`, `MNEMBA_EMAIL_SENDER`, `MNEMBA_EMAIL_CLIENT_ID`, `MNEMBA_PUBLIC_URL`,
`MNEMBA_PG_CA_FILE=/app/config/rds-global-bundle.pem`, `MNEMBA_PG_POOL_MAX=4`.

### Email (Resend free plan)

Azure Communication Services authenticated with an Azure managed identity, which Heroku does not have. On Heroku the
report and alerts use Resend's HTTP API (`MNEMBA_EMAIL_PROVIDER=resend`, key in `RESEND_API_KEY`, hourly role only).
Free plan: 100 emails/day and 3,000/month, no overage billing (sends pause at the limit). Our volume is two recipients:
one report per day plus rare alerts.

Guarantees are unchanged: one delivery row per report and recipient; a deterministic `Idempotency-Key` per message
(Resend returns the original response for a repeat within 24 h instead of sending again); accepted messages are never
resubmitted; bounces, complaints and suppressions are recorded and not retried; one-click `List-Unsubscribe` headers and
a visible stop link; opted-out addresses are skipped.

Least privilege: the hourly job holds a **Sending access** key, which can only send, so it never reads status back.
Final status arrives by **webhook** at `POST /api/email-events`: Resend signs each event (Svix scheme, HMAC-SHA256 over
`id.timestamp.raw-body`), and the web process verifies it with `RESEND_WEBHOOK_SECRET` (it can verify events, nothing
else) before reading or writing anything; events older than 5 minutes are rejected. Each message carries its delivery
row id as the tag `mnemba_delivery`; events are de-duplicated by `svix-id`; a later or out-of-order event never
downgrades a final state (delivered < failed < suppressed). Permanent bounces, complaints and suppressions add the
recipient to the suppression list; temporary bounces are recorded as failed and not resent. Only event types and
bounce classes are stored, never addresses or content. Without a final event within 24 h a delivery becomes
`unconfirmed` (never resent).

Owner setup (no payment):
1. Create a free Resend account and add the domain `notify.aidanshamte.me` (the existing sender domain).
2. At Namecheap (Advanced DNS for aidanshamte.me), add exactly the records Resend shows: a DKIM `TXT` record at
   `resend._domainkey.notify`, and for the return path an `MX` and a `TXT` (SPF) record at `send.notify`. These are new
   host names, so the existing Azure records on `notify` and the apex `MX` (Namecheap email forwarding) stay as they are.
3. When Resend shows the domain as verified, create an API key with "Sending access" only, restricted to that domain.
4. In Resend → Webhooks, add the endpoint `https://aidanshamte.me/api/email-events` with the events `email.sent`,
   `email.delivered`, `email.delivery_delayed`, `email.bounced`, `email.complained`, `email.failed`, `email.suppressed`,
   and copy its signing secret (`whsec_…`).
5. Set both yourself (never paste them anywhere else):
   `heroku config:set RESEND_API_KEY=… RESEND_WEBHOOK_SECRET=… MNEMBA_EMAIL_PROVIDER=resend -a mnemba-tips`
6. `MNEMBA_EMAIL_SENDER` stays `reports@notify.aidanshamte.me`; `MNEMBA_REPORT_RECIPIENTS` keeps the approved
   recipients; `MNEMBA_COST_ALERT_RECIPIENT` is the owner's address for cost alerts only.

Without a key, reports are still generated and stored every night and delivery is recorded as `not-configured`.

### Database TLS

Heroku Postgres runs on Amazon RDS. Its certificate chains to Amazon's public RDS CA, which Node does not trust by
default; `MNEMBA_PG_CA_FILE` points the pool at `config/rds-global-bundle.pem` (public certificates only, from
https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem). Verification stays on.

Connection budget: 20. Each process uses at most `MNEMBA_PG_POOL_MAX=4` (web server, live worker, one scheduled job,
the collector: at most 16).

## Memory (Basic dynos, 512 MB)

Measured on 2026-12-12 on a Basic one-off dyno against a full production copy, with every stage due and outbound
requests blocked. Each run logs one `mnemba_stage_mem` line per stage (RSS, heap, external, sampled peak, retained
heap, database statements, rows and time) and a `mnemba_run_mem` summary.

| Run | Before | After |
|---|---|---|
| Hourly (`update-0`) | killed at 1,041 MB (R15) in `models` | peak 337 MB |

Causes and fixes (results verified identical on the full copy):
- `captureMemo` read all 383,939 fixture claims (621 MB of JSON) in one result. The same query now streams through a
  read-only server-side cursor (`Store.iterate`). Its row order is part of the result (deduplication keeps the first of
  equally ranked records), so never add an `ORDER BY` there.
- `grade()` loaded every forecast with its payload and fixture payload at once. It now works in chunks of 500 in the
  same priority order.
- `coverageMatrix` parsed all 89,550 fixture payloads. It now streams them and keeps only the match groups it reports.

The web dyno (Next server + live worker, worker heap 256 MB) used 325 MB median and 405 MB maximum on Azure over
2026-12-09..12 (one replica, 5-minute samples).
On a Basic dyno under 25 concurrent visitors, 30 live streams, 60 match pages and the live worker ticking for 10
minutes (2026-12-12), the uncapped Next server grew to 330 MB (468 MB for the dyno). The web role therefore caps it at
a 200 MB heap with 8 MB semi-spaces: peak 195 MB for the server, 338 MB for the dyno, all 11,908 requests 200, p95 72 ms.

## Deploying

Changes still go through a pull request with CI. After merging to `main`, deploy with:

    git push heroku main

(`heroku git:remote -a mnemba-tips` once per clone). Heroku builds `Dockerfile.azure` and restarts the web dyno with
a 30 s graceful shutdown (`start.mjs` forwards SIGTERM). Roll back a bad release with `heroku releases` and
`heroku rollback vNN`.

## Backups and restore

1. **Heroku Continuous Protection** (included in Essential): point-in-time durability managed by Heroku.
2. **Daily logical backup**: `heroku pg:backups:schedule DATABASE_URL --at '06:00 UTC' -a mnemba-tips`.
   Capture on demand: `heroku pg:backups:capture -a mnemba-tips`; download: `heroku pg:backups:download -a mnemba-tips`.
3. **Independent copy outside any cloud**: download the latest backup to `C:\Users\kaida\MnembaBackups`, then
   encrypt it with `gpg --symmetric --cipher-algo AES256` using the passphrase stored in your password manager. Keep
   the passphrase file somewhere other than the backup folder.

Restore test (never over production): create a temporary database, restore into it, compare row counts, delete it:

    pg_restore --no-owner --no-privileges -d "$TEST_DATABASE_URL" latest.dump

The December 2026 migration archive (NDJSON, every table, verified row counts) restores with
`scripts/azure/restore-backup.mjs` into SQLite and then `scripts/azure/migrate.mjs` into PostgreSQL.

## Costs (December 2026 prices)

Approved by the owner on 2026-12-12: at most **$19.35/month** in total. No Standard dynos, no other paid services.

| Item | Monthly |
|---|---|
| Web dyno, Basic | $7.00 |
| Heroku Postgres Essential-1 | $9.00 |
| Scheduler | free (one-off dyno time billed per second at the Basic rate, $7/720 h) |
| Scheduled jobs (hourly ≈ 3–4 min, 3-hourly, daily; measured) | ≈ $0.55 |
| BALLDONTLIE historical collector (≈ 24 min/h until the trial cutoff, 2026-12-14) | ≈ $2.80 while it runs |
| **Total** | **≈ $19.35 with the collector; ≈ $16.55 after it stops** |

The GitHub Student credit covers **at most $13 per month** for 24 months (to 2028-11-30). Unused credit does not
roll over, and usage above $13 in a month is charged to the card (heroku.com/github-students,
help.heroku.com/Z3RHNRHD). Out of pocket: ≈ $6.35/month with the collector, ≈ $3.55/month after it stops. The fixed
part alone (Basic web $7 + Essential-1 $9 = $16) exceeds $13.

**Cost watch** (`lib/football/cost-watch.mjs`, stage `cost-watch` in the hourly job, once a day): projects the month
from the fixed plans plus one-off dyno time measured from `cron_runs` and `bdl_ops_runs` (plus a boot allowance per
scheduler start), and emails `MNEMBA_COST_ALERT_RECIPIENT` once per month when the projection reaches 95% of
`MNEMBA_BUDGET_CENTS` (default 1935) and again if it exceeds it. It changes nothing else. Its latest result is in the
`cost-watch:status` cache row. Heroku's invoice remains authoritative.

**Collector end:** the collector stops collecting at its stored cutoff (2026-12-14 12:00 UTC); the next run normalises
what is left (`bdl_ops_runs`). After that run, delete the `import` Scheduler entry. Every collected record stays.
Check usage with `heroku ps -a mnemba-tips` and the billing page.
