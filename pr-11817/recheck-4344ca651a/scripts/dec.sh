#!/bin/bash
# Usage: dec.sh "<SQL>"  — runs dec.mjs with the private fallback key in env (never printed)
source /Users/kris/.cezar/tmp/agent/2d91b27498c8d236/ed98f40f-8704-40cf-8f13-9704459a824f/priv/secrets.env
QA_VAULT_ROOT=$QA_VAULT_ROOT QA_FALLBACK_KEY=$QA_FALLBACK_KEY node /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa/recheck/scripts/dec.mjs "$1"
