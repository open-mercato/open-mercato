#!/bin/bash
# P3-S11 per-user Outlook / Microsoft 365 channel poll during a Vault+fallback outage, against a local fake Microsoft (fake-ms.mjs)
# reached through a fetch preload (ms-preload.cjs) loaded via NODE_OPTIONS in the server AND every worker process (verified per pid
# below). Real OAuth connect (initiate -> callback with code + PKCE verifier from the state cookie), real scheduler + poll-tick + poll
# workers, no manual poll. Tokens issued by the fake are random and never printed.
Q=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa; R=$Q/refresh-send/scripts; r=$R/r.sh; source $Q/refresh-send/logs/ids.env
P=/Users/kris/.cezar/tmp/agent/2d91b27498c8d236/4be3b046-0971-4c8a-804c-720c6d113eaa/priv
E=$Q/refresh-send/logs/P3-S11-outlook-user-channel${RUN:+-$RUN}.txt; FM=58862; FMLOG=$Q/refresh-send/logs/fake-ms${RUN:+-$RUN}.log; S=$(date +%H%M%S)
export QA_FAKE_MS=http://127.0.0.1:$FM QA_EXTRA_NODE_OPTIONS="--require $R/ms-preload.cjs"
sq() { docker exec qa4be3-pg psql -U qa -d kms3d -Atc "$1"; }
stat() { echo "   [$(date -u +%T)] channel status=$(sq "select status||' last_error='||coalesce(last_error,'null')||' last_polled_at='||coalesce(to_char(last_polled_at at time zone 'UTC','HH24:MI:SS'),'null')||' deltaLink='||coalesce(regexp_replace(channel_state->>'deltaLink','^.*deltatoken=',''),'null')||' watermark='||coalesce(channel_state->>'receivedWatermark','null') from communication_channels where id='$CH'")  msgs=$(sq "select count(*) from external_messages where channel_id='$CH'")  dead_letters(B)=$(sq "select count(*) from channel_ingest_dead_letters where tenant_id='$TB'")  tick_last_run=$(sq "select coalesce(to_char(last_run_at at time zone 'UTC','HH24:MI:SS'),'null') from scheduled_jobs where tenant_id='$TB' and target_queue='communication-channels-poll-tick'")"; }
pstop() { kill -TERM -- -$(cat /tmp/qa4be3-$1.pid) 2>/dev/null && echo "$1 ($(cat /tmp/qa4be3-$1.pid)) stopped"; }
preloadcheck() { for n in "$@"; do pg=$(cat /tmp/qa4be3-$n.pid); for np in $(pgrep -g $pg node 2>/dev/null || ps -o pid=,pgid=,comm= -A | awk -v g=$pg '$2==g && $3 ~ /node/ {print $1}'); do echo "   $n group $pg node pid $np: NODE_OPTIONS has ms-preload=$(ps eww -o command= -p $np | grep -c 'ms-preload.cjs') QA_FAKE_MS=$(ps eww -o command= -p $np | grep -o 'QA_FAKE_MS=[^ ]*' | head -1)"; done; done; }
fmcount() { awk -v t="$1" -v u="${2:-9999}" '$1>=t && $1<u' $FMLOG | grep -cE '^[^ ]+ [A-Z]+ (graph\.microsoft\.com|login\.microsoftonline\.com)'; }
ctl() { curl -s -X POST $QA_FAKE_MS/__ctl/add -H 'content-type: application/json' --data "{\"subject\":\"$1\",\"from\":\"Alice Sender <alice.sender@qa.local>\"}"; echo; }
docker unpause qa4be3-vault >/dev/null 2>&1
{ echo "# P3-S11 per-user Outlook/MS365 channel (fake Microsoft), head $(git -C /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/4be3b046-0971-4c8a-804c-720c6d113eaa rev-parse --short=10 HEAD)"
: > $FMLOG; nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' node $R/fake-ms.mjs $FM $FMLOG > /dev/null 2>&1 < /dev/null & echo $! > /tmp/qa4be3-fakems.pid; sleep 1; echo "fake microsoft pid $(cat /tmp/qa4be3-fakems.pid) on :$FM"
$R/stop.sh >/dev/null; $R/start.sh vault-fallback reject server-S11-outlook${RUN:+-$RUN}.log
rm -f $P/cj-b.txt; $R/api.sh login b
echo "## server preload check"; echo "   server group $(cat /tmp/qa4be3-server.pid): node pids with ms-preload: $(for np in $(ps -o pid=,pgid= -A | awk -v g=$(cat /tmp/qa4be3-server.pid) '$2==g{print $1}'); do ps eww -o command= -p $np | grep -q ms-preload.cjs && echo -n "$np "; done)"
echo "## CRM person for the sender (inbound email admission needs a known contact)"
[ "$(sq "select count(*) from customer_entities where tenant_id='$TB' and kind='person' and deleted_at is null")" -ge 1 ] && echo '   already exists (earlier aborted attempt)' || $r b POST /api/customers/people '{"firstName":"Alice","lastName":"Sender","primaryEmail":"alice.sender@qa.local"}' | head -2
echo "## poll-tick schedule row for tenant B (copy of tenant A's module row, 10s)"
[ "$(sq "select count(*) from scheduled_jobs where tenant_id='$TB' and target_queue='communication-channels-poll-tick'")" -ge 1 ] && echo "   already exists: $(sq "select id||'|'||schedule_value from scheduled_jobs where tenant_id='$TB' and target_queue='communication-channels-poll-tick'")" || sq "insert into scheduled_jobs (id, organization_id, tenant_id, scope_type, name, description, schedule_type, schedule_value, timezone, target_type, target_queue, target_payload, is_enabled, next_run_at, source_type, source_module, created_at, updated_at) select gen_random_uuid(), '$OB', '$TB', scope_type, name, description, schedule_type, '10s', timezone, target_type, target_queue, jsonb_build_object('scope', jsonb_build_object('tenantId','$TB','organizationId','$OB')), true, now(), source_type, source_module, now(), now() from scheduled_jobs where tenant_id='$TA' and target_queue='communication-channels-poll-tick' limit 1 returning id, schedule_value, target_queue"
echo "## tenant-level Microsoft 365 OAuth client for B (fake client id/secret, tenant 'organizations')"
$r b PUT /api/integrations/channel_ms365/credentials '{"credentials":{"clientId":"qa-fake-ms-client-id","clientSecret":"qa-fake-ms-client-secret","tenantId":"organizations"}}' | head -2
echo "## OAuth connect as adminb: initiate -> (fake consent) -> callback with code"
cp $P/cj-b.txt $P/cj-b-oauth.txt
INIT=$(curl -s -b $P/cj-b-oauth.txt -c $P/cj-b-oauth.txt -X POST http://localhost:5095/api/communication_channels/oauth/ms365/initiate -H 'content-type: application/json' --data '{"returnUrl":"/backend/profile"}')
AU=$(echo "$INIT" | jq -r .authorizeUrl); echo "   initiate -> authorizeUrl host+path: $(echo "$AU" | sed -E 's#https?://([^/?]+)([^?]*).*#\1\2#'), has state: $(echo "$AU" | grep -c 'state='), PKCE S256: $(echo "$AU" | grep -c 'code_challenge_method=S256')"
[ "$AU" = null ] && echo "   initiate body: $(echo "$INIT" | cut -c1-300)"
ST=$(python3 -c "import sys,urllib.parse as u;print(u.parse_qs(u.urlparse(sys.argv[1]).query)['state'][0])" "$AU")
echo "   fake consent page answer: $(curl -s -o /dev/null -w '%{http_code}' "$QA_FAKE_MS/login.microsoftonline.com/organizations/oauth2/v2.0/authorize")"
CB=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -b $P/cj-b-oauth.txt -c $P/cj-b-oauth.txt "http://localhost:5095/api/communication_channels/oauth/ms365/callback?code=qa-fake-code&state=$(python3 -c 'import sys,urllib.parse as u;print(u.quote(sys.argv[1],safe=""))' "$ST")")
echo "   callback -> HTTP ${CB% *} redirect=$(echo "${CB#* }" | sed -E 's/(state|code)=[^&]*/\1=<x>/g')"
rm -f $P/cj-b-oauth.txt
CH=$(sq "select id from communication_channels where tenant_id='$TB' and provider_key='ms365' and deleted_at is null order by created_at desc limit 1"); echo "channel $CH (user_id set: $(sq "select user_id is not null from communication_channels where id='$CH'"), credentials_ref set: $(sq "select credentials_ref is not null from communication_channels where id='$CH'"), external_identifier=$(sq "select external_identifier from communication_channels where id='$CH'"))"
[ -z "$CH" ] && { echo "connect failed, abort"; $R/stop.sh; kill $(cat /tmp/qa4be3-fakems.pid); exit 1; }
echo "CH_MS365=$CH" >> $Q/refresh-send/logs/ids.env
sq "update communication_channels set poll_interval_seconds=10 where id='$CH'" >/dev/null 2>&1 && echo "   poll interval set to 10s (DB)"
echo "   per-user credentials row: $(sq "select integration_id||' user_scoped='||(user_id is not null)||' len='||length(credentials::text) from integration_credentials where id=(select credentials_ref from communication_channels where id='$CH')::uuid")"
$R/dec.sh "select tenant_id, credentials from integration_credentials where id=(select credentials_ref from communication_channels where id='$CH')::uuid" | jq -c 'del(.credentials.value)' | cut -c1-400
echo "## scheduler + workers (separate processes, preload in each)"
$R/proc.sh sched vault-fallback worker-S11o-sched${RUN:+-$RUN}.log scheduler start; $R/proc.sh tick vault-fallback worker-S11o-poll-tick${RUN:+-$RUN}.log queue worker communication-channels-poll-tick; $R/proc.sh poll vault-fallback worker-S11o-poll${RUN:+-$RUN}.log queue worker communication-channels-poll
sleep 6; preloadcheck sched tick poll
echo "## baseline (Vault up): fake mail outlook-base, no manual poll"; ctl outlook-base-$S; stat
for i in $(seq 1 24); do [ "$(sq "select count(*) from external_messages where channel_id='$CH'")" -ge 1 ] && break; sleep 5; done; stat
echo; echo "## OUTAGE: restart tick+poll workers (tenant B cold in them), add outlook-outage mail, pause Vault; no manual poll"
pstop tick; pstop poll; sleep 2; $R/proc.sh tick vault-fallback worker-S11o-poll-tick${RUN:+-$RUN}.log queue worker communication-channels-poll-tick; $R/proc.sh poll vault-fallback worker-S11o-poll${RUN:+-$RUN}.log queue worker communication-channels-poll; sleep 8
preloadcheck tick poll
LS=$(wc -l < $Q/refresh-send/logs/worker-S11o-sched${RUN:+-$RUN}.log); LT=$(wc -l < $Q/refresh-send/logs/worker-S11o-poll-tick${RUN:+-$RUN}.log); LP=$(wc -l < $Q/refresh-send/logs/worker-S11o-poll${RUN:+-$RUN}.log)
ctl outlook-outage-$S; T0=$(date -u +%FT%T); docker pause qa4be3-vault >/dev/null; echo "## Vault paused at $(date -u +%T) ($(docker inspect -f '{{.State.Status}}' qa4be3-vault))"
for i in $(seq 1 ${OUTAGE_LOOPS:-10}); do stat; sleep 15; done
T1=$(date -u +%FT%T)
echo "## fake Microsoft API calls (Graph + Entra login) during the outage window $T0..$T1: $(fmcount $T0 $T1)"
echo "## tick/poll/scheduler log lines written during the outage window (first 25 each, cut):"; for x in "worker-S11o-sched${RUN:+-$RUN}.log $LS" "worker-S11o-poll-tick${RUN:+-$RUN}.log $LT" "worker-S11o-poll${RUN:+-$RUN}.log $LP"; do set -- $x; echo "  $1: $(( $(wc -l < $Q/refresh-send/logs/$1) - $2 )) new lines"; tail -n +$(( $2 + 1 )) $Q/refresh-send/logs/$1 | head -25 | cut -c1-220 | sed "s/^/      /"; done
echo "## worker log lines during the outage (warn/error, distinct msg+reason)"; for f in worker-S11o-poll${RUN:+-$RUN}.log worker-S11o-poll-tick${RUN:+-$RUN}.log worker-S11o-sched${RUN:+-$RUN}.log; do echo "  $f:"; grep -E '"level":(40|50)' $Q/refresh-send/logs/$f | grep -v "Override did not" | jq -rc '"    \(.msg) | reason=\(.reason // .err.type // "") | \(.channelId // "")"' 2>/dev/null | sort | uniq -c; done
echo; docker unpause qa4be3-vault >/dev/null; echo "## RECOVERY: Vault unpaused at $(date -u +%T); same scheduler/tick/poll pids $(cat /tmp/qa4be3-sched.pid) $(cat /tmp/qa4be3-tick.pid) $(cat /tmp/qa4be3-poll.pid); no manual poll"
for i in $(seq 1 36); do [ "$(sq "select count(*) from external_messages where channel_id='$CH'")" -ge 2 ] && break; sleep 5; done; stat; sleep 12; stat
echo "## ingested messages:"; sq "select external_message_id||'|'||to_char(created_at at time zone 'UTC','HH24:MI:SS') from external_messages where channel_id='$CH' order by created_at"
echo "## fake Microsoft calls after unpause: $(fmcount $T1)"
echo "## processes alive: $(for n in sched tick poll; do ps -p $(cat /tmp/qa4be3-$n.pid) -o pid= ; done | tr -d ' ' | tr '\n' ' ')"
pstop sched; pstop tick; pstop poll; kill $(cat /tmp/qa4be3-fakems.pid) && echo "fake microsoft stopped"
} > $E 2>&1; $R/redact.sh $E $FMLOG; cut -c1-400 $E
