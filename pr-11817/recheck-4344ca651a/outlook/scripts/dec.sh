#!/bin/bash
# Usage: dec.sh "<SQL>"  — runs dec.mjs with the private fallback key in env (never printed)
source /Users/kris/.cezar/tmp/agent/2d91b27498c8d236/17205f5d-53c3-48f8-9180-3e53662b6bf0/priv/secrets.env
QA_VAULT_ROOT=$QA_VAULT_ROOT QA_FALLBACK_KEY=$QA_FALLBACK_KEY node /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa/outlook/scripts/dec.mjs "$1"
