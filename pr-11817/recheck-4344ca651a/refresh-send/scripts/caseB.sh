#!/bin/bash
# Usage: caseB.sh <warm-server|cold-server> — outbound send through the per-user IMAP/SMTP and MS365 channels during a Vault+fallback (reject) outage.
#  warm-server: server keeps tenant B's key cached (it served B within the cache TTL); events + outbound workers restarted while Vault is paused (cold).
#  cold-server: server restarted while Vault is paused (cold), plus cold events + outbound workers; also the synchronous test-send route.
source /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa/refresh-send/scripts/lib.sh
MODE=$1; E=$D/logs/caseB-$MODE.txt; S=$(date +%H%M%S)
docker unpause qa4be3-vault >/dev/null 2>&1
{ echo "# case B ($MODE): outbound during the outage, IMAP channel $CHI, MS365 channel $CHM, $(date -u +%FT%TZ)"
ctl expires '{"seconds":3600}' >/dev/null
$R/api.sh login b >/dev/null
echo "## before"; chstat $CHI; chstat $CHM; cred $CHI dec; cred $CHM dec; greenmail alice.sender@qa.local; echo "   fake MS sent so far: $(curl -s $QA_FAKE_MS/__ctl/state | jq -c '[.sent[].subject]')"
MARK=$(logmark worker-outbound.log worker-events.log server.log); T0=$(now)
echo; echo "## OUTAGE"; vpause
pstop events outbound; startworkers events outbound; sleep 8; preloadcheck events outbound
if [ $MODE = cold-server ]; then echo "## restart the server while Vault is paused"; $R/stop.sh; $R/start.sh vault-fallback reject server.log; serverpreload; $R/api.sh login b; fi
CI0=$(credrow $CHI); CM0=$(credrow $CHM)
echo "## send-as-user during the outage"
sendas $CHI imap-send-outage-$MODE-$S; sendas $CHM ms-send-outage-$MODE-$S
if [ $MODE = cold-server ]; then echo "## test-send during the outage (synchronous diagnostic send)"; $r b POST /api/communication_channels/channels/$CHI/test-send "{\"to\":\"alice.sender@qa.local\",\"subject\":\"imap-testsend-outage-$S\"}"; $r b POST /api/communication_channels/channels/$CHM/test-send "{\"to\":\"alice.sender@qa.local\",\"subject\":\"ms-testsend-outage-$S\"}"; fi
for i in 1 2 3 4 5 6; do sleep 15; echo "   -- $(date -u +%T)"; links $CHI; links $CHM; chstat $CHI; chstat $CHM; done
T1=$(now)
echo "## credentials rows unchanged: IMAP $([ "$CI0" = "$(credrow $CHI)" ] && echo YES || echo NO) MS365 $([ "$CM0" = "$(credrow $CHM)" ] && echo YES || echo NO)"
echo "## GreenMail during outage:"; greenmail alice.sender@qa.local
echo "## fake MS calls during outage: $(fmcount $T0 $T1)"; fmsince $T0 $T1 | grep -v __ctl | sed 's/^/     /'
echo "## logs during outage"; logsince "$MARK"
echo; vunpause; MARK2=$(logmark worker-outbound.log worker-events.log server.log)
echo "## watch 2 min after unpause (does a retry deliver the outage sends?)"; for i in 1 2 3 4; do sleep 30; echo "   -- $(date -u +%T)"; links $CHI; links $CHM; done
chstat $CHI; chstat $CHM
echo "## send again after unpause"; sendas $CHI imap-send-after-$MODE-$S; sendas $CHM ms-send-after-$MODE-$S; sleep 25; links $CHI; links $CHM; chstat $CHI; chstat $CHM
echo "## GreenMail after:"; greenmail alice.sender@qa.local
echo "## fake MS after unpause:"; fmsince $T1 | grep -v __ctl | sed 's/^/     /'
echo "## logs after unpause"; logsince "$MARK2"
} > $E 2>&1; $R/redact.sh $E $FMLOG; cat $E
