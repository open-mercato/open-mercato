#!/bin/bash
# Usage: r.sh <who> <METHOD> <path> [body] — api.sh plus a count of ciphertext-like tokens (iv:ct...) in the body; body cut to 300 chars
R=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa/refresh-send/scripts
CT='[A-Za-z0-9+/]{16}:[A-Za-z0-9+/=]{12,}'
O=$(mktemp); $R/api.sh "$@" > $O; cp $O /tmp/qa4be3-body.txt; head -1 $O; sed -n 2p $O | cut -c1-300; echo "   ciphertext-like tokens in body: $(grep -Eo "$CT" $O | wc -l | tr -d ' ')"; rm $O
