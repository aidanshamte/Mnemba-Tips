#!/bin/sh
# Heroku process roles (heroku.yml web + Heroku Scheduler one-off dynos).
#   sh scripts/azure/heroku-role.sh web|update-0|update-1|update-2|import
# Heroku config vars are app-wide; Azure gave each workload its own environment. Each role here keeps exactly the
# variables that workload had on Azure and removes the rest, so (for example) the web process never holds the
# OpenAI/Gemini keys or the email settings: visitors cannot trigger provider or AI calls.
# Scheduler offers hourly/daily slots only: update-1 ("20 */3 * * *") is scheduled hourly at :20 and exits unless
# the UTC hour is a multiple of 3; update-2 ("40 3 * * *") is scheduled daily. Every scheduled run still takes the
# advisory lock in job.mjs, so two runs never overlap.
set -eu
role="${1:?usage: heroku-role.sh web|update-0|update-1|update-2|import}"
drop() { for v in "$@"; do unset "$v" 2>/dev/null || true; done; }
AI="OPENAI_API_KEY OPENAI_ENABLED OPENAI_MODEL OPENAI_BUDGET_USD OPENAI_DAILY_BUDGET_USD OPENAI_BATCH_SIZE OPENAI_MAX_SEARCHES_PER_REQUEST OPENAI_MAX_REQUESTS_PER_RUN AI_SHADOW_OPENAI_MODEL AI_SHADOW_PER_RUN"
GEMINI="GEMINI_API_KEY GEMINI_ENABLED GEMINI_PAID_USAGE_ALLOWED GEMINI_DAILY_REQUEST_LIMIT GEMINI_MODEL"
MAIL="MNEMBA_REPORT_RECIPIENTS MNEMBA_COST_ALERT_RECIPIENT MNEMBA_BUDGET_CENTS MNEMBA_EMAIL_ENDPOINT MNEMBA_EMAIL_SENDER MNEMBA_EMAIL_SENDER_NAME MNEMBA_EMAIL_CLIENT_ID MNEMBA_PUBLIC_URL MNEMBA_EMAIL_PROVIDER RESEND_API_KEY"
BDL_JOB="MNEMBA_BDL_CUTOFF MNEMBA_BDL_COMPUTE_HOURS"
# Resend webhook signing secret: verifies delivery events in the web process only (it cannot send anything).
HOOK="RESEND_WEBHOOK_SECRET"
# TheStatsAPI: the trial quota is exhausted; the key is kept in config for the record only, never in a process.
unset NODE_OPTIONS MNEMBA_JOB_CRON THESTATSAPI_API_KEY 2>/dev/null || true
# Basic dynos have 512 MB. Fewer glibc malloc arenas keep native memory compact (measured with the hourly job).
export MALLOC_ARENA_MAX=2
case "$role" in
  web)
    drop $AI $GEMINI $MAIL $BDL_JOB
    # Measured 2026-12-12 on a Basic dyno (25 concurrent visitors, 30 live streams, 60 match pages, live worker
    # ticking, 10 min): uncapped the Next server grew to 330 MB (468 MB for the dyno); with a 200 MB heap and 8 MB
    # semi-spaces it peaked at 195 MB (338 MB for the dyno) with no errors. The live worker keeps its own 256 MB flag.
    export HOSTNAME=0.0.0.0 NODE_OPTIONS='--max-old-space-size=200 --max-semi-space-size=8'
    exec node scripts/azure/start.mjs ;;
  update-0)
    drop $GEMINI $BDL_JOB $HOOK
    # Measured 2026-12-12 on a Basic dyno, every stage due, production-sized data: peak RSS 337 MB, heap peak ~200 MB.
    # The 320 MB heap cap leaves GC headroom while keeping RSS well under the 512 MB quota; a smaller young generation
    # (8 MB semi-spaces) trims RSS without changing any computation.
    export MNEMBA_JOB_CRON='0 * * * *' NODE_OPTIONS='--max-old-space-size=320 --max-semi-space-size=8'
    exec node scripts/azure/job.mjs ;;
  update-1)
    h=$(date -u +%H); h=${h#0}
    if [ $((h % 3)) -ne 0 ]; then echo "mnemba_role {\"role\":\"update-1\",\"state\":\"not-due\",\"hourUtc\":$h}"; exit 0; fi
    drop $AI $MAIL $BDL_JOB $HOOK BALLDONTLIE_API_KEY
    export MNEMBA_JOB_CRON='20 */3 * * *' NODE_OPTIONS='--max-old-space-size=320 --max-semi-space-size=8'
    exec node scripts/azure/job.mjs ;;
  update-2)
    drop $AI $GEMINI $MAIL $BDL_JOB $HOOK BALLDONTLIE_API_KEY
    export MNEMBA_JOB_CRON='40 3 * * *' NODE_OPTIONS='--max-old-space-size=320 --max-semi-space-size=8'
    exec node scripts/azure/job.mjs ;;
  import)
    drop $AI $GEMINI $MAIL $HOOK MNEMBA_INTERNAL_TOKEN MNEMBA_LIVESCORE_ENABLED MNEMBA_ENABLE_UPDATES MNEMBA_SCHEMA_MANAGED MNEMBA_RUNTIME_MODE
    exec node scripts/azure/bdl-scheduled.mjs ;;
  *) echo "unknown role: $role" >&2; exit 2 ;;
esac
