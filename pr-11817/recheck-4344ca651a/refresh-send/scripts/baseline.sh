#!/bin/bash
# Baseline with Vault up: inbound on both channels, and one send-as-user through each channel.
source /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa/refresh-send/scripts/lib.sh
E=$D/logs/baseline.txt; S=$(date +%H%M%S)
{ echo "# baseline (Vault up) $(date -u +%FT%TZ)"; T0=$(now)
addmail ms-base-$S; python3 $R/sendmail.py imap-base-$S b-inbox@qa.local
for i in $(seq 1 30); do [ "$(sq "select count(*) from external_messages where channel_id='$CHM'")" -ge 1 ] && [ "$(sq "select count(*) from external_messages where channel_id='$CHI'")" -ge 1 ] && break; sleep 5; done
chstat $CHM; chstat $CHI
echo "## send-as-user through each channel (Vault up)"
sendas $CHI imap-send-base-$S; sendas $CHM ms-send-base-$S
sleep 20; links $CHI; links $CHM
greenmail alice.sender@qa.local
echo "## fake MS log since $T0:"; fmsince $T0 | sed 's/^/   /'
} > $E 2>&1; $R/redact.sh $E; cat $E
