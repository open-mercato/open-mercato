#!/bin/bash
# OAuth grant forced disconnect on decryption failure (056aa75091): connect test grant for B (Vault up), pause Vault, disconnect from a separate cold process: force=false then force=true
Q=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa; R=$Q/recheck/scripts; r=$R/r.sh; source $Q/recheck/logs/ids.env
APP=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/ed98f40f-8704-40cf-8f13-9704459a824f/apps/mercato
E=$Q/recheck/logs/OAUTH-forced-disconnect.txt; export OM_ENABLE_TEST_OAUTH_GRANTS=1
sq() { docker exec qaed98-pg psql -U qa -d kms3d -Atc "$1"; }
row() { echo "   grant row: $(sq "select 'deleted='||(deleted_at is not null)||' credentials_md5='||md5(credentials::text)||' len='||length(credentials::text) from integration_credentials where tenant_id='$TB' and integration_id='test_oauth_grant__oauth_grant' order by created_at desc limit 1")"; }
docker unpause qaed98-vault >/dev/null 2>&1
{ echo "# OAuth forced disconnect re-check, head $(git -C /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/ed98f40f-8704-40cf-8f13-9704459a824f rev-parse --short=10 HEAD)"; $R/stop.sh >/dev/null; $R/start.sh vault-fallback reject server-OAUTH.log
echo "## connect test grant for B (Vault up)"; $r b POST /api/integrations/test-oauth-grants '{"action":"reset","integrationId":"test_oauth_grant"}' | head -2; $r b POST /api/integrations/test-oauth-grants '{"action":"connect","integrationId":"test_oauth_grant"}' | head -2
$R/dec.sh "select tenant_id, credentials from integration_credentials where tenant_id='$TB' and integration_id='test_oauth_grant__oauth_grant' and deleted_at is null" | jq -c 'del(.credentials.value)' | cut -c1-300; row
$R/stop.sh >/dev/null
cp $R/oauth-disconnect.mjs $APP/.mercato/qa-oauth-disconnect.mjs
docker pause qaed98-vault >/dev/null; echo "## Vault paused $(date -u +%T); separate cold node process, vault-fallback reject"
cd $APP; ( source $R/env.sh vault-fallback reject >/dev/null; node .mercato/qa-oauth-disconnect.mjs $TB $OB false 2>&1 | grep -E '^\{"force' | cut -c1-1500 ); row
( source $R/env.sh vault-fallback reject >/dev/null; node .mercato/qa-oauth-disconnect.mjs $TB $OB true 2>&1 | grep -E '^\{"force' | cut -c1-1500 ); row
echo "   live grant rows: $(sq "select count(*) from integration_credentials where tenant_id='$TB' and integration_id='test_oauth_grant__oauth_grant' and deleted_at is null")"
echo "## integration logs for test_oauth_grant (B)"; sq "select to_char(created_at at time zone 'UTC','HH24:MI:SS')||' '||level||' '||coalesce(code,'')||' '||message from integration_logs where tenant_id='$TB' and integration_id='test_oauth_grant' order by created_at desc limit 6" 2>&1
docker unpause qaed98-vault >/dev/null; echo "## Vault unpaused $(date -u +%T)"
echo "## all grant rows for B after (Vault up again; dec.sh shows which key opens them)"; sq "select id||' deleted_at='||coalesce(to_char(deleted_at at time zone 'UTC','HH24:MI:SS'),'null')||' credentials='||case when length(credentials::text)<60 then credentials::text else '<'||length(credentials::text)||' chars>' end from integration_credentials where tenant_id='$TB' and integration_id like 'test_oauth_grant%' order by created_at"
$R/dec.sh "select tenant_id, deleted_at::text as deleted_at, credentials from integration_credentials where tenant_id='$TB' and integration_id like 'test_oauth_grant%' order by created_at" | cut -c1-400
rm -f $APP/.mercato/qa-oauth-disconnect.mjs
} > $E 2>&1; $R/redact.sh $E; cut -c1-400 $E
