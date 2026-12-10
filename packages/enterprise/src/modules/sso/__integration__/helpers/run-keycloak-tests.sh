#!/usr/bin/env bash
set -euo pipefail

fixture=$(mktemp -d)
container=
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
  rm -rf "$fixture"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
chmod 700 "$fixture"
mkdir -p "$fixture/tls" "$fixture/browser/.pki/nssdb" "$fixture/browser/.local/share/pki"
ln -s "$fixture/browser/.pki/nssdb" "$fixture/browser/.local/share/pki/nssdb"

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=Open Mercato test CA' \
  -keyout "$fixture/ca.key" -out "$fixture/ca.pem" 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -subj '/CN=127.0.0.1' \
  -keyout "$fixture/tls/server.key" -out "$fixture/server.csr" 2>/dev/null
printf 'subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n' > "$fixture/server.ext"
openssl x509 -req -in "$fixture/server.csr" -CA "$fixture/ca.pem" -CAkey "$fixture/ca.key" \
  -CAcreateserial -days 1 -extfile "$fixture/server.ext" -out "$fixture/tls/server.pem" 2>/dev/null
chmod 644 "$fixture/tls/server.key"
certutil -N --empty-password -d "sql:$fixture/browser/.pki/nssdb"
certutil -A -d "sql:$fixture/browser/.pki/nssdb" -n mercato-e2e -t 'C,,' -i "$fixture/ca.pem"

export OM_SSO_TEST_KEYCLOAK_ADMIN_PASSWORD
OM_SSO_TEST_KEYCLOAK_ADMIN_PASSWORD=$(openssl rand -hex 24)
export KC_BOOTSTRAP_ADMIN_PASSWORD="$OM_SSO_TEST_KEYCLOAK_ADMIN_PASSWORD"
container=$(docker run --rm -d -p 127.0.0.1::8443 \
  -v "$fixture/tls:/fixture:ro" -e KC_BOOTSTRAP_ADMIN_USERNAME=fixture-admin -e KC_BOOTSTRAP_ADMIN_PASSWORD \
  quay.io/keycloak/keycloak:26.1 start-dev --http-enabled=false \
  --https-certificate-file=/fixture/server.pem --https-certificate-key-file=/fixture/server.key)
unset KC_BOOTSTRAP_ADMIN_PASSWORD
export OM_SSO_TEST_KEYCLOAK_ORIGIN="https://$(docker port "$container" 8443/tcp)"
export OM_SSO_OIDC_PRIVATE_ORIGIN_ALLOWLIST="$OM_SSO_TEST_KEYCLOAK_ORIGIN"
export NODE_EXTRA_CA_CERTS="$fixture/ca.pem"
export OM_SSO_TEST_BROWSER_HOME="$fixture/browser"
export OM_TEST_EMAIL_CAPTURE_PATH="$fixture/captured-emails.jsonl"
export OM_AUTOLOGIN_EMAIL="autologin-$(openssl rand -hex 12)@example.test"
export OM_AUTOLOGIN_PASSWORD="Qa1!$(openssl rand -hex 24)"
unset OM_AUTOLOGIN_TENANT
export OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_SSO=true OM_ENABLE_ENTERPRISE_MODULES_SECURITY=true

ready_url="$OM_SSO_TEST_KEYCLOAK_ORIGIN/realms/master/.well-known/openid-configuration"
for ((attempt = 0; attempt < 60; attempt++)); do
  if curl --silent --fail --max-time 2 --cacert "$NODE_EXTRA_CA_CERTS" "$ready_url" >/dev/null; then break; fi
  sleep 1
done
curl --silent --show-error --fail --max-time 5 --cacert "$NODE_EXTRA_CA_CERTS" "$ready_url" >/dev/null

export OM_INTEGRATION_SPECS=packages/enterprise/src/modules/sso/__integration__/ui/TC-SSO-UI-002-keycloak.spec.ts
yarn mercato test:integration "$OM_INTEGRATION_SPECS" --no-reuse-env "$@"
