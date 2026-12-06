#!/bin/bash
# Usage: redact.sh <file>... — replaces every private secret value (from the private secrets file and tokens) with <redacted> in place. Never prints values.
P=/Users/kris/.cezar/tmp/agent/2d91b27498c8d236/4be3b046-0971-4c8a-804c-720c6d113eaa/priv
source $P/secrets.env
VALS=("$OM_INIT_SUPERADMIN_PASSWORD" "$OM_INIT_ADMIN_PASSWORD" "$OM_INIT_EMPLOYEE_PASSWORD" "$QA_TENANT_PASSWORD" "$JWT_SECRET" "$AUTH_SECRET" "$NEXTAUTH_SECRET" "$QA_FALLBACK_KEY" "$LOOKUP_HASH_PEPPER" "$(cat $P/app.token)" "$(cat $P/readonly.token)" "$QA_VAULT_ROOT" "$OM_HUB_OAUTH_STATE_KEY")
for f in "$@"; do for v in "${VALS[@]}"; do [ -n "$v" ] && V="$v" perl -pi -e 's/\Q$ENV{V}\E/<redacted>/g' "$f"; done; done
