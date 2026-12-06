# Shared helpers for the refresh/send outage cases (source me). Never prints secrets.
Q=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa; D=$Q/refresh-send; R=$D/scripts; r=$R/r.sh
P=/Users/kris/.cezar/tmp/agent/2d91b27498c8d236/4be3b046-0971-4c8a-804c-720c6d113eaa/priv
source $D/logs/ids.env
FM=58862; FMLOG=$D/logs/fake-ms.log
export QA_FAKE_MS=http://127.0.0.1:$FM QA_EXTRA_NODE_OPTIONS="--require $R/ms-preload.cjs"
export NODE_TLS_REJECT_UNAUTHORIZED=0 OM_CHANNEL_IMAP_ALLOW_INTERNAL_HOSTS=true OM_CHANNEL_IMAP_ALLOW_INSECURE_TRANSPORT=true OM_CHANNEL_SMTP_ALLOW_INTERNAL_HOSTS=true OM_CHANNEL_SMTP_ALLOW_INSECURE_TRANSPORT=true
sq() { docker exec qa4be3-pg psql -U qa -d kms3d -Atc "$1"; }
now() { date -u +%FT%T; }
chstat() { echo "   [$(date -u +%T)] channel ${1:0:8} $(sq "select 'status='||status||' last_error='||coalesce(last_error,'null')||' last_polled_at='||coalesce(to_char(last_polled_at at time zone 'UTC','HH24:MI:SS'),'null')||' cursor='||coalesce(regexp_replace(channel_state->>'deltaLink','^.*deltatoken=',''),channel_state->>'uidNext','-') from communication_channels where id='$1'") msgs=$(sq "select count(*) from external_messages where channel_id='$1'")"; }
credrow() { sq "select 'creds_row updated_at='||to_char(updated_at at time zone 'UTC','HH24:MI:SS.MS')||' md5='||left(md5(credentials::text),10)||' deleted='||(deleted_at is not null) from integration_credentials where id=(select credentials_ref from communication_channels where id='$1')::uuid"; }
creddec() { $R/dec.sh "select tenant_id, credentials from integration_credentials where id=(select credentials_ref from communication_channels where id='$1')::uuid" | jq -c '{outer: .credentials.opensWith, inner: .credentials.innerOpensWith, expiresAt: .credentials.expiresAt, at: .credentials.accessTokenSha10, rt: .credentials.refreshTokenSha10}'; }
cred() { echo "   [$(date -u +%T)] $(credrow $1) $( [ "${2:-}" = dec ] && creddec $1)"; }
fmsince() { awk -v t="$1" -v u="${2:-9999}" '$1>=t && $1<u' $FMLOG; }
fmcount() { fmsince "$@" | grep -cE '^[^ ]+ [A-Z]+ (graph\.microsoft\.com|login\.microsoftonline\.com)' || true; }
ctl() { curl -s -X POST $QA_FAKE_MS/__ctl/$1 -H 'content-type: application/json' --data "$2"; echo; }
addmail() { ctl add "{\"subject\":\"$1\",\"from\":\"Alice Sender <alice.sender@qa.local>\"}"; }
pstart() { $R/proc.sh "$@"; }
pstop() { for n in "$@"; do p=$(cat /tmp/qa4be3-$n.pid 2>/dev/null); [ -n "$p" ] && kill -TERM -- -$p 2>/dev/null && echo "   $n ($p) stopped"; done; sleep 2; }
preloadcheck() { for n in "$@"; do pg=$(cat /tmp/qa4be3-$n.pid); for np in $(ps -o pid=,pgid=,comm= -A | awk -v g=$pg '$2==g && $3 ~ /node/ {print $1}'); do echo "   $n group $pg node pid $np: ms-preload=$(ps eww -o command= -p $np | grep -c 'ms-preload.cjs') $(ps eww -o command= -p $np | grep -o 'QA_FAKE_MS=[^ ]*' | head -1)"; done; done; }
serverpreload() { echo "   server group $(cat /tmp/qa4be3-server.pid): node pids with ms-preload: $(for np in $(ps -o pid=,pgid= -A | awk -v g=$(cat /tmp/qa4be3-server.pid) '$2==g{print $1}'); do ps eww -o command= -p $np | grep -q ms-preload.cjs && echo -n "$np "; done)"; }
vpause() { docker pause qa4be3-vault >/dev/null; echo "## Vault PAUSED at $(date -u +%T) ($(docker inspect -f '{{.State.Status}}' qa4be3-vault))"; }
vunpause() { docker unpause qa4be3-vault >/dev/null; echo "## Vault UNPAUSED at $(date -u +%T) ($(docker inspect -f '{{.State.Status}}' qa4be3-vault))"; }
logmark() { for f in "$@"; do echo "$f $(wc -l < $D/logs/$f 2>/dev/null || echo 0)"; done; }
logsince() { while read -r f n; do echo "  -- $f (+$(( $(wc -l < $D/logs/$f) - n )) lines; warn/error distinct):"; tail -n +$((n+1)) $D/logs/$f | grep -E '"level":(40|50)' | grep -v "Override did not" | jq -rc '"      \(.msg) | reason=\(.reason // .err.type // .err.message // "" | tostring | .[0:160]) | \(.channelId // .messageId // "")"' 2>/dev/null | sort | uniq -c; done <<< "$1"; }
greenmail() { python3 $R/imapcheck.py "$1"; }
oauthconnect() { cp $P/cj-b.txt $P/cj-b-oauth.txt
  local INIT AU ST CB; INIT=$(curl -s -b $P/cj-b-oauth.txt -c $P/cj-b-oauth.txt -X POST http://localhost:5095/api/communication_channels/oauth/ms365/initiate -H 'content-type: application/json' --data '{"returnUrl":"/backend/profile"}')
  AU=$(echo "$INIT" | jq -r .authorizeUrl); ST=$(python3 -c "import sys,urllib.parse as u;print(u.parse_qs(u.urlparse(sys.argv[1]).query)['state'][0])" "$AU")
  CB=$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' -b $P/cj-b-oauth.txt -c $P/cj-b-oauth.txt "http://localhost:5095/api/communication_channels/oauth/ms365/callback?code=qa-fake-code&state=$(python3 -c 'import sys,urllib.parse as u;print(u.quote(sys.argv[1],safe=""))' "$ST")")
  echo "   OAuth reconnect callback -> HTTP ${CB% *} redirect=$(echo "${CB#* }" | sed -E 's/(state|code)=[^&]*/\1=<x>/g')"; rm -f $P/cj-b-oauth.txt; }
WORKERS="sched tick poll events outbound"
startworkers() { for n in ${@:-$WORKERS}; do case $n in sched) pstart sched vault-fallback worker-sched.log scheduler start;; tick) pstart tick vault-fallback worker-poll-tick.log queue worker communication-channels-poll-tick;; poll) pstart poll vault-fallback worker-poll.log queue worker communication-channels-poll;; events) pstart events vault-fallback worker-events.log queue worker events;; outbound) pstart outbound vault-fallback worker-outbound.log queue worker communication-channels-outbound;; esac; done; }
links() { sq "select 'msg '||left(m.id::text,8)||' subj_len='||length(coalesce(m.subject,''))||' link='||coalesce(l.delivery_status,'none')||' lastError='||coalesce(left(l.channel_metadata->>'lastError',140),'-')||' transient='||coalesce(l.channel_metadata->>'transient','-')||' requiresReauth='||coalesce(l.channel_metadata->>'requiresReauth','-')||' created='||to_char(m.created_at at time zone 'UTC','HH24:MI:SS') from messages m left join message_channel_links l on l.message_id=m.id where m.tenant_id='$TB' and m.source_entity_id='$1' order by m.created_at" | sed 's/^/   /'; }
sendas() { $r b POST /api/communication_channels/send-as-user "{\"userChannelId\":\"$1\",\"to\":[\"alice.sender@qa.local\"],\"subject\":\"$2\",\"body\":{\"plain\":\"body $2\"}}"; }
