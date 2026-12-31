---
pr: 15029
---

## Context-bound AES-GCM v2 envelopes & encrypted-payload replay prevention (#14953)

No database migration.

- **New `v2` entity encryption envelopes:** `TenantDataEncryptionService` now seals newly written and updated entity fields using a `v2` AES-256-GCM envelope (`<keyId>:<ivB64>:<ctB64>:<tagB64>:v2`, default `keyId = "-"`) with Additional Authenticated Data (AAD) binding `(tenantId/keyId, entityId, snake_case field, recordId)`. Existing `v1` ciphertexts remain readable transparently; run `yarn mercato entities rotate-encryption-key` with `TENANT_DATA_ENCRYPTION_OLD_KEY` (or `--old-key`, plus normal record updates) to upgrade legacy `v1` rows to `v2`.
- **Direct decryption callers:** Custom code that previously called `decryptWithAesGcm(rawColumnValue, dek.key)` directly on entity-encrypted columns must migrate to `decryptEntityFieldWithAesGcm(rawColumnValue, dek.key, { tenantId, entityId, field, recordId })` (or `decryptEntityPayload(..., { recordId })`) so `v2` AAD authenticates. Direct `encryptWithAesGcm(plaintext, key)` callers without `version`/`aad`/`keyId` options remain `v1` for backward compatibility.
- **HTTP write-boundary replay guard:** Mutating API requests (`POST`, `PUT`, `PATCH`) containing `v1` or `v2` encrypted-envelope-shaped strings are rejected with HTTP `400` (`code: "ENCRYPTED_PAYLOAD_NOT_ALLOWED"`). Refresh `scripts/dev-encryption-preflight.mjs` and `src/i18n/*.json` in standalone apps.
