# Qualification evidence — @open-mercato/enterprise-kms-driver-aws

## Hosted AWS run 2026-12-09

Package `0.11.0` · `main` commit `0edd5cc095` (plus the `encryption-preflight.mjs` `OPAQUE_BINARY_COLUMNS` fix for `enterprise_kms_dek_envelopes.wrapped_dek_blob` and `scripts/live-smoke.ts` in this branch) · AWS KMS symmetric CMKs (`eu-central-1`) · workload identities via ECS Task Role (`om-qa-kms-app-task`, `om-qa-kms-app-maintenance`, `om-qa-kms-app-recovery`) and STS `AssumeRole` (`DurationSeconds = 900`). Generic identifiers only; no account IDs, key ARNs, role ARNs, endpoints, IPs or credentials are recorded.

### Level 1 — Driver, IAM, credential refresh & failure drills

| Check | Result |
|---|---|
| `test:live` (`full` mode) via ECS Task Role (`om-qa-kms-app-task`, `kms:Encrypt` + `kms:Decrypt` on active CMK) | **passed**: `probe()`, `wrap()` → `aws-kms-v1`, `unwrap()` byte-exact roundtrip |
| `test:live` (`full` mode) against secondary CMK (`om-qa-kms-app-maintenance`, STS `AssumeRole`) | **passed**: schema validation (canonical ARN accepted; alias ARN, region mismatch, and non-localhost HTTP endpoint rejected), `probe()`, `wrap()`, `unwrap()`, swapped `EncryptionContext` rejected (`unwrap_failed`), unsupported `wrapFormat` rejected (`envelope_corrupted`), unallowlisted `kekRef` rejected (`kek_not_allowed`), pre-aborted `AbortSignal` rejected |
| Read-only recovery role (`om-qa-kms-app-recovery`, `kms:Decrypt` only) | **passed**: `unwrap()` succeeded with SHA-256 match; `wrap()` failed (`wrap_failed`) and `probe()` failed (`unavailable`) with zero ARN or account ID leakage |
| Denied identity (`om-qa-tester`, constrained by `om-qa-boundary`) | **passed**: `probe()` failed (`unavailable`) and `wrap()` failed (`wrap_failed`) with zero ARN or account ID leakage |
| Disabled CMK drill (`DisableKey` → `EnableKey`) | **passed**: `probe()` and `wrap()` failed closed while disabled; recovered immediately after `EnableKey` |
| STS credential refresh across expiry boundary (16 min, 9 cycles, `DurationSeconds = 900`) | **passed**: 9/9 `probe` + `wrap` + `unwrap` cycles succeeded across 2 STS credential refreshes (`0` `ExpiredToken` errors) |

### Level 2 — Full Open Mercato ARM64 app on ECS Fargate (2 replicas)

Full Open Mercato ARM64 production Docker image on Amazon ECS Fargate (2 replicas behind an HTTP ALB, `OM_ENABLE_ENTERPRISE_MODULES=true`, `OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=true`, `TENANT_DATA_ENCRYPTION=true`, `AUTO_SPAWN_WORKERS=true`, `AUTO_SPAWN_SCHEDULER=false`, `DB_POOL_MAX=6`) with Aurora PostgreSQL 16.13 Serverless v2 (`eu-central-1`) and two disposable symmetric AWS KMS CMKs (primary and secondary).

