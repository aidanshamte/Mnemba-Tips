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
- `update-0`: OpenAI (research + AI shadow, with the same budgets), email settings, BALLDONTLIE; heap 1024 MB.
- `update-1`: Gemini only (no OpenAI, no email, no BALLDONTLIE).
- `update-2`: neither.
- `import`: BALLDONTLIE collector only (with its cutoff and compute cap).
- No role receives `THESTATSAPI_API_KEY` (trial quota exhausted; kept in config for the record only).

### Config inventory (names only — never commit values)

Secrets (copied from Azure inside Azure, never displayed): `DATABASE_URL` (Heroku-managed), `MNEMBA_INTERNAL_TOKEN`,
`FIVE_DOLLAR_FOOTBALL_API_KEY`, `BALLDONTLIE_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `THESTATSAPI_API_KEY`.

Settings: `MNEMBA_DATABASE_SCHEMA=production_snapshot`, `MNEMBA_SCHEMA_MANAGED=1`, `MNEMBA_RUNTIME_MODE=azure`
(a mode name used by the internal POST routes), `MNEMBA_ENABLE_UPDATES` (0 = no writers/collection; 1 = production),
`MNEMBA_LIVESCORE_ENABLED`, `OPENAI_*`, `AI_SHADOW_*`, `GEMINI_*`, `MNEMBA_BDL_CUTOFF`, `MNEMBA_BDL_COMPUTE_HOURS`,
`MNEMBA_REPORT_RECIPIENTS`, `MNEMBA_EMAIL_SENDER`, `MNEMBA_EMAIL_CLIENT_ID`, `MNEMBA_PUBLIC_URL`,
`MNEMBA_PG_CA_FILE=/app/config/rds-global-bundle.pem`, `MNEMBA_PG_POOL_MAX=4`.

`MNEMBA_EMAIL_ENDPOINT` is intentionally **not set**: the Azure Communication Services sender authenticated with an
Azure managed identity, which Heroku does not have. Reports are still generated and stored every night; delivery is
recorded as `not-configured` (no attempts are used up) until a sender is chosen.

### Database TLS

Heroku Postgres runs on Amazon RDS. Its certificate chains to Amazon's public RDS CA, which Node does not trust by
default; `MNEMBA_PG_CA_FILE` points the pool at `config/rds-global-bundle.pem` (public certificates only, from
https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem). Verification stays on.

Connection budget: 20. Each process uses at most `MNEMBA_PG_POOL_MAX=4` (web server, live worker, one scheduled job,
the collector: at most 16).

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

| Item | Monthly |
|---|---|
| Web dyno, Basic | $7.00 |
| Heroku Postgres Essential-1 | $9.00 |
| Scheduler | free (one-off dyno time billed per second at the Basic rate) |
| Scheduled runs (≈ 4 min/h hourly job, short 3-hourly/daily runs, collector) | ≈ $1–3 |
| **Total** | **≈ $17–19** |

The GitHub Student credit covers **at most $13 per month** for 24 months (to 2028-11-30). Unused credit does not
roll over, and usage above $13 in a month is charged to the card (heroku.com/github-students,
help.heroku.com/Z3RHNRHD). At ≈ $17–19/month the out-of-pocket cost is ≈ $4–6/month; the fixed part alone (Basic
web $7 + Essential-1 $9 = $16) already exceeds $13.
Check usage with `heroku ps -a mnemba-tips` and the billing page.
