---
spec: .ai/specs/2026-12-17-production-refuses-missing-tenant-encryption-key.md
---

## Production refuses to start without a tenant encryption key (#10176)

No database migration.

**What stops working.** With `NODE_ENV=production` and tenant data encryption on (the default), a process that has no key source now exits 1 before it serves a request or consumes a job. Previously it could start with a no-op KMS. The default write policy rejected writes of encrypted fields and the `plaintext` policy allowed them. Configure one of these key sources.

- `TENANT_DATA_ENCRYPTION_KEY` or `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`;
- `VAULT_ADDR` together with `VAULT_TOKEN` or `VAULT_TOKEN_FILE`;
- a selected KMS driver (`OM_KMS_DRIVER`).

The refusal runs in the web server (`instrumentation.ts`), in `mercato server start` before it spawns anything, before the long-running CLI services run (`queue worker`, `scheduler start`, `search worker`, `workflows start-worker`, `ai_assistant mcp:serve` / `mcp:serve-http`, `channel_discord start-gateway`), and in `createKmsService()`, which every other process reaches through bootstrap. `createRequestContainer()` rethrows the new `TenantEncryptionKeyMissingError` instead of swallowing it.

**Operators.**

- Set a tenant key or configure Vault, then restart. Do not generate a new key over data that was already encrypted with another key.
- To run without encryption on purpose, set `TENANT_DATA_ENCRYPTION=no`. The process starts and logs once that encryption is off.
- If a deployment previously wrote plaintext while running without a key, take a backup after configuring a key. Preview the backfill with `yarn mercato auth rotate-encryption-key --dry-run` and `yarn mercato entities rotate-encryption-key --dry-run` without `TENANT_DATA_ENCRYPTION_OLD_KEY`. Apply the rotations, then rebuild the indexes the command prints. See "Key rotation and backfills" in the encryption guide.
- Development, tests and `next build` are unchanged. Workers and the scheduler spawned by `mercato server dev` run with `NODE_ENV=production`, so the dev runner sets the internal `OM_DEV_SERVER_CHILD` to its own process id and they keep the warning. Only a direct child of that process honours it (never a process whose parent is pid 1), and `mercato server start` strips it, so copying it into another environment does not bypass the refusal.
- Standalone apps keep their own `src/instrumentation.ts`. If you start the web server with `next start` or a standalone `server.js` instead of `mercato server start`, add `assertTenantEncryptionKeyConfigured()` (from `@open-mercato/shared/lib/encryption/keyRequirement`) next to `assertJwtSecretPolicy()` in that file, as the updated template does. Without it a misconfigured server stays up and answers 500s instead of exiting.

**Module and app authors.**

- `@open-mercato/shared/lib/encryption/keyRequirement` exports `assertTenantEncryptionKeyConfigured`, `TenantEncryptionKeyMissingError` and `isTenantEncryptionKeyMissingError` (additive). A long-running command of your own should call `assertTenantEncryptionKeyConfigured()` before it starts consuming work.
- `createKmsService()` may now throw `TenantEncryptionKeyMissingError` in production. Never catch and swallow it.
