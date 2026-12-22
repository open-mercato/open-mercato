# `@open-mercato/kms-driver-openbao`

Opt-in OSS KMS driver (`open-mercato/openbao`) for Open Mercato tenant data encryption using [OpenBao Transit](https://openbao.org/docs/api/secret/transit/) (AES-256-GCM) and [KV v2](https://openbao.org/docs/api/secret/kv/kv-v2/).

## How it works

- Each logical scope (`<tenantUuid>` or `system:<entityId>`) receives a random 256-bit DEK wrapped by a pre-provisioned, non-exportable OpenBao Transit `aes256-gcm96` key.
- Every wrap and unwrap binds a canonical versioned scope context (`deploymentNamespace`, `transitMount`, `transitKeyName`, `logicalKeyId`) via Transit `associated_data` and verifies the stored metadata digest before unwrapping.
- Only wrapped Transit ciphertext (`vault:vN:...`) is written to OpenBao KV v2 using create-only compare-and-set (`cas: 0`). Plaintext DEKs never leave memory.
- Missing, soft-deleted, destroyed, corrupted, or scope-mismatched slots fail closed during ordinary protected writes, including after a cold restart. Only host-authorized creation of a new scope can issue a key.
- Use KV version 2 for create-only CAS. Deny `delete` on the metadata path to runtime identities and restore KV and Transit history together with the database.

## Installation & registration

1. Install the package as a direct production dependency in your app:

```bash
yarn add @open-mercato/kms-driver-openbao
```

2. Add the registration to `src/providers/kms.ts`:

```ts
import openBaoPackageMetadata from '@open-mercato/kms-driver-openbao/package.json'
import { defineKmsDriverRegistration } from '@open-mercato/shared/lib/encryption/kms-driver'

export const kmsDrivers = [
  // ...existing registrations (e.g. Vault)
  defineKmsDriverRegistration({
    packageMetadata: openBaoPackageMetadata,
    load: () => import('@open-mercato/kms-driver-openbao').then(({ kmsDriver }) => kmsDriver),
    settings: () => ({
      openBaoAddr: process.env.OPENBAO_ADDR,
      openBaoToken: process.env.OPENBAO_TOKEN,
      openBaoTokenFile: process.env.OPENBAO_TOKEN_FILE,
      openBaoNamespace: process.env.OPENBAO_NAMESPACE,
      deploymentNamespace: process.env.OPENBAO_DEPLOYMENT_NAMESPACE,
      transitMount: process.env.OPENBAO_TRANSIT_MOUNT,
      transitKeyName: process.env.OPENBAO_TRANSIT_KEY_NAME,
      kvMount: process.env.OPENBAO_KV_MOUNT,
      kvPrefix: process.env.OPENBAO_KV_PREFIX,
      requestTimeoutMs: process.env.OPENBAO_REQUEST_TIMEOUT_MS,
      allowInsecureHttp: process.env.OPENBAO_ALLOW_INSECURE_HTTP,
    }),
  }),
]
```

3. Regenerate manifests and configure every process (web, workers, scheduler, CLI) with the same settings:

```bash
yarn generate
TENANT_DATA_ENCRYPTION=true
OM_KMS_DRIVER=open-mercato/openbao
OPENBAO_ADDR=https://openbao.internal:8200
OPENBAO_TOKEN_FILE=/var/run/secrets/openbao/token
OPENBAO_DEPLOYMENT_NAMESPACE=prod-eu
OPENBAO_TRANSIT_MOUNT=transit
OPENBAO_TRANSIT_KEY_NAME=open-mercato-prod-eu
OPENBAO_KV_MOUNT=secret
OPENBAO_KV_PREFIX=open-mercato/deks
```

4. Initialize a fresh database through `mercato init` or `mercato auth setup` after applying the standard migrations. Setup pins the OpenBao configuration in the database and provisions the installed system scopes while their tables are empty. Subsequent tenant creation provisions the new tenant's key before writing its tenant row. To add a system scope later, run `mercato auth setup` with its standard arguments and `--new-system-scope <entity-id>` while that scope has no rows. Recover a previously issued or uncertain slot from backup.

## Least-privilege OpenBao policy (runtime)

Provision the Transit mount, non-exportable `aes256-gcm96` key, and KV v2 mount using setup-only credentials. Runtime credentials MUST NOT have permission to create, export, delete, or update Transit keys or delete KV slots:

```hcl
path "transit/encrypt/open-mercato-prod-eu" {
  capabilities = ["update"]
}

path "transit/decrypt/open-mercato-prod-eu" {
  capabilities = ["update"]
}

path "secret/data/open-mercato/deks/prod-eu/*" {
  capabilities = ["create", "read"]
}
```

## Backups & HTTPS

- Always use HTTPS in production (`OPENBAO_ADDR=https://...`). Non-loopback `http://` URLs are rejected unless `OPENBAO_ALLOW_INSECURE_HTTP=true` is explicitly set (for isolated local networks only).
- Back up OpenBao storage snapshots preserving BOTH Transit key history and the KV v2 store together. Losing either the Transit key or the KV wrapped slots makes encrypted tenant rows unrecoverable.

## Local Testcontainers QA

Requires Docker (uses `openbao/openbao:2.2.2` and `postgres:16-alpine`):

```bash
# Live OpenBao QA matrix, including hard metadata loss with unchanged PostgreSQL ciphertext.
yarn workspace @open-mercato/kms-driver-openbao test:qa

# Multi-tenant + system scope E2E & optional live-app HTTP/KV ciphertext audit
yarn workspace @open-mercato/kms-driver-openbao test:qa:e2e

# Verify against a running Open Mercato app backed by OpenBao:
OM_QA_BASE_URL=http://127.0.0.1:5001 \
OM_OPENBAO_ADDR=http://127.0.0.1:8200 \
OM_OPENBAO_ROOT_TOKEN=<setup-audit-token> \
  yarn workspace @open-mercato/kms-driver-openbao test:qa:e2e
```
