#!/bin/bash
# Usage: dec.sh "<SQL>"  — runs dec.mjs with the private fallback key in env (never printed)
source /Users/kris/.cezar/tmp/agent/2d91b27498c8d236/4be3b046-0971-4c8a-804c-720c6d113eaa/priv/secrets.env
QA_VAULT_ROOT=$QA_VAULT_ROOT QA_FALLBACK_KEY=$QA_FALLBACK_KEY node /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa/refresh-send/scripts/dec.mjs "$1"
