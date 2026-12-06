#!/bin/bash
# Vault side of the env: audit device, om-app/om-readonly policies, app + readonly tokens (private dir). If a private key backup exists, restore the tenant keys.
R=/Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/artifacts/e448bed2-6481-415b-bcfb-25359b0415e4/phase3-qa/recheck/scripts; V=$R/v.sh
source /Users/kris/.cezar/tmp/agent/2d91b27498c8d236/ed98f40f-8704-40cf-8f13-9704459a824f/priv/secrets.env
P=/Users/kris/.cezar/tmp/agent/2d91b27498c8d236/ed98f40f-8704-40cf-8f13-9704459a824f/priv
$V audit list 2>/dev/null | grep -q filelog || $V audit enable -path=filelog file file_path=/tmp/vault-audit.log
printf 'path "secret/data/*" { capabilities = ["create","read","update"] }\npath "secret/metadata/*" { capabilities = ["read","list"] }\n' | docker exec -i -e VAULT_ADDR=http://127.0.0.1:8200 -e VAULT_TOKEN=$QA_VAULT_ROOT qaed98-vault vault policy write om-app -
printf 'path "secret/data/*" { capabilities = ["read"] }\npath "secret/metadata/*" { capabilities = ["read","list"] }\n' | docker exec -i -e VAULT_ADDR=http://127.0.0.1:8200 -e VAULT_TOKEN=$QA_VAULT_ROOT qaed98-vault vault policy write om-readonly -
$V token create -policy=om-app -display-name=omapp -ttl=72h -field=token > $P/app.token; $V token create -policy=om-readonly -display-name=omreadonly -ttl=72h -field=token > $P/readonly.token; chmod 600 $P/*.token
if [ "$1" = restore ] && [ -f $P/vault-keys.jsonl ]; then
  while read -r line; do t=$(echo "$line" | jq -r .t); echo "$line" | jq -c .data | docker exec -i -e VAULT_ADDR=http://127.0.0.1:8200 -e VAULT_TOKEN=$QA_VAULT_ROOT qaed98-vault vault kv put secret/tenant_key_$t - >/dev/null && echo "restored key for $t"; done < $P/vault-keys.jsonl
fi
