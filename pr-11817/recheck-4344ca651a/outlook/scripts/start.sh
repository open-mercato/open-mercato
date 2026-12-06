#!/bin/bash
# Usage: start.sh <profile> <policy> <logname>   — starts the prod server on :5094 from apps/mercato, writes pid to /tmp/qa1720-server.pid
Q=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa
cd /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/17205f5d-53c3-48f8-9180-3e53662b6bf0/apps/mercato
source $Q/outlook/scripts/env.sh "$1" "$2" || exit 1
if lsof -iTCP:5094 -sTCP:LISTEN >/dev/null; then echo "port busy"; exit 1; fi
echo "=== start $(date -u +%FT%TZ) profile=$1 policy=$2" >> $Q/outlook/logs/$3
nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' yarn mercato server start >> $Q/outlook/logs/$3 2>&1 < /dev/null &
echo $! > /tmp/qa1720-server.pid
for i in $(seq 1 120); do
  code=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:5094/api/healthz || true)
  [ "$code" = "200" ] && { echo "up after ${i}s pid $(cat /tmp/qa1720-server.pid)"; exit 0; }
  sleep 1
done
echo "not up"; tail -20 $Q/outlook/logs/$3; exit 1
