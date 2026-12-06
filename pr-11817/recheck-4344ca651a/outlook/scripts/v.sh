#!/bin/bash
source /Users/kris/.cezar/tmp/agent/2d91b27498c8d236/17205f5d-53c3-48f8-9180-3e53662b6bf0/priv/secrets.env; exec docker exec -e VAULT_ADDR=http://127.0.0.1:8200 -e VAULT_TOKEN=$QA_VAULT_ROOT qa1720-vault vault "$@"
