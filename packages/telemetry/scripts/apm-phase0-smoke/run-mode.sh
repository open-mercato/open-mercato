#!/bin/bash
# usage: run-mode.sh <mode: off|otel|apm|otel-apm> [outage]
set -u
MODE=$1; OUTAGE=${2:-}
W=${APM_SMOKE_REPO:-$(cd "$(dirname "$0")/../../../.." && pwd)}
S=${APM_SMOKE_DIR:-/tmp/apm-ed44-smoke}; B=${APM_SMOKE_PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}; R=${APM_SMOKE_PG_DIR:-/tmp/apm-ed44-pg}
source "${APM_SMOKE_ENV:-/tmp/apm-ed44-env.sh}"
unset TELEMETRY_BACKEND OM_APM_ENABLED OM_APM_DATABASE_URL
case $MODE in
  otel|otel-apm) export TELEMETRY_BACKEND=otlp OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4399 OTEL_METRIC_EXPORT_INTERVAL=10000 TELEMETRY_SAMPLING_RATIO=1;;
esac
case $MODE in
  apm|otel-apm) export OM_APM_ENABLED=true OM_APM_DATABASE_URL=postgres://postgres@127.0.0.1:55462/apm OM_APM_BUCKET_MS=10000 OM_APM_STATS_LOG_MS=10000 OM_APM_BREAKER_OPEN_MS=10000 OM_APM_BREAKER_MAX_OPEN_MS=40000 OM_APM_SLOW_REQUEST_MS=150 OM_APM_SLOW_QUERY_MS=50;;
esac
PW=$OM_INIT_SUPERADMIN_PASSWORD; EMAIL=$OM_INIT_SUPERADMIN_EMAIL
LOG=$S/$MODE${OUTAGE:+-$OUTAGE}.server.log
psql_apm() { $B/psql -h 127.0.0.1 -p 55462 -U postgres -d apm -Atc "$1" 2>&1; }
(cd $W/apps/mercato && exec yarn mercato server start > $LOG 2>&1) &
WRAP=$!
for i in $(seq 1 120); do curl -s -o /dev/null -m 2 http://127.0.0.1:3517/api/auth/feature-check && break; sleep 1; done
SRV=$(lsof -nP -iTCP:3517 -sTCP:LISTEN -t | head -1)
echo "mode=$MODE wrapper=$WRAP server=$SRV cwd=$(lsof -a -p $SRV -d cwd -Fn | tail -1)"
rss() { ps -o rss= -p $SRV | tr -d ' '; }
START_TS=$(date -u +%Y-%m-%dT%H:%M:%SZ)
node $S/load.mjs http://127.0.0.1:3517 "$EMAIL" "$PW" 45 8 $S/$MODE${OUTAGE:+-outage}.load1.json
echo "rss_kb_after_load1=$(rss)"
sleep 12
echo "apm_rows_1m=$(psql_apm "select count(*) from apm_buckets_1m where inserted_at >= '$START_TS'")"
echo "apm_samples=$(psql_apm "select count(*) from apm_slow_samples where inserted_at >= '$START_TS'")"
echo "apm_signals=$(psql_apm "select string_agg(signal_type||':'||c, ' ') from (select signal_type, count(*) c from apm_buckets_1m where inserted_at >= '$START_TS' group by signal_type) x" | tr '\n' ' ')"
if [ -n "$OUTAGE" ]; then
  if [ "$OUTAGE" = hang ]; then PGPIDS=$(pgrep -f "postgres -D $R/apm"; pgrep -P $(head -1 $R/apm/postmaster.pid)); kill -STOP $PGPIDS; echo "apm_db=SIGSTOP at $(date +%T)"; else $B/pg_ctl -D $R/apm -m fast stop >/dev/null; echo "apm_db=stopped at $(date +%T)"; fi
  ( for i in $(seq 1 20); do echo "rss_kb t=$((i*10))s $(rss)"; sleep 10; done ) > $S/$MODE.rss.txt &
  RSSP=$!
  node $S/load.mjs http://127.0.0.1:3517 "$EMAIL" "$PW" 200 8 $S/$MODE-outage.load2.json
  wait $RSSP; cat $S/$MODE.rss.txt | tr '\n' ' '; echo
  if [ "$OUTAGE" = hang ]; then kill -CONT $PGPIDS; echo "apm_db=SIGCONT at $(date +%T)"; else $B/pg_ctl -D $R/apm -o "-p 55462 -k $R" -l $R/apm.log start >/dev/null; echo "apm_db=started at $(date +%T)"; fi
  RESTART_TS=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  node $S/load.mjs http://127.0.0.1:3517 "$EMAIL" "$PW" 60 8 $S/$MODE-outage.load3.json
  sleep 12
  echo "apm_rows_after_restart=$(psql_apm "select count(*) from apm_buckets_1m where inserted_at >= '$RESTART_TS'")"
  echo "completeness_after_restart=$(psql_apm "select string_agg(metric_name||'='||m, ' ') from (select metric_name, max(sum) m from apm_buckets_1m where inserted_at >= '$RESTART_TS' and signal_type='apm' and instance_id like '%:web' and metric_name in ('apm_dropped_events','apm_flush_failures','apm_circuit_breaker_open_ms','apm_buffer_bytes') group by metric_name) x" | tr '\n' ' ')"
fi
echo "server_5xx_in_log=$(grep -c '\"status\":5\|status=5[0-9][0-9]' $LOG)"
grep -E "\[apm\]|apm-stub" $LOG | grep -E "enabled|breaker|stats" | sed -E 's/^.*(INFO|WARN|ERROR)/\1/' | awk 'NR<=3 || /breaker/' | cut -c1-400
kill $SRV $WRAP 2>/dev/null; sleep 3; kill -0 $SRV 2>/dev/null && kill -9 $SRV
echo done
