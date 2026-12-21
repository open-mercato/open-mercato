# Execution Plan: Cloud KMS Drivers & OpenBao Opt-In Driver

Source doc: .ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md
Requires: .ai/specs/2026-11-25-pluggable-kms-drivers.md
Issue: #9344
Spec PR: #10670
Engine: om-auto-create-pr (steps: 15, --loop: no)

## Goal

Complete the remaining deliverables of #9344 across all specified KMS providers: finish OSS Phase 2 (`@open-mercato/kms-driver-openbao` with Testcontainers QA runner, Compose examples, and host optional DB binding check), build the Enterprise `encryption_keys` module and shared cloud envelope lifecycle (PostgreSQL binding/scope/envelope/checkpoint tables, rewrap/status CLI, protected rotation maintenance profile integration with full cache isolation, backup/restore custody quarantine), and ship all three Enterprise cloud KMS driver packages (`@open-mercato/enterprise-kms-driver-aws`, `@open-mercato/enterprise-kms-driver-gcp`, `@open-mercato/enterprise-kms-driver-azure`) with thorough local, container, and protocol-level verification.

## Scope

- **OSS Host & CLI (`packages/shared`, `packages/cli`)**: Provider-neutral optional DB binding check hook in KMS startup, maintenance profile registration (`kmsMaintenanceProfiles`) and generator re-export, and regression coverage proving `isolatedKeyCache` bypasses all 4 serving DEK/in-flight maps.
- **OSS OpenBao Driver (`packages/kms-driver-openbao`, Compose templates)**: Transit AES-256-GCM + KV v2 CAS driver (`open-mercato/openbao`), fail-closed provisioning policy, executable Testcontainers QA runner, and commented opt-in Compose guidance in monorepo & `create-app` templates.
- **Enterprise Shared Lifecycle (`packages/enterprise/src/modules/encryption_keys`, `packages/enterprise/src/modules/backups`)**: Additive DB schema + migrations/snapshots, independent narrow `pg` connection pool, canonical versioned scope context, envelope runtime (`defineEnterpriseEnvelopeKmsDriver`), `mercato encryption_keys rewrap` & `status` CLI, `#9334` rotation coordinator maintenance profile resolution & cache-isolated verification, and `#9333` backup custody inventory + restore quarantine checks.
- **Enterprise Cloud Drivers (`packages/enterprise-kms-driver-aws`, `packages/enterprise-kms-driver-gcp`, `packages/enterprise-kms-driver-azure`)**: Independent commercial packages (`open-mercato/aws-kms`, `open-mercato/gcp-kms`, `open-mercato/azure-key-vault`) using official SDKs with workload/managed identity, strict canonical key/origin allowlists, integrity checks (GCP CRC32C, Azure context frame), redacted telemetry, deployment guides, and unit + local HTTP protocol integration suites.
- **Docs & Capability Archive**: Operator encryption/provider docs and living capability specs `.ai/specs/capabilities/pluggable-kms-drivers.md` and `.ai/specs/enterprise/capabilities/enterprise-cloud-kms.md`.

### Non-goals

- Modifying existing Vault key paths, `VAULT_*` env semantics, or stored AES-GCM field ciphertext formats.
- Bundling OpenBao or cloud KMS SDKs into stock OSS or stock Enterprise application builds.
- Adding browser UI routes or tenant-facing KMS management screens (operator configuration and CLI only per ENT3).
- Changing Forms encryption (`packages/core/src/modules/forms/services/encryption-service.ts`).
- Live cloud account provisioning (no `aws`/`gcloud`/`az` credentials in this environment; all cloud SDK protocol flows are verified via local protocol servers + live Docker PostgreSQL/OpenBao/Vault).

## Risks