| Check | Result |
|---|---|
| Clean production ARM64 Docker build with `@open-mercato/enterprise-kms-driver-aws` registered | **passed**: compiled cleanly with zero changes in `packages/enterprise*` |
| Pre-adoption fail-closed check (`OM_KMS_DRIVER=open-mercato/aws-kms` before `derived` adoption) | **passed**: startup readiness refused (`[internal] The open-mercato/aws-kms KMS driver failed its startup readiness check.`) |
| `derived` → `aws-primary` adoption (`mercato encryption_keys rewrap --dry-run` then `--ack-offline-fence`) | **passed**: `dry-run` returned `status: "preview-ok"` without mutating DB; apply activated epoch `2` (`wrap_format: aws-kms-v1`, `verifiedScopes: 1`) |
| 2-replica live serving (`OM_KMS_DRIVER=open-mercato/aws-kms`, `/api/healthz`, pre-adoption reads, post-adoption CRUD) | **passed**: `/api/healthz` 4/4 HTTP 200; pre-adoption CRM record and lookup-hash search decrypted identically across replicas; post-adoption encrypted writes and reads succeeded with 0 `level:50` errors |
| Provider-neutral binding guard (`OM_KMS_DRIVER` unset against bound DB) | **passed**: server refused to start (`This deployment database is bound to KMS driver open-mercato/aws-kms, but OM_KMS_DRIVER is unset.`) |
| Live CMK #1 outage (`DisableKey` → `EnableKey`) | **passed**: cold process startup failed (`unavailable`); `/api/healthz` returned HTTP 503 `{"status":"degraded"}` during outage and recovered to HTTP 200 `{"status":"ok"}` after `EnableKey` and probe cache expiry (35 s) |
| KEK rollover (`aws-primary` → `aws-secondary`, least-privilege `om-qa-kms-app-maintenance`) + rolling deployment (`200%`/`50%`) | **passed**: `rewrap --dry-run` (`preview-ok`) and `--ack-offline-fence` (`activated`, epoch `3`, `verifiedScopes: 1`) succeeded under `kms:Decrypt`-only source / `Encrypt+Decrypt` target; pre-adoption, post-adoption, and post-rollover records all read cleanly; rolling deployment under live traffic recorded `230/230` HTTP 200 (`0× 5xx`) |
| Backup custody & isolated restore quarantine (`buildBackupKmsCustodyInventory`, `verifyRestoredKmsCustody`) | **passed**: custody inventory built with zero KMS permissions (`bindingEpoch: 3`, `envelopeCount: 2`); isolated restore blocked (`custody_unverified`) under zero-KMS identity and tampered `inventoryDigest`, and verified (`status: "passed"`, `quarantineReleasable: true`) under `om-qa-kms-app-recovery` (`kms:Decrypt` only) |

### Operational notes & findings

1. **Container startup preflight (`encryption-preflight.mjs`)**: `enterprise_kms_dek_envelopes.wrapped_dek_blob` (`bytea NOT NULL`) was missing from `OPAQUE_BINARY_COLUMNS` in `packages/starter/src/encryption-preflight.mjs` (and its synced copies in `scripts/dev-encryption-preflight.mjs` and `packages/create-app/template/scripts/dev-encryption-preflight.mjs`), causing container boot preflight to reject any database after Enterprise KMS adoption. Fixed in this branch with a regression test in `packages/starter/src/__tests__/encryption-preflight.test.mjs`.
2. **Least-privilege maintenance CLI (`OM_KMS_DRIVER` unset)**: When running `mercato encryption_keys rewrap` with a least-privilege maintenance role (`kms:Decrypt` only on the source KEK), `OM_KMS_DRIVER` must be unset on the maintenance process (`env -u OM_KMS_DRIVER`); otherwise CLI startup runs the active driver's `probe()`, which requires `kms:Encrypt` on the source KEK.

### Preflight (unit tests)

| Suite | Command | Result |
|---|---|---|
| Driver unit tests | `yarn workspace @open-mercato/enterprise-kms-driver-aws test` | 4 passed, 0 failed |
| Starter preflight unit tests | `node --test packages/starter/src/__tests__/encryption-preflight.test.mjs` | 26 passed, 0 failed |

Cleanup: full ephemeral ECS/Aurora/ALB/IAM/VPC environment torn down immediately after completing verification (`terraform destroy`); both disposable KMS CMKs scheduled for deletion with the minimum 7-day pending deletion window.
