#!/bin/bash
# Starts fake Microsoft + server (preload) and connects tenant B's per-user MS365 channel (real OAuth flow) and per-user IMAP/SMTP channel (GreenMail).
source /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa/refresh-send/scripts/lib.sh
E=$D/logs/setup-channels.txt
docker unpause qa4be3-vault >/dev/null 2>&1
{ echo "# setup channels, head $(git -C /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/4be3b046-0971-4c8a-804c-720c6d113eaa rev-parse --short=10 HEAD), $(date -u +%FT%TZ)"
lsof -tiTCP:$FM -sTCP:LISTEN >/dev/null || { nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' node $R/fake-ms.mjs $FM $FMLOG > /dev/null 2>&1 < /dev/null & echo $! > /tmp/qa4be3-fakems.pid; sleep 1; }; echo "fake microsoft pid $(cat /tmp/qa4be3-fakems.pid) on :$FM"
$R/stop.sh >/dev/null; $R/start.sh vault-fallback reject server.log; serverpreload
rm -f $P/cj-b.txt; $R/api.sh login b
echo "## CRM person for the sender/recipient alice.sender@qa.local"
$r b POST /api/customers/people '{"firstName":"Alice","lastName":"Sender","primaryEmail":"alice.sender@qa.local"}' | head -1
echo "## poll-tick schedule row for tenant B (copy of tenant A's module row, 10s)"
sq "insert into scheduled_jobs (id, organization_id, tenant_id, scope_type, name, description, schedule_type, schedule_value, timezone, target_type, target_queue, target_payload, is_enabled, next_run_at, source_type, source_module, created_at, updated_at) select gen_random_uuid(), '$OB', '$TB', scope_type, name, description, schedule_type, '10s', timezone, target_type, target_queue, jsonb_build_object('scope', jsonb_build_object('tenantId','$TB','organizationId','$OB')), true, now(), source_type, source_module, now(), now() from scheduled_jobs where tenant_id='$TA' and target_queue='communication-channels-poll-tick' limit 1 returning id, schedule_value, target_queue"
echo "## tenant-level MS365 OAuth client for B (fake id/secret)"
$r b PUT /api/integrations/channel_ms365/credentials '{"credentials":{"clientId":"qa-fake-ms-client-id","clientSecret":"qa-fake-ms-client-secret","tenantId":"organizations"}}' | head -1
echo "## MS365 OAuth connect as adminb"
cp $P/cj-b.txt $P/cj-b-oauth.txt
INIT=$(curl -s -b $P/cj-b-oauth.txt -c $P/cj-b-oauth.txt -X POST http://localhost:5095/api/communication_channels/oauth/ms365/initiate -H 'content-type: application/json' --data '{"returnUrl":"/backend/profile"}')
AU=$(echo "$INIT" | jq -r .authorizeUrl); echo "   authorizeUrl: $(echo "$AU" | sed -E 's#https?://([^/?]+)([^?]*).*#\1\2#') state=$(echo "$AU" | grep -c 'state=') S256=$(echo "$AU" | grep -c 'code_challenge_method=S256')"
[ "$AU" = null ] && echo "   initiate body: $(echo "$INIT" | cut -c1-300)"
ST=$(python3 -c "import sys,urllib.parse as u;print(u.parse_qs(u.urlparse(sys.argv[1]).query)['state'][0])" "$AU")
CB=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -b $P/cj-b-oauth.txt -c $P/cj-b-oauth.txt "http://localhost:5095/api/communication_channels/oauth/ms365/callback?code=qa-fake-code&state=$(python3 -c 'import sys,urllib.parse as u;print(u.quote(sys.argv[1],safe=""))' "$ST")")
echo "   callback -> HTTP ${CB% *} redirect=$(echo "${CB#* }" | sed -E 's/(state|code)=[^&]*/\1=<x>/g')"; rm -f $P/cj-b-oauth.txt
CHM=$(sq "select id from communication_channels where tenant_id='$TB' and provider_key='ms365' and deleted_at is null order by created_at desc limit 1")
sq "update communication_channels set poll_interval_seconds=10 where id='$CHM'" >/dev/null
echo "   MS365 channel $CHM user_id set=$(sq "select user_id is not null from communication_channels where id='$CHM'") ref set=$(sq "select credentials_ref is not null from communication_channels where id='$CHM'") ext=$(sq "select external_identifier from communication_channels where id='$CHM'")"
cred $CHM dec
echo "## IMAP/SMTP per-user channel (GreenMail, auth disabled)"
$r b POST /api/communication_channels/channels/connect/credentials '{"providerKey":"imap","displayName":"B inbox","pollIntervalSeconds":10,"credentials":{"imapHost":"127.0.0.1","imapPort":53171,"imapTls":"none","imapUser":"b-inbox@qa.local","imapPassword":"x","smtpHost":"127.0.0.1","smtpPort":53051,"smtpTls":"none","smtpUser":"b-inbox@qa.local","smtpPassword":"x","fromAddress":"b-inbox@qa.local"}}'
CHI=$(sed -n 2p /tmp/qa4be3-body.txt | jq -r .channelId)
echo "   IMAP channel $CHI"; cred $CHI dec
printf 'CHM=%s\nCHI=%s\n' $CHM $CHI >> $D/logs/ids.env
} > $E 2>&1; $R/redact.sh $E; cat $E
