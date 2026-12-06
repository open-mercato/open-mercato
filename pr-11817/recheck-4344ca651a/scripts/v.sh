#!/bin/bash
source /Users/kris/.cezar/tmp/agent/2d91b27498c8d236/ed98f40f-8704-40cf-8f13-9704459a824f/priv/secrets.env; exec docker exec -e VAULT_ADDR=http://127.0.0.1:8200 -e VAULT_TOKEN=$QA_VAULT_ROOT qaed98-vault vault "$@"