- **Cloud SDK bundle leakage**: Must verify zero `@aws-sdk/client-kms`, `@google-cloud/kms`, or `@azure/keyvault-keys` imports exist in `packages/shared`, `packages/core`, `packages/enterprise`, or `apps/mercato` stock builds.
- **Database pool deadlock during ORM flush**: Enterprise key store uses its own narrow, explicitly bounded `pg.Pool` separate from the MikroORM pool.
- **Maintenance cache contamination**: All maintenance/rotation/rewrap/restore verification reads bypass all 4 serving maps (primary DEK cache, alternate read-key list cache, and both in-flight maps).
- **Live cloud account qualification**: Local environment has Docker (PostgreSQL, OpenBao, Vault) and local HTTP protocol servers, but no cloud accounts (`aws`/`gcloud`/`az` CLIs absent); live cloud qualification evidence remains a release-environment step.

## Implementation Plan

### Phase 1: OSS Host Binding Hook & Maintenance Profile Registry Extensions
- **1.1** Extend `packages/shared/src/lib/encryption/kms-driver.ts` with provider-neutral DB binding check hook + `defineKmsMaintenanceProfile` / `kmsMaintenanceProfiles` registry support and update `packages/cli/src/lib/generators/kms-drivers.ts` with unit tests.
- **1.2** Verify and test `isolatedKeyCache` bypass across all 4 serving maps (primary DEK cache, alternate read-key list cache, and both in-flight maps) in `packages/shared/src/lib/encryption/tenantDataEncryptionService.ts`.

### Phase 2: OSS Opt-In OpenBao Driver (`@open-mercato/kms-driver-openbao`)
- **2.1** Implement `@open-mercato/kms-driver-openbao` (`open-mercato/openbao`): Transit AES-256-GCM wrapping + KV v2 CAS storage, versioned authenticated scope context, fail-closed provisioning policy, bounded probe/timeouts, and unit + HTTP protocol tests.
- **2.2** Add executable Testcontainers QA runner (`packages/kms-driver-openbao/scripts/qa-openbao.ts`), commented opt-in Compose examples in monorepo and `create-app` templates, and verify live against a real OpenBao container.

### Phase 3: Enterprise `encryption_keys` Module & Shared Cloud Envelope Runtime
- **3.1** Create `packages/enterprise/src/modules/encryption_keys/` entities, PostgreSQL migration + snapshot (`enterprise_kms_bindings`, `enterprise_kms_scopes`, `enterprise_kms_dek_envelopes`, `enterprise_kms_maintenance_checkpoints`), independent narrow `pg` pool, canonical scope context, host binding check registration, and module wiring behind `OM_ENABLE_ENTERPRISE_MODULES`.
- **3.2** Implement shared Enterprise envelope runtime (`defineEnterpriseEnvelopeKmsDriver` + `wrap`/`unwrap`/`probe`/`close` adapter contract, commercial activation guard, CAS provisioning outside SQL tx, cache revocation on failure/epoch mismatch, disposable-bytes probe) with unit + PostgreSQL integration tests.

### Phase 4: Enterprise Maintenance — Rewrap, Protected Rotation, & Backup/Restore Custody
- **4.1** Extend `packages/enterprise/src/modules/backups/lib/rotation-verification/` with `kmsMaintenanceProfiles` resolution, version-pinned key handles, cache-isolated verification, and regression tests (warm source cache, in-flight lookups, interrupted rotation quarantine).
- **4.2** Implement `mercato encryption_keys rewrap` (`--dry-run`, `--resume`, explicit source/target profiles, offline fence, Vault/derived adoption & cross-profile rewrap) and `mercato encryption_keys status` CLI commands with unit + PostgreSQL tests.
- **4.3** Extend `#9333` Enterprise backup snapshot & restore (`packages/enterprise/src/modules/backups/lib/engine/`) with `encryption_keys` table inclusion, authenticated custody manifest/digest (no plaintext DEKs, old manifest compat), and restore quarantine custody verification with tests.

