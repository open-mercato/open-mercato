#!/bin/bash
# P3-S11 real IMAP poll path (F3): scheduler + poll-tick worker + poll worker as separate processes, Vault+fallback reject, GreenMail IMAP :53161 / SMTP :53041
Q=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa; R=$Q/recheck/scripts; r=$R/r.sh; source $Q/recheck/logs/ids.env
KIND=${1:-user}; MB=b-inbox@qa.local; ROUTE=credentials; [ $KIND = tenant ] && { MB=b-shared@qa.local; ROUTE=tenant-credentials; }; S=$KIND-$(date +%H%M%S)
E=$Q/recheck/logs/P3-S11-imap-$KIND-channel.txt
export NODE_TLS_REJECT_UNAUTHORIZED=0 OM_CHANNEL_IMAP_ALLOW_INTERNAL_HOSTS=true OM_CHANNEL_IMAP_ALLOW_INSECURE_TRANSPORT=true OM_CHANNEL_SMTP_ALLOW_INTERNAL_HOSTS=true OM_CHANNEL_SMTP_ALLOW_INSECURE_TRANSPORT=true
sq() { docker exec qaed98-pg psql -U qa -d kms3d -Atc "$1"; }
stat() { echo "   [$(date -u +%T)] channel status=$(sq "select status||' last_error='||coalesce(last_error,'null')||' last_polled_at='||coalesce(to_char(last_polled_at at time zone 'UTC','HH24:MI:SS'),'null') from communication_channels where id='$CH'")  imap msgs=$(sq "select count(*) from external_messages where channel_id='$CH'")  dead_letters(B)=$(sq "select count(*) from channel_ingest_dead_letters where tenant_id='$TB'")"; }
pstop() { kill -TERM -- -$(cat /tmp/qaed98-$1.pid) 2>/dev/null && echo "$1 ($(cat /tmp/qaed98-$1.pid)) stopped"; }
docker unpause qaed98-vault >/dev/null 2>&1
{ echo "# P3-S11 real IMAP poll path, head 4344ca651a, $KIND channel (mailbox $MB, route connect/$ROUTE)"
$R/stop.sh >/dev/null; $R/start.sh vault-fallback reject server-S11-imap.log
echo "## poll-tick schedule row for tenant B (copy of tenant A's module row; B was created by the auth setup CLI, which registered none)"
sq "insert into scheduled_jobs (id, organization_id, tenant_id, scope_type, name, description, schedule_type, schedule_value, timezone, target_type, target_queue, target_payload, is_enabled, next_run_at, source_type, source_module, created_at, updated_at) select gen_random_uuid(), '$OB', '$TB', scope_type, name, description, schedule_type, '10s', timezone, target_type, target_queue, jsonb_build_object('scope', jsonb_build_object('tenantId','$TB','organizationId','$OB')), true, now(), source_type, source_module, now(), now() from scheduled_jobs where id='af6746f5-cd75-207f-db9f-80befdafab9e' returning id, schedule_value"
echo "## connect IMAP channel for B (GreenMail auth disabled: any password)"
O=$($r b POST /api/communication_channels/channels/connect/$ROUTE '{"providerKey":"imap","displayName":"B '$KIND' inbox","pollIntervalSeconds":10,"credentials":{"imapHost":"127.0.0.1","imapPort":53161,"imapTls":"none","imapUser":"'$MB'","imapPassword":"x","smtpHost":"127.0.0.1","smtpPort":53041,"smtpTls":"none","smtpUser":"'$MB'","smtpPassword":"x","fromAddress":"'$MB'"}}'); echo "$O"
[ "$(sed -n 2p /tmp/qaed98-body.txt | jq -r .channelId)" = null ] && { echo "connect failed, abort"; exit 1; }; CH=$(sed -n 2p /tmp/qaed98-body.txt | jq -r .channelId); echo "CH_IMAP_$KIND=$CH" >> $Q/recheck/logs/ids.env; echo "channel $CH"
echo "## scheduler + workers (separate processes)"
$R/proc.sh sched vault-fallback worker-S11-sched.log scheduler start; $R/proc.sh tick vault-fallback worker-S11-poll-tick.log queue worker communication-channels-poll-tick; $R/proc.sh poll vault-fallback worker-S11-poll.log queue worker communication-channels-poll
echo "## baseline (Vault up): mail imap-base-1, no manual poll"; python3 $R/sendmail.py imap-base-$S $MB; stat
for i in $(seq 1 24); do [ "$(sq "select count(*) from external_messages where channel_id='$CH'")" -ge 1 ] && break; sleep 5; done; stat
echo; echo "## OUTAGE: restart both workers (tenant B cold in them), send imap-outage-2, pause Vault; no manual poll"
pstop tick; pstop poll; sleep 2; $R/proc.sh tick vault-fallback worker-S11-poll-tick.log queue worker communication-channels-poll-tick; $R/proc.sh poll vault-fallback worker-S11-poll.log queue worker communication-channels-poll; sleep 8
python3 $R/sendmail.py imap-outage-$S $MB; docker pause qaed98-vault >/dev/null; echo "## Vault paused at $(date -u +%T)"; OUTT=$(date -u +%FT%T)
for i in $(seq 1 8); do stat; sleep 15; done
echo "## worker log lines during the outage (warn/error, distinct msg+reason)"; for f in worker-S11-poll.log worker-S11-poll-tick.log; do echo "  $f:"; grep -E '"level":(40|50)' $Q/recheck/logs/$f | grep -v "Override did not" | jq -rc '"    \(.msg) | reason=\(.reason // .err.type // "") | \(.channelId // "")"' 2>/dev/null | sort | uniq -c; done
echo; docker unpause qaed98-vault >/dev/null; echo "## RECOVERY: Vault unpaused at $(date -u +%T); same scheduler/tick/poll pids $(cat /tmp/qaed98-sched.pid) $(cat /tmp/qaed98-tick.pid) $(cat /tmp/qaed98-poll.pid); no manual poll"
for i in $(seq 1 24); do [ "$(sq "select count(*) from external_messages where channel_id='$CH'")" -ge 2 ] && break; sleep 5; done; stat
echo "## ingested messages:"; sq "select external_message_id||'|'||to_char(created_at at time zone 'UTC','HH24:MI:SS') from external_messages where channel_id='$CH' order by created_at"
echo "## processes alive: $(for n in sched tick poll; do ps -p $(cat /tmp/qaed98-$n.pid) -o pid= ; done | tr -d ' ' | tr '\n' ' ')"
pstop sched; pstop tick; pstop poll
} > $E 2>&1; $R/redact.sh $E; cut -c1-300 $E
