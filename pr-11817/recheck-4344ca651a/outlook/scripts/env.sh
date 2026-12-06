# Usage: source env.sh <vault-only|vault-fallback|driver|driver-fallback> [reject|plaintext]
# Secrets (JWT/AUTH, pepper, fallback key, Vault app token, init passwords) are read from a private 0600 dir, never printed.
P=/Users/kris/.cezar/tmp/agent/2d91b27498c8d236/17205f5d-53c3-48f8-9180-3e53662b6bf0/priv
source $P/secrets.env
export NODE_ENV=production
export DATABASE_URL=postgres://qa:qa@localhost:55481/kms3d
export PORT=5094 APP_URL=http://localhost:5094 NEXT_PUBLIC_APP_URL=http://localhost:5094
export RATE_LIMIT_ENABLED=false
export AUTO_SPAWN_WORKERS=${AUTO_SPAWN_WORKERS:-false} AUTO_SPAWN_SCHEDULER=false
export QUEUE_BASE_DIR=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/17205f5d-53c3-48f8-9180-3e53662b6bf0/apps/mercato/.mercato/queue
export OM_INIT_SUPERADMIN_EMAIL=superadmin@qa.local OM_INIT_ADMIN_EMAIL=admin@qa.local OM_INIT_EMPLOYEE_EMAIL=employee@qa.local
export OM_ENABLE_ENTERPRISE_MODULES=${OM_ENABLE_ENTERPRISE_MODULES:-false}
export VAULT_RECOVERY_COOLDOWN_MS=5000
export NODE_OPTIONS="--stack-trace-limit=60 ${QA_EXTRA_NODE_OPTIONS:-}"
export TENANT_DATA_ENCRYPTION=yes
export VAULT_ADDR=http://localhost:58251
export VAULT_TOKEN="$(cat ${QA_TOKEN_FILE:-$P/app.token})"
unset OM_KMS_DRIVER; export TENANT_DATA_ENCRYPTION_FALLBACK_KEY= TENANT_DATA_ENCRYPTION_KEY= VAULT_KV_PATH=${QA_VAULT_KV_PATH:-} OM_PROCESS_CONTAINER_ROOT=off CACHE_STRATEGY=memory
case "$1" in
  vault-only) ;;
  vault-fallback) export TENANT_DATA_ENCRYPTION_FALLBACK_KEY="$QA_FALLBACK_KEY" ;;
  env-key) unset VAULT_ADDR VAULT_TOKEN; export TENANT_DATA_ENCRYPTION_FALLBACK_KEY="$QA_FALLBACK_KEY" ;;
  driver) export OM_KMS_DRIVER=open-mercato/vault ;;
  driver-fallback) export OM_KMS_DRIVER=open-mercato/vault TENANT_DATA_ENCRYPTION_FALLBACK_KEY="$QA_FALLBACK_KEY" ;;
  addr-no-token-fallback) export VAULT_TOKEN= TENANT_DATA_ENCRYPTION_FALLBACK_KEY="$QA_FALLBACK_KEY" ;;
  addr-no-token) export VAULT_TOKEN= ;;
  *) echo "unknown profile $1" >&2; return 1 ;;
esac
export OM_ENCRYPTION_UNAVAILABLE_POLICY=${2:-reject}
export SELF_SERVICE_ONBOARDING_ENABLED=true
export DEMO_MODE=false
export OM_ENABLE_TEST_CHANNEL_SEEDING=1
if [ "${QA_SMTP:-0}" = 1 ]; then export SYSTEM_EMAIL_PROVIDER=smtp SMTP_HOST=127.0.0.1 SMTP_PORT=53041 SMTP_TLS=none SMTP_USER=qa SMTP_PASSWORD=qa EMAIL_FROM=noreply@mercato-qa.dev ADMIN_EMAIL=ops@mercato-qa.dev OM_CHANNEL_SMTP_ALLOW_INTERNAL_HOSTS=true OM_CHANNEL_SMTP_ALLOW_INSECURE_TRANSPORT=true NODE_TLS_REJECT_UNAUTHORIZED=0; fi
