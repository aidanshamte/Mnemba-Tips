# Mnemba rollback and recovery runbook (Heroku production)

This runbook contains no secrets. Credentials come from the Heroku and Azure CLIs and from the backup passphrase. The passphrase is kept outside this repository.

Production has run on Heroku app `mnemba-tips` since the cutover on 2026-12-12 at 23:13 UTC.
- Azure was frozen at 22:26 UTC. Its writers are disabled and its PostgreSQL server is stopped.
- Heroku holds every Azure record up to the freeze, plus everything written since.
- **Rule:** only one platform may write at any time. Never discard rows written after the switch.

## A. Rollback to Azure (only while the Azure subscription and resources still exist)

A DNS change alone is **not** a rollback: Azure's data is stale.

1. **Stop Heroku writers.**
   - `heroku config:set MNEMBA_ENABLE_UPDATES=0 -a mnemba-tips`. This stops the live worker in the web dyno.
   - Delete the Scheduler jobs.
   - Wait until `heroku ps` shows no run or scheduler dynos.
   - Record the time T.
2. **Keep every Azure writer disabled.**
   - The job crons stay at `0 0 31 2 *`.
   - All `mnemba-web` revisions stay inactive.
   - The `mnemba_app` role stays `default_transaction_read_only=on`.
3. **Start Azure PostgreSQL** with the writers still disabled:
   - Run `az postgres flexible-server start -g mnemba-azure -n mnemba-pg-b55deec1`.
   - Confirm the role is still read-only.
4. **Back up Heroku first.**
   - Run `heroku pg:backups:capture -a mnemba-tips`.
   - Also take an encrypted, restore-tested local copy.
5. **Copy Heroku's data to Azure** as the Azure admin role, never as `mnemba_app`:
   - Restore `production_snapshot` into a **new** schema.
   - Compare table and row counts, and index, constraint, trigger and sequence counts.
   - Swap schemas only when there are zero differences.
   - Keep the replaced schema (renamed) until the rollback is accepted.
6. **Validate the synchronisation:**
   - The newest forecasts, grades, live snapshots, `daily_reports` and `report_deliveries` match Heroku as of T.
   - Sequence values are at or above each table's maximum id.
7. **Only then enable Azure writers:**
   - Lift the read-only role setting.
   - Restore the original crons: update-0 `0 * * * *`, update-1 `20 */3 * * *`, update-2 `40 3 * * *`, import `5 * * * *`.
   - Activate the last production revision.
   - Check health.
8. **Point DNS back to Azure last:**
   - Set `@` A `20.237.176.68`.
   - Set `www` CNAME `mnemba-web.livelybush-738e4ce5.westus.azurecontainerapps.io.`
   - Remove the Heroku ALIAS and CNAME. The TTL is 300 s.
   - The Azure build sends reports through Azure Communication Services and has no `/api/email-events` route.

## B. Recovery when Azure no longer exists (after the subscription is cancelled)

Rollback to Azure is impossible. Recover onto Heroku, or onto a new PostgreSQL host, from backups:

1. **Heroku-managed backups:** run `heroku pg:backups -a mnemba-tips` and restore with `heroku pg:backups:restore`.
   - Restore into a **new** database or add-on, never over production.
2. **Encrypted local dumps** (`*.dump.gpg`, AES-256):
   - Decrypt with the backup passphrase.
   - Check the SHA-256 against the recorded value.
   - Restore with `pg_restore` into a scratch database and compare counts before any promotion.
3. Point `DATABASE_URL` and `MNEMBA_DATABASE_SCHEMA` at the validated copy.
   - Keep `MNEMBA_ENABLE_UPDATES=0` and keep the Scheduler jobs off until validation is complete.
