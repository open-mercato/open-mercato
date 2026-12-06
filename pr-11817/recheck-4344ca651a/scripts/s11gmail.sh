#!/bin/bash
# P3-S11 per-user Gmail channel poll during a Vault+fallback outage, against a local fake Google (fake-google.mjs) reached through a
# fetch preload (google-preload.cjs) in the server and in every worker. Real OAuth connect (initiate -> callback with code), real
# scheduler + poll-tick + poll workers. Tokens issued by the fake are random and never printed.
Q=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa; R=$Q/recheck/scripts; r=$R/r.sh; source $Q/recheck/logs/ids.env
P=/Users/kris/.cezar/tmp/agent/2d91b27498c8d236/ed98f40f-8704-40cf-8f13-9704459a824f/priv
E=$Q/recheck/logs/P3-S11-gmail-user-channel.txt; FG=58842; FGLOG=$Q/recheck/logs/fake-google.log; S=$(date +%H%M%S)
export QA_FAKE_GOOGLE=http://127.0.0.1:$FG QA_EXTRA_NODE_OPTIONS="--require $R/google-preload.cjs"
sq() { docker exec qaed98-pg psql -U qa -d kms3d -Atc "$1"; }
stat() { echo "   [$(date -u +%T)] channel status=$(sq "select status||' last_error='||coalesce(last_error,'null')||' last_polled_at='||coalesce(to_char(last_polled_at at time zone 'UTC','HH24:MI:SS'),'null')||' cursor='||coalesce(channel_state->>'historyId','null') from communication_channels where id='$CH'")  gmail msgs=$(sq "select count(*) from external_messages where channel_id='$CH'")"; }
pstop() { kill -TERM -- -$(cat /tmp/qaed98-$1.pid) 2>/dev/null && echo "$1 ($(cat /tmp/qaed98-$1.pid)) stopped"; }
ctl() { curl -s -X POST $QA_FAKE_GOOGLE/__ctl/add -H 'content-type: application/json' --data "{\"subject\":\"$1\",\"from\":\"Alice Sender <alice.sender@qa.local>\"}"; echo; }
docker unpause qaed98-vault >/dev/null 2>&1
{ echo "# P3-S11 per-user Gmail channel (fake Google), head $(git -C /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/ed98f40f-8704-40cf-8f13-9704459a824f rev-parse --short=10 HEAD)"
: > $FGLOG; nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' node $R/fake-google.mjs $FG $FGLOG > /dev/null 2>&1 < /dev/null & echo $! > /tmp/qaed98-fakegoogle.pid; sleep 1; echo "fake google pid $(cat /tmp/qaed98-fakegoogle.pid) on :$FG"
$R/stop.sh >/dev/null; $R/start.sh vault-fallback reject server-S11-gmail.log
echo "## tenant-level Gmail OAuth client for B (fake client id/secret)"
$r b PUT /api/integrations/channel_gmail/credentials '{"credentials":{"clientId":"qa-fake-client.apps.googleusercontent.com","clientSecret":"qa-fake-client-secret"}}' | head -2
echo "## OAuth connect as adminb: initiate -> (fake consent) -> callback with code"
cp $P/cj-b.txt $P/cj-b-oauth.txt
INIT=$(curl -s -b $P/cj-b-oauth.txt -c $P/cj-b-oauth.txt -X POST http://localhost:5093/api/communication_channels/oauth/gmail/initiate -H 'content-type: application/json' --data '{"returnUrl":"/backend/profile"}')
AU=$(echo "$INIT" | jq -r .authorizeUrl); echo "   initiate -> authorizeUrl host: $(echo "$AU" | sed -E 's#https?://([^/]+)/.*#\1#'), has state: $(echo "$AU" | grep -c 'state=')"
ST=$(python3 -c "import sys,urllib.parse as u;print(u.parse_qs(u.urlparse(sys.argv[1]).query)['state'][0])" "$AU")
CB=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -b $P/cj-b-oauth.txt -c $P/cj-b-oauth.txt "http://localhost:5093/api/communication_channels/oauth/gmail/callback?code=qa-fake-code&state=$(python3 -c 'import sys,urllib.parse as u;print(u.quote(sys.argv[1],safe=""))' "$ST")")
echo "   callback -> HTTP ${CB% *} redirect=$(echo "${CB#* }" | sed -E 's/(state|code)=[^&]*/\1=<x>/g')"
rm -f $P/cj-b-oauth.txt
CH=$(sq "select id from communication_channels where tenant_id='$TB' and provider_key='gmail' and deleted_at is null order by created_at desc limit 1"); echo "channel $CH (user_id set: $(sq "select user_id is not null from communication_channels where id='$CH'"), credentials_ref set: $(sq "select credentials_ref is not null from communication_channels where id='$CH'"))"
[ -z "$CH" ] && { echo "connect failed, abort"; $R/stop.sh; kill $(cat /tmp/qaed98-fakegoogle.pid); exit 1; }
sq "update communication_channels set poll_interval_seconds=10 where id='$CH'" >/dev/null 2>&1 && echo "   poll interval set to 10s (DB)"
echo "   per-user credentials row: $(sq "select integration_id||' user_scoped='||(user_id is not null)||' len='||length(credentials::text) from integration_credentials where id=(select credentials_ref from communication_channels where id='$CH')::uuid")"
$R/dec.sh "select tenant_id, credentials from integration_credentials where id=(select credentials_ref from communication_channels where id='$CH')::uuid" | jq -c 'del(.credentials.value)' | cut -c1-300
echo "## scheduler + workers (separate processes, preload in each)"
$R/proc.sh sched vault-fallback worker-S11g-sched.log scheduler start; $R/proc.sh tick vault-fallback worker-S11g-poll-tick.log queue worker communication-channels-poll-tick; $R/proc.sh poll vault-fallback worker-S11g-poll.log queue worker communication-channels-poll
echo "## baseline (Vault up): fake mail gmail-base"; ctl gmail-base-$S; stat
for i in $(seq 1 24); do [ "$(sq "select count(*) from external_messages where channel_id='$CH'")" -ge 1 ] && break; sleep 5; done; stat
echo; echo "## OUTAGE: restart tick+poll workers (tenant B cold), add gmail-outage mail, pause Vault"
pstop tick; pstop poll; sleep 2; $R/proc.sh tick vault-fallback worker-S11g-poll-tick.log queue worker communication-channels-poll-tick; $R/proc.sh poll vault-fallback worker-S11g-poll.log queue worker communication-channels-poll; sleep 8
ctl gmail-outage-$S; docker pause qaed98-vault >/dev/null; echo "## Vault paused at $(date -u +%T)"; T0=$(date -u +%FT%T)
for i in $(seq 1 8); do stat; sleep 15; done
echo "## fake Google Gmail API calls during the outage (method path): $(awk -v t=$T0 '$1>=t' $FGLOG | grep -c 'gmail.googleapis')"
echo "## worker log lines during the outage (warn/error, distinct msg+reason)"; for f in worker-S11g-poll.log worker-S11g-poll-tick.log; do echo "  $f:"; grep -E '"level":(40|50)' $Q/recheck/logs/$f | grep -v "Override did not" | jq -rc '"    \(.msg) | reason=\(.reason // .err.type // "") | \(.channelId // "")"' 2>/dev/null | sort | uniq -c; done
echo; docker unpause qaed98-vault >/dev/null; echo "## RECOVERY: Vault unpaused at $(date -u +%T); same scheduler/tick/poll pids $(cat /tmp/qaed98-sched.pid) $(cat /tmp/qaed98-tick.pid) $(cat /tmp/qaed98-poll.pid)"
for i in $(seq 1 36); do [ "$(sq "select count(*) from external_messages where channel_id='$CH'")" -ge 2 ] && break; sleep 5; done; stat
echo "## ingested messages:"; sq "select external_message_id||'|'||to_char(created_at at time zone 'UTC','HH24:MI:SS') from external_messages where channel_id='$CH' order by created_at"
echo "## processes alive: $(for n in sched tick poll; do ps -p $(cat /tmp/qaed98-$n.pid) -o pid= ; done | tr -d ' ' | tr '\n' ' ')"
pstop sched; pstop tick; pstop poll; kill $(cat /tmp/qaed98-fakegoogle.pid) && echo "fake google stopped"
} > $E 2>&1; $R/redact.sh $E; cut -c1-300 $E