### Phase 5: Enterprise Cloud KMS Driver Packages (AWS, GCP, Azure)
- **5.1** Implement `@open-mercato/enterprise-kms-driver-aws` (`open-mercato/aws-kms`) using `@aws-sdk/client-kms` with workload identity, canonical ARN/region validation, context-digest `EncryptionContext`, allowlist, README/guide, and unit + local HTTP protocol tests.
- **5.2** Implement `@open-mercato/enterprise-kms-driver-gcp` (`open-mercato/gcp-kms`) using `@google-cloud/kms` with ADC/WIF, primary/explicit `CryptoKeyVersion`, canonical AAD, CRC32C verification, allowlist, README/guide, and unit + protocol tests.
- **5.3** Implement `@open-mercato/enterprise-kms-driver-azure` (`open-mercato/azure-key-vault`) using `@azure/keyvault-keys` + `@azure/identity` with Managed/Workload Identity, versioned RSA key URI + allowlisted origin, `RSA-OAEP-256` with context-bound fixed-length frame, README/guide, and unit + local HTTP protocol tests.

### Phase 6: Packaging Isolation, Live Verification, Docs & Capability Archive
- **6.1** Wire workspace configs (`yarn.lock`, `Dockerfile`, `jest.config.cjs`, `check:dep-versions`), verify stock OSS/Enterprise artifacts omit cloud SDKs, and run live Docker PostgreSQL + OpenBao + Vault + packed-consumer + protocol verification.
- **6.2** Update operator documentation (`apps/docs/docs/user-guide/encryption.mdx`, `data-encryption.mdx`, `infrastructure-providers.mdx`) and check `create-app` template sync.
- **6.3** Archive verified Deltas into `.ai/specs/capabilities/pluggable-kms-drivers.md` and `.ai/specs/enterprise/capabilities/enterprise-cloud-kms.md`.

## Progress

PR: #11937

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: OSS Host Binding Hook & Maintenance Profile Registry Extensions

- [x] 1.1 Extend KMS driver host with binding check hook, maintenance profiles, and CLI generator — 95d52f8169
- [x] 1.2 Verify and test isolatedKeyCache bypass across all 4 serving DEK and in-flight maps — f7e23a8855

### Phase 2: OSS Opt-In OpenBao Driver

- [x] 2.1 Implement @open-mercato/kms-driver-openbao package with Transit + KV v2 CAS and tests — 5522e109d1
- [x] 2.2 Add OpenBao Testcontainers QA runner, Compose examples, and live container verification — f39772bc76

### Phase 3: Enterprise encryption_keys Module & Shared Cloud Envelope Runtime

- [x] 3.1 Create Enterprise encryption_keys module, entities, migration/snapshot, pool, and binding guard — cfc4447757
- [x] 3.2 Implement shared Enterprise envelope KMS runtime with CAS provisioning and PostgreSQL tests — fa0bb0757a

### Phase 4: Enterprise Maintenance — Rewrap, Protected Rotation, & Backup/Restore Custody

- [x] 4.1 Extend rotation verification with registry maintenance profiles and cache-isolated target checks — 31b1a8d182
- [x] 4.2 Implement mercato encryption_keys rewrap and status CLI commands with tests — 94af75eb87
- [x] 4.3 Extend Enterprise backup snapshots and restore quarantine with KMS custody verification — 97ba300a65

### Phase 5: Enterprise Cloud KMS Driver Packages

- [x] 5.1 Implement @open-mercato/enterprise-kms-driver-aws driver package with unit and protocol tests — bb35e53cea
- [x] 5.2 Implement @open-mercato/enterprise-kms-driver-gcp driver package with unit and protocol tests — dcff4a4ffc
- [x] 5.3 Implement @open-mercato/enterprise-kms-driver-azure driver package with unit and protocol tests — edc51b07f7

### Phase 6: Packaging Isolation, Live Verification, Docs & Capability Archive

- [x] 6.1 Wire workspace configs, verify stock bundle isolation, and run live Docker/protocol verification — 8614b06f49
- [x] 6.2 Update operator encryption and provider documentation and check template sync — eb95954d2a
- [x] 6.3 Archive verified Deltas into capability specs — 4fda1840ff
