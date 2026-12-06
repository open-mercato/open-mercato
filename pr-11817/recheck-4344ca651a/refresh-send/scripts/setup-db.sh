#!/bin/bash
# Fresh kms3d DB: mercato init with Vault only (tenant A gets a Vault key), tenants B,E (Vault key) and C,D,F,G,H,I,J (env-key profile: derived key only, no Vault key). Passwords never printed.
F=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa/refresh-send
cd /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/4be3b046-0971-4c8a-804c-720c6d113eaa/apps/mercato
( source $F/scripts/env.sh vault-only reject; yarn mercato init ) > $F/logs/setup-init-vault-only.log 2>&1; echo "init exit $?"
for t in "Tenant B:tenant-b:adminb"; do
  IFS=: read -r n s u <<< "$t"
  ( source $F/scripts/env.sh vault-only reject; yarn mercato auth setup --orgName "$n" --orgSlug $s --email $u@qa.local --password "$QA_TENANT_PASSWORD" --roles superadmin,admin,employee ) >> $F/logs/setup-tenants.log 2>&1; echo "$s exit $?"
done
bash $F/scripts/redact.sh $F/logs/setup-init-vault-only.log $F/logs/setup-tenants.log
