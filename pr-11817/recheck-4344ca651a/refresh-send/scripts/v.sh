#!/bin/bash
source /Users/kris/.cezar/tmp/agent/2d91b27498c8d236/4be3b046-0971-4c8a-804c-720c6d113eaa/priv/secrets.env; exec docker exec -e VAULT_ADDR=http://127.0.0.1:8200 -e VAULT_TOKEN=$QA_VAULT_ROOT qa4be3-vault vault "$@"
