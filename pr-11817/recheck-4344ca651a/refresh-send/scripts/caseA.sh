#!/bin/bash
# Usage: caseA.sh <cold|warm|a2> — MS365 per-user channel token refresh around a Vault+fallback (reject) outage.
#  cold: token lifetime 90s, poll+tick workers restarted while Vault is paused (tenant key not cached), outage ~3.5 min so the token expires inside it.
#  warm: token lifetime 90s, workers keep the tenant key cached (no restart), outage ~2.5 min.
#  a2:   token lifetime 150s, reconnect, Vault paused + workers restarted cold, outage ~65s so the token is still valid at unpause and expires shortly after.
source /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa/refresh-send/scripts/lib.sh
MODE=$1; E=$D/logs/caseA-$MODE.txt; S=$(date +%H%M%S)
case $MODE in cold) LIFE=90; LOOPS=14;; warm) LIFE=90; LOOPS=10;; a2) LIFE=150; LOOPS=4;; esac
docker unpause qa4be3-vault >/dev/null 2>&1
{ echo "# case A ($MODE): MS365 per-user channel $CHM, token lifetime ${LIFE}s, $(date -u +%FT%TZ)"
ctl expires "{\"seconds\":$LIFE}"
echo "## reconnect through the real OAuth flow so the stored access token is short-lived (Vault up)"; $R/api.sh login b >/dev/null; oauthconnect
CHM2=$(sq "select id from communication_channels where tenant_id='$TB' and provider_key='ms365' and deleted_at is null order by created_at desc limit 1"); echo "   channel after reconnect: $CHM2 (same as before: $([ "$CHM2" = "$CHM" ] && echo yes || echo NO))"; CHM=$CHM2
sq "update communication_channels set poll_interval_seconds=10 where id='$CHM'" >/dev/null; echo "   poll interval reset to 10s (the reconnect sets it back to the 300s default)"
chstat $CHM; cred $CHM dec
if [ $MODE != a2 ]; then
  echo "## wait for a scheduled poll to refresh the token while Vault is up"; U0=$(credrow $CHM); TW=$(now)
  for i in $(seq 1 36); do [ "$(credrow $CHM)" != "$U0" ] && break; sleep 5; done
  cred $CHM dec; echo "   fake MS since $TW:"; fmsince $TW | grep -E 'token|delta|\$value' | sed 's/^/     /'
  [ $MODE = warm ] && { echo "## wait for the next completed poll (worker holds the cached tenant key)"; L0=$(sq "select last_polled_at from communication_channels where id='$CHM'"); for i in $(seq 1 24); do [ "$(sq "select last_polled_at from communication_channels where id='$CHM'")" != "$L0" ] && break; sleep 5; done; chstat $CHM; cred $CHM; }
fi
addmail ms-outage-$MODE-$S
M0=$(sq "select count(*) from external_messages where channel_id='$CHM'")
MARK=$(logmark worker-poll.log worker-poll-tick.log worker-sched.log); T0=$(now)
echo; echo "## OUTAGE"; vpause
if [ $MODE != warm ]; then echo "## restart tick+poll workers while Vault is paused (tenant B key not cached in them)"; pstop tick poll; startworkers tick poll; sleep 8; preloadcheck tick poll; fi
CR0=$(credrow $CHM); echo "   credentials row at outage start: $CR0"
for i in $(seq 1 $LOOPS); do chstat $CHM; echo "   [$(date -u +%T)] $(credrow $CHM)"; sleep 15; done
T1=$(now); CR1=$(credrow $CHM)
echo "## credentials row unchanged during outage: $([ "$CR0" = "$CR1" ] && echo YES || echo "NO -> $CR1")"
echo "## fake Microsoft API calls during the outage ($T0..$T1): $(fmcount $T0 $T1)"; fmsince $T0 $T1 | grep -v __ctl | sed 's/^/     /'
echo "## worker logs during the outage"; logsince "$MARK"
echo "## dead letters B: $(sq "select count(*) from channel_ingest_dead_letters where tenant_id='$TB'")  requires_reauth events/notifications: $(sq "select count(*) from notifications where tenant_id='$TB' and type like '%requires_reauth%'" 2>/dev/null)"
echo; vunpause; MARK2=$(logmark worker-poll.log worker-poll-tick.log)
for i in $(seq 1 48); do [ "$(sq "select count(*) from external_messages where channel_id='$CHM'")" -gt "$M0" ] && break; sleep 5; done
chstat $CHM; cred $CHM dec
[ $MODE = a2 ] && { echo "## a2: keep watching until the token is refreshed after unpause"; for i in $(seq 1 30); do fmsince $T1 | grep -q 'grant_type=refresh_token' && break; sleep 5; done; sleep 8; chstat $CHM; cred $CHM dec; }
echo "## fake MS after unpause (since $T1):"; fmsince $T1 | grep -v __ctl | sed 's/^/     /'
echo "## worker logs after unpause"; logsince "$MARK2"
echo "## ingested messages:"; sq "select external_message_id||' | '||to_char(created_at at time zone 'UTC','HH24:MI:SS') from external_messages where channel_id='$CHM' order by created_at" | sed 's/^/   /'
} > $E 2>&1; $R/redact.sh $E $FMLOG; cat $E
