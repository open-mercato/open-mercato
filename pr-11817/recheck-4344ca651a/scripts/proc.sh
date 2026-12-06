#!/bin/bash
# Usage: proc.sh <name> <profile> <logname> <mercato args...> — runs `yarn mercato <args>` detached from apps/mercato with the profile env; pid in /tmp/qaed98-<name>.pid
Q=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa
N=$1; PROF=$2; LOG=$3; shift 3
cd /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/ed98f40f-8704-40cf-8f13-9704459a824f/apps/mercato
source $Q/recheck/scripts/env.sh $PROF reject >/dev/null || exit 1
export OM_CHANNEL_IMAP_ALLOW_INTERNAL_HOSTS=true OM_CHANNEL_IMAP_ALLOW_INSECURE_TRANSPORT=true SCHEDULER_POLL_INTERVAL_MS=5000
echo "=== $N start $(date -u +%FT%TZ) profile=$PROF args=$*" >> $Q/recheck/logs/$LOG
nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' yarn mercato "$@" >> $Q/recheck/logs/$LOG 2>&1 < /dev/null &
echo $! > /tmp/qaed98-$N.pid; echo "$N pid $(cat /tmp/qaed98-$N.pid)"
