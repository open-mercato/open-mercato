# KMS readiness check before selecting an explicit KMS driver

## TLDR

**Key points:**
- A new read-only command, `yarn mercato entities check-kms-readiness`, tells an operator whether every tenant-sealed value already opens with the Vault key, before they set `OM_KMS_DRIVER=open-mercato/vault`.
- It exits non-zero when any value does not, or when it could not check everything.

**Scope:** the command, its classification and coverage rules, its report, and its tests.

**Out of scope:** re-sealing and every other repair (#11662, merged in #11818); KMS driver behaviour; the dual-key read path and derived-key writes (Phases 1–3 of the [KMS-unavailable policy](implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md), merged); third-party KMS drivers; any UI.

**Prerequisites (all merged on `main`):** #11662 (#11818) and Phase 3 of the KMS-unavailable policy (#11800, #11799, #11803, #11817, #11873). See [Relationship to other work](#relationship-to-other-work).

Tracks #11658. Related: #11662, #11818, #11582, #11616, #11816, #11825, [KMS-unavailable policy](implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md), [pluggable KMS drivers](2026-11-25-pluggable-kms-drivers.md).

## Overview

The audience is an operator moving a deployment from the implicit Vault-plus-fallback profile to an explicitly selected Vault driver. The command is run just before the switch and again after any repair.

> **Market reference:** HashiCorp Vault's `rewrap` workflow and Rails Active Record Encryption's key rotation both separate "which key protects this data" from "re-encrypt it". Adopted: a read-only verification step with a machine-checkable exit code. Rejected: re-encrypting inside the check.

## Problem Statement

In the implicit profile, `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` backed Vault up. Values could be sealed with the key derived from that secret:

- during a Vault outage (before Phase 3);
- for a tenant that had no Vault key: the legacy `FallbackKmsService.getTenantDek` returned the derived key when Vault answered "not found", so none was provisioned.

Phase 3 of the KMS-unavailable policy (merged in #11800, #11799, #11803, #11817) stopped both kinds of write: no new value is sealed with the derived key while Vault is configured, and a tenant without a Vault key gets one on its first encrypted write. Values written before Phase 3 stay on the derived key until they are written again or rotated, and many never are.

An explicitly selected driver never holds the fallback key. After the switch those values fail to decrypt (appearing as ciphertext, hidden/degraded in back-office views since #11816, or blocking edits), and integration credentials have to be re-entered.

Nothing detects this. `entities decrypt-database --check` samples 100 rows per scope (`entities/cli.ts:1324`), walks only active `encryption_maps` rows of one tenant, and accepts any read key, so it cannot say which key opened a value.

## Relationship to other work

| Work | Status | What this spec uses from it |
|------|--------|-----------------------------|
| #11662 / #11818 (repair) | Merged | Re-seals mapped columns, standalone `custom_field_values` (`value_text`, `value_multiline`), `custom_entities_storage`, both integration-credentials layers, `api_keys` session secrets, `agent_orchestrator` web-search secrets in `module_configs`, and `system:` scoped rows (when run with `--include-system`, without `--tenant`/`--org`). Refuses before writing when declared fields have sealed data without active `encryption_maps`, and prints scoped `mercato query_index reindex ... --force` and `mercato search reindex ... --force` commands. |
| KMS-unavailable policy, Phase 3a (#11800) | Merged | `VaultKmsClient.readVault` classifies HTTP 404/401/403/429 responses (`absent`, `bad_route`, `key_deleted`, `denied`, `unavailable`; `kms-driver-vault/src/client.ts:114-125, 373-399`), so a wrong `VAULT_KV_PATH` mount throws `bad_route` instead of looking like "no Vault key". |
| KMS-unavailable policy, Phase 3b–3c (#11799, #11803) | Merged | Strict write resolver (`resolveTenantWriteDek`) creates a missing Vault key on first encrypted write and on real rotation runs; rotation CLIs never skip a derived-sealed value as "already current" and re-seal it under the Vault write key when `TENANT_DATA_ENCRYPTION_OLD_KEY` is the fallback secret (`--old-key` is deprecated and rejected without `--allow-unsafe-old-key`). |
| KMS-unavailable policy, Phase 3d & wrap-up (#11817, #11873) | Merged | `preflight()` runs under a `3 × VAULT_REQUEST_TIMEOUT_MS` overall deadline; the encryption guide (`apps/docs/docs/user-guide/encryption.mdx`) documents the pre-switch sequence where this command will be added. |

Both prerequisites (#11662 and Phase 3) are now merged on `main`. Recommended operator sequence: upgrade to a release with Phase 3 and #11662, run the repair, run this command, switch the driver.

## Proposed Solution

One new command that:

1. reads each tenant's key from Vault strictly and without ever creating one;
2. derives the fallback key for the same tenant;
3. scans every place a tenant-sealed value can live, in full, in batches;
4. tries each key separately on every sealed value and reports the counts;
5. exits `0` only when everything was inspected and everything opens with a Vault key the driver accepts.

### Design decisions

| Decision | Rationale |
|----------|-----------|
| New command, not a `decrypt-database` flag | "Is any ciphertext left" and "can I switch drivers" are different questions. Existing exit-code meaning stays unchanged. Namespace `entities` follows `rotate-encryption-key` and `decrypt-database`. |
| Full scan, no sampling | A sample cannot prove absence, and the switch depends on the answer. |
| Discover tables and columns from the database schema, across every non-system schema | Covers custom fields, session secrets, module config, deactivated maps and the pgvector table in its own schema. A store added later cannot be silently missed. |
| A strict Vault reader, not `createKmsService()` | The implicit service swallows Vault failures and returns the derived key, which would make an outage look like fallback-only data. |
| Vault keys validated with the driver's own rule | A key the driver host would reject must not count as `vault`. |
| Fail closed | Anything not inspected makes the result "not ready". |

### Alternatives considered

| Alternative | Why rejected |
|-------------|-------------|
| Extend `decrypt-database --check` | Mixes two questions and changes an existing command. |
| A hand-written list of stores | Goes stale; each missed store is a false "ready". |
| Report only `encryption_maps`, credentials and sessions | A false "ready" is worse than no tool. |
| Ship before Phase 3 as a diagnostic | The printed repair would not work for tenants without a Vault key, and a later outage could invalidate a `READY`. |

## User Stories

- An operator wants to know whether the driver switch is safe so that no data turns into ciphertext.
- An operator wants counts per tenant and store so that they know what to repair and can confirm the repair.

## Architecture

### Preconditions

| Condition | Behaviour when unmet |
|-----------|----------------------|
| Tenant data encryption enabled (`isTenantDataEncryptionEnabled`) | Abort, non-zero: nothing can be verified |
| `VAULT_ADDR`, `VAULT_TOKEN` set (`VAULT_KV_PATH` optional) | Abort, non-zero |
| The client's `preflight()` passes (reachable, unsealed, token accepted, `read` and `create` allowed on the key path; writes nothing; bounded by a `3 × VAULT_REQUEST_TIMEOUT_MS` overall deadline since #11817) | Abort, non-zero, "unverifiable". Never count values as fallback-only. `preflight()` checks capabilities on a probe path (`00000000-…`), not per tenant; a per-tenant `denied` during the scan also aborts as "unverifiable" |
| Any tenant key read is classified `bad_route` | Abort, non-zero, "unverifiable: the configured mount does not exist" |
| A derived secret resolves | Continue. Values that Vault cannot open are reported as `neither`, with a note that no fallback secret was configured |

The command does not require a particular `OM_KMS_DRIVER` value and never uses the selected driver service. It targets the packaged Vault driver, run with the same Vault address and mount the driver will use. Settings are resolved through the driver registry exactly as the driver would resolve them (see Keys), so quoting, whitespace and path normalization in `VAULT_KV_PATH` match. The report prints the address and the resolved path (never the token), and warns when the implicit profile's raw `VAULT_KV_PATH` (`kms.ts:422`) differs from the driver's normalized one (`kms-driver-vault/src/index.ts:93`).

### Keys

Three additive exports in `packages/shared/src/lib/encryption/` (which already depends on `@open-mercato/kms-driver-vault`; `core` does not):

| Export | Purpose |
|--------|---------|
| `createStrictVaultKeyReader(settings)` | The `@open-mercato/kms-driver-vault` client in `strict` mode with the Phase 3 classification. Returns `{ status: 'ok', key }`, `{ status: 'absent' }`, or `{ status: 'key_deleted' }` (catching `VaultKmsError('key_deleted')` per tenant without opening the breaker or aborting the scan); `denied`, `bad_route`, `unavailable` and invalid responses throw and abort as `unverifiable`. Never writes. |
| `resolveDerivedKeySecret()` | Exports the existing private helper (`kms.ts:321`) implementing the implicit profile's secret precedence: `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, then `TENANT_DATA_ENCRYPTION_KEY`, then the non-production dev default when `ALLOW_DERIVED_KMS_FALLBACK` is on. Returns the secret and which source was used. |
| `resolveKmsDriverSettings(driverId)` | Parses a registered driver's settings from the environment without activating it (no probe, no key reads). Replaces the app-only mapping in `apps/mercato/src/providers/kms.ts:20-26` for this use. |

Plus `isDekKey` from `kms-driver.ts:376` exported unchanged, so the command applies the same canonical-32-byte-base64 rule the driver host applies at `kms-driver.ts:338`. A Vault key that fails it is reported per tenant as "Vault key rejected by the driver"; every value of that tenant counts as `neither`.

The fallback key comes from `createDerivedKeyKmsService(secret)`, with one instance per tenant batch so its 10,000-key-id cap (`kms.ts:689`, `ROTATION_COVERAGE_UNSUPPORTED`) is never reached. The secret is passed already normalized and must not be normalized a second time.

**Write safety, as a structural rule:** the command never constructs `createKmsService()`, `TenantDataEncryptionService` or any service that resolves a write key, never calls a `pin*` or `*WriteDek` helper, and never flushes an EntityManager. Every query is a raw `SELECT`. A unit test asserts the fake Vault receives no `POST`/`PUT` during a full run.

Keys are never printed or logged.

### Classification

| Class | Meaning | Blocks |
|-------|---------|--------|
| `vault` | Opens with the tenant's Vault key, and that key passes `isDekKey` | No |
| `fallback_only` | Opens only with the derived key | Yes |
| `neither` | Sealed shape, opens with neither key | Yes |
| `reindex_needed` | A `fallback_only` or `neither` value in a derived copy: `entity_indexes.doc` or the pgvector table | Yes |

Sealed shape is decided by `isEncryptedPayloadShape` (`aes.ts:118-132`). Every tenant-sealed store uses the same `iv:ct:tag:v1` envelope. Plaintext values are ignored and never tried. Inside JSON the walk recurses through objects and arrays. It also recurses into a decrypted plaintext that is itself JSON or an envelope, so the integration-credentials inner blob (`__om_encrypted_credentials_blob_v1`) is checked even when the outer column already opens with the Vault key.

A tenant with no Vault key (`absent`) or a deleted/destroyed Vault key (`key_deleted`, D73) is reported by name with that status, in addition to its counts. A `key_deleted` tenant does not abort the scan for other tenants: its sealed values are still tested against the derived key (`fallback_only` or `neither`), and the tenant blocks `READY` only when it has blocking sealed values (a crypto-shredded or fully cleared tenant with zero sealed rows does not block `READY`).

### Coverage

**Database.** Every table in every non-system schema of the primary database (all schemas except `pg_catalog`, `information_schema` and `pg_toast*`), discovered once at the start of the run. Within each table: every character-typed column (`text`, `character varying`, `character`, and arrays of these) and every JSON column.

This includes, among others: mapped entity columns, `custom_field_values`, `custom_entities_storage.doc`, `integration_credentials` (both layers, including OAuth grant rows), `api_keys.session_secret_encrypted` (AI and MCP session secrets), the web-search secrets in `module_configs.value_json`, `entity_indexes.doc`, and the pgvector table (`SEARCH_PGVECTOR_SCHEMA`.`SEARCH_PGVECTOR_TABLE`, default `public.vector_search`). For example, `process_instances.subject_title` is an encrypted `varchar(300)`.

The key id comes from the row:

| Row | Key id |
|-----|--------|
| Shared store keyed by entity type (`entity_indexes`, the pgvector table, `custom_entities_storage`, `custom_field_values`) | From the row's entity type: `system:<entityType>` when it is system-scoped, else the row's `tenant_id` |
| Table of a system-scoped entity (from `getSystemScopedEntityIds()`, today only `onboarding:onboarding_request`) | `system:<entityId>`, even when `tenant_id` is set |
| Other row with `tenant_id` | That value |
| Sealed value with no resolvable key id | `neither` |

`customer_user_sessions` has no `tenant_id` and receives no newly sealed values today, though older databases can retain historical sealed `ip_address` / `user_agent` rows (skipped by `rotate-encryption-key` since #11818). Consistent with expired API-key session secrets (A8), expired session rows (`expires_at < now`) are reported on their own line as non-blocking dead data; non-expired rows with sealed values are classified as `neither` and block `READY`.

**Batching.** Keyset batches over a single-column, orderable primary key. A table without one is not scanned and makes the result `INCOMPLETE`, with the table named.

**Tables no loaded module owns.** A non-empty table that is not mapped by a loaded module's entity metadata, not declared by a registered source (below), and not on a short infrastructure allowlist (`mikro_orm_migrations` and the migrations tables of registered packages) makes the result `INCOMPLETE`, with the table named. This is how a disabled module's leftover data is caught, for example `enterprise` turned off while `agent_runs` still references stored artifacts. To clear it, the operator re-enables the module for the check or removes the data.

**Outside the primary database.** Agent run and tool-call artifacts in object storage are sealed with tenant keys (`agent_orchestrator/lib/trace/sealArtifactPayload.ts:32-53`). They are covered by a source the owning module registers in DI; `core` resolves sources softly and never imports `enterprise`.

| Contract | Value |
|----------|-------|
| DI key | `kmsReadinessSource:<moduleId>` (precedent: `databaseUsageRetentionProvider:<moduleId>`) |
| Type | `KmsReadinessSource`, exported from `@open-mercato/shared/lib/encryption/kmsReadiness` |
| Shape | `{ id, ownsTables: string[], derivedCopyTables?: string[], scan(ctx): AsyncIterable<{ keyId, store, class }> }`, where `ctx` gives the classifier and the two key readers, never a write path |
| Discovery | `core` enumerates registrations whose name starts with `kmsReadinessSource:` |

The agent-artifact source reads every reference: `agent_runs.output_artifact_key`, `agent_tool_calls.request_artifact_key` and `response_artifact_key`, `agent_context_bundles.payload_ref`, `agent_run_artifacts.storage_key`, the `contentRequestKey` / `contentResponseKey` attributes in `agent_spans.attributes`, and the guardrail raw-output key. Rules:

- An object deleted by content retention (`lib/trace/contentRetention.ts`; the read route answers 410) is dead data: reported on its own line, not blocking, like expired session secrets.
- Storage that cannot be reached, including storage credentials that cannot be opened, makes the result `INCOMPLETE`.
- The source opens storage credentials with the implicit profile, which is still active when the check runs. Credentials that open only with the derived key are themselves reported as `fallback_only` by the database scan.
- References whose organization no longer exists, so no storage credentials resolve, are reported as "unreachable, organization deleted" with a row count and make the result `INCOMPLETE`.

**Not tenant-sealed, so not checked:** forms (their own master key), backups (age keys), signed cookies, seed files, search token hashes, attachment bytes, Meilisearch documents, webhook delivery logs and audit-log snapshots. Queue and cache payloads were spot-checked only; they are short-lived and are not scanned.

### Warnings, not failures

When `LOOKUP_HASH_PEPPER` is unset, lookup hashes use `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, or else `TENANT_DATA_ENCRYPTION_KEY`, as pepper (`aes.ts:198-221`). The command names the variable in use and warns that removing it after the switch breaks lookups such as sign-in by e-mail, even when every value is Vault-sealed. It warns the same way that checkout and backups read `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, and advises draining any pending background queue jobs before switching `OM_KMS_DRIVER` (queue payloads are not scanned, so fallback-sealed persisted jobs would fail to open after the switch).

### Commands and events

No domain commands, events or undo: the command writes nothing.

## Data Models

No entity, column or migration changes.

## API Contracts

No HTTP routes.

```
yarn mercato entities check-kms-readiness [--tenant <uuid>] [--batch-size <n>]
```

- Without `--tenant`: all tenants plus system-scoped rows, which is what the switch affects. Database access: `tenant-or-maintenance`, as for `decrypt-database`.
- With `--tenant`: only that tenant, for diagnosis and for confirming a repair. It skips system-scoped and tenant-less rows, never prints `READY`, summarises as `PARTIAL` and always exits non-zero, so automation cannot mistake it for readiness.
- `--batch-size`: default 500.
- Exit `0`: a deployment-wide run that is complete with nothing blocking. Exit non-zero otherwise.

Report, one line per tenant and store, with the entity id where a table maps to one:

```
tenant <uuid>  customers:customer_person_profile  customer_people.first_name  vault=1204 fallback_only=3 neither=0
```

Progress is printed per table. The summary states `READY`, `NOT READY`, `INCOMPLETE` or `PARTIAL`, the number of rows scanned, and the stores and tables not inspected, each with its reason. It never prints plaintext, ciphertext or keys.

Remediation printed when blocked. All repairs come from #11662 and Phase 3; the command only names a repair that reaches the row:

| Blocking values | Remediation |
|-----------------|-------------|
| `fallback_only` in tenant-scoped stores #11662 (#11818) re-seals: mapped columns, `custom_entities_storage`, both `integration_credentials` layers, `custom_field_values` (`value_text`, `value_multiline`, `tenant_id IS NOT NULL`), `api_keys.session_secret_encrypted` (`tenant_id IS NOT NULL`), and `module_configs.value_json` (`module_id = 'agent_orchestrator'`, `name = 'web_search'`, `tenant_id IS NOT NULL`) | Run `yarn mercato entities rotate-encryption-key` (or with `--tenant <uuid>`) with `TENANT_DATA_ENCRYPTION_OLD_KEY=<fallback secret>` injected via your secret manager (dry-run first; never pass `--old-key` on argv), then run the check again |
| `fallback_only` in `system:` scoped rows | Run `yarn mercato entities rotate-encryption-key --include-system` (without `--tenant` or `--org`) with `TENANT_DATA_ENCRYPTION_OLD_KEY=<fallback secret>` injected via your secret manager (dry-run first), then run the check again |
| `reindex_needed` | Run `yarn mercato query_index reindex [--tenant <uuid>] --force` and, when vector search is enabled, `yarn mercato search reindex [--tenant <uuid>] --force` (wait for vector jobs to finish); delete index rows whose source record is gone |
| Declared encrypted fields with no active `encryption_maps` row for that tenant and entity | Restore or seed the missing map (for example `yarn mercato entities seed-encryption --tenant <uuid>`) before rerunning `rotate-encryption-key` (which refuses before writing when maps are missing) |
| Rows the repair does not select: unmapped stores outside #11818's scope (e.g. other `module_configs` keys, system-scoped `custom_field_values` without `tenant_id`), active legacy `customer_user_sessions`, unresolvable key id, or an organization that no longer exists | "manual repair required", with table and row count |
| A tenant whose Vault key is `key_deleted` and still has sealed rows | Check the key metadata in Vault (also logged as `VAULT_KEY_DELETED` or `VAULT_KEY_DESTROYED`); restore a soft-deleted version with `vault kv undelete`, or restore a destroyed key from an approved backup / re-enter or remove the affected rows, then run the check again |
| A tenant whose Vault key fails `isDekKey` | Replace the key in Vault, then run the check again |
| `neither` | Not repairable by rotation; restore the key that sealed the value or re-enter it |

Session secrets of expired or soft-deleted API keys (`expires_at < now`, `deleted_at` set) and expired historical `customer_user_sessions` rows (`expires_at < now`) are dead data: reported on their own line and not blocking.

## Internationalization

CLI output is plain English, as for the neighbouring commands. No locale keys.

## UI/UX

None.

## Migration & Backward Compatibility

All changes are additive:

| `BACKWARD_COMPATIBILITY.md` category | Change |
|--------------------------------------|--------|
| 2 Types, 3 Function signatures, 4 Import paths | New `shared` exports: `createStrictVaultKeyReader`, `resolveDerivedKeySecret`, `resolveKmsDriverSettings`, `isDekKey`, type `KmsReadinessSource` (`@open-mercato/shared/lib/encryption/kmsReadiness`) |
| 9 DI Service Names | New key pattern `kmsReadinessSource:<moduleId>`; STABLE once released, to be listed in category 9 |
| 13 CLI Commands | New command `entities check-kms-readiness` |

No existing behaviour changes. Rollback is removing the command and the exports. Document the command in the encryption guide's driver-selection paragraph and add an `UPGRADE_NOTES.md` entry with the operator sequence.

## Implementation Plan

Prerequisites (#11662 / #11818 and Phase 3 of the KMS-unavailable policy) are merged on `main`.

### Phase 1: database check
1. Add the four `shared` exports and the `KmsReadinessSource` type, with unit tests.
2. Add the classifier and the recursive walker, with unit tests.
3. Add schema discovery across schemas, keyset batching, key-id resolution, and the unowned-table rule.
4. Add the command, report, exit codes and preconditions.
5. Add the integration tests, the docs, the `UPGRADE_NOTES.md` entry and the category 9 line in `BACKWARD_COMPATIBILITY.md`.

### Phase 2: agent artifacts in object storage
1. Register the agent-artifact source in `enterprise` (`agent_orchestrator`).

Until Phase 2 ships, a deployment with any artifact reference gets `INCOMPLETE`, because the `agent_orchestrator` tables are not declared by any registered source.

### Testing

Unit: each class; a `varchar` column; a non-`public` pgvector schema; a Vault key that fails `isDekKey`; `key_deleted` per-tenant (blocking when sealed rows remain, non-blocking when 0 sealed rows remain, never aborting other tenants); dead API-key session secrets and expired vs active legacy `customer_user_sessions`; `--tenant` never exits 0; nested JSON and the credentials inner blob; system key ids from the row's entity type; narrow unmapped-store remediation routing (exact #11818 scope vs manual repair); a table without a single-column primary key; an unowned non-empty table; Vault unavailable, `denied` and `bad_route` abort without counting; the fake Vault receives no write request; exit codes.

Integration tests use the containerized Vault setup (`scripts/test-vault-people.mjs`), made configurable for the KV path. They run serially in a dedicated CI job with a fresh environment, not the shared reusable test environment, and use their own fixtures with cleanup in `finally`. No API or UI paths are affected.

| ID | Scenario | Expected |
|----|----------|----------|
| TC-KMS-READY-001 | Freshly seeded tenant, healthy Vault with a tenant key | `READY`, exit 0 |
| TC-KMS-READY-002 | A mapped value, a custom field value, an integration-credentials inner blob and an API-key session secret sealed with the derived key | Reported per tenant and store, exit non-zero |
| TC-KMS-READY-003 | The same values after the #11662 repair | `READY`, exit 0 |
| TC-KMS-READY-004 | Vault unreachable | Non-zero, "unverifiable", no `fallback_only` counts |
| TC-KMS-READY-005 | Wrong `VAULT_KV_PATH` mount | Non-zero, "unverifiable: the configured mount does not exist" |

## Risks & Impact Review

#### False "ready"
- **Scenario:** a sealed value lives somewhere the scan does not look, in a column type it skips, or under a Vault key the driver rejects.
- **Severity:** High
- **Affected area:** any module's data after the switch
- **Mitigation:** schema discovery across all schemas; the unowned-table rule; external stores that cannot be inspected give `INCOMPLETE`; `isDekKey` on every Vault key; the report lists what was not inspected.
- **Residual risk:** a third-party module that seals values outside the primary database without registering a source and whose tables are owned by a loaded module.

#### Writes after the check
- **Scenario:** a value is sealed with the derived key between the check and the switch.
- **Severity:** Low (Phase 3 has shipped)
- **Affected area:** rows written in that window
- **Mitigation:** Phase 3 stops derived-key writes while Vault is configured; the command requires it. Docs still say to run the check immediately before the switch.
- **Residual risk:** a replica still running a pre-Phase-3 build during a rolling deploy.

#### Load on a large database
- **Scenario:** the full scan runs long and adds read load.
- **Severity:** Medium
- **Affected area:** database latency during the run
- **Mitigation:** keyset batches, no long transaction, one key derivation per tenant, progress output per table. The command is read-only and safe to interrupt and rerun.
- **Residual risk:** duration is unmeasured; measure on a large dataset during implementation.

#### Cross-tenant exposure
- **Scenario:** the report or a log leaks another tenant's data.
- **Severity:** Medium
- **Affected area:** operator console
- **Mitigation:** counts and identifiers only; the key id always comes from the row being read.
- **Residual risk:** tenant ids are visible to whoever may run a deployment-wide maintenance command.

#### Wrong diagnosis on misconfiguration
- **Scenario:** the operator runs the check with a different Vault mount or token than the driver will use.
- **Severity:** Medium
- **Affected area:** readiness result
- **Mitigation:** settings come from the driver's own resolver; `bad_route` and `denied` abort; the report prints the resolved address and path and warns about a raw/normalized path mismatch.
- **Residual risk:** a path pointing at another real mount that holds keys cannot be detected; the values then show as `neither`, which fails closed.

#### User text shaped like an envelope
- **Scenario:** plaintext matches the envelope shape and is counted as `neither`, so the check never passes.
- **Severity:** Low
- **Affected area:** readiness result
- **Mitigation:** the shape check validates IV and tag byte lengths (its base64 decoding is lenient); the report names the store.
- **Residual risk:** needs a manual fix of that value.

## Resolved assumptions

Command shape, coverage and full scan were decided by the task owner. A1 and A10 were confirmed on 2026-12-05; A2–A9 and A11–A14 were confirmed by the owner on 2026-12-07.

| # | Question | Decision | Why |
|---|----------|----------|-----|
| A1 | Order relative to #11662 and the KMS-unavailable policy | After #11662 and Phase 3 (owner, 2026-12-05; both now merged) | The printed repair must work, and `READY` must not go stale at the next outage. |
| A2 | Do values that open with neither key block? | Yes (owner, 2026-12-07) | Fail closed. |
| A3 | One spec or a split for outside-database sources | One spec, two phases (owner, 2026-12-07) | Phase 1 is safe alone because it reports `INCOMPLETE`. |
| A4 | How to cover "every store" | Schema discovery, the unowned-table rule, registered sources (owner, 2026-12-07) | A hand list goes stale. |
| A5 | Which drivers | Packaged Vault driver only (owner, 2026-12-07) | The only target of the issue. |
| A6 | Default tenant scope | All tenants (owner, 2026-12-07) | The driver switch is deployment-wide. |
| A7 | `reindex_needed` blocks | Yes (owner, 2026-12-07) | Stale index copies read as ciphertext too. |
| A8 | Do expired or deleted session secrets, expired legacy customer sessions, and retention-deleted artifacts block? | No, reported only (owner, 2026-12-07) | Nothing reads them again. |
| A9 | Can a `--tenant` run exit 0? | No (owner, 2026-12-07) | It does not establish readiness. |
| A10 | Who repairs custom field values, the vector index and system-scoped rows | #11662 (owner, 2026-12-05; merged in #11818) | Every blocking class needs a working repair. |
| A11 | How to handle `key_deleted` (D73, #11800) | Per-tenant, never aborts scan; blocks `READY` only if the tenant still has sealed rows (owner, 2026-12-07) | Supports crypto-shredding without hiding real unreadable rows; fail-closed for remaining data. |
| A12 | Separate `soft_deleted` vs `destroyed` error codes for `key_deleted`? | No — shared remediation text; keep `@open-mercato/kms-driver-vault` error contract unchanged (owner, 2026-12-07) | Minimizes code/BC surface; Vault client logs already distinguish `VAULT_KEY_DELETED` vs `VAULT_KEY_DESTROYED`. |
| A13 | Unmapped stores outside #11818's exact rotation scope | Route to "manual repair required" instead of naming `rotate-encryption-key` (owner, 2026-12-07) | The command must never recommend a repair that cannot reach the row. |
| A14 | Queue payloads (ahead of #11360) | Do not scan; print a one-line operational warning to drain pending queue jobs before switching `OM_KMS_DRIVER` (owner, 2026-12-07) | Ephemeral queue jobs do not warrant a scan, but draining avoids stuck fallback-sealed jobs after cutover. |

## Final Compliance Report — 2026-12-07

### AGENTS.md files reviewed
Root, `.ai/specs/AGENTS.md`, `packages/core/AGENTS.md`, `BACKWARD_COMPATIBILITY.md`.

### Compliance matrix

| Rule source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root | No cross-tenant exposure | Compliant | Counts only; key per row |
| root | Never bypass encryption helpers | Compliant | Uses the existing AES helpers, KMS clients and `isDekKey` |
| root | No direct ORM relations between modules | Compliant | None added; the scan is read-only SQL |
| root | Backward compatibility | Compliant | Additive; categories 2, 3, 4, 9, 13 listed; `kms-driver-vault` error contract unchanged |
| root | Integration coverage listed | Compliant | TC-KMS-READY-001–005 |
| core | Optional peers resolved softly | Compliant | `kmsReadinessSource:<moduleId>`; no `enterprise` import |
| core | `findWithDecryption` for encrypted reads | N/A | The check must see raw stored values |
| lessons | Security registries fail closed | Compliant | Unowned tables, unreadable stores, active sealed legacy sessions, `key_deleted` tenants with sealed rows, and unverifiable Vault give non-zero |

### Internal consistency
Data models, API contracts, dependencies and risks agree; no cache, UI or domain-command surface.

### Verdict
Compliant. Both prerequisites (#11662 / #11818 and Phase 3 of the KMS-unavailable policy) are merged on `main`, and all assumptions (A1–A14) are confirmed. Ready for review and implementation.

## Changelog

### 2026-12-07
- Synced with merged KMS Phase 3 (#11800, #11799, #11803, #11817, #11873), #11662 (#11818), #11816 and #11825:
  - Updated broken relative links to `implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md`.
  - Marked #11662 and Phase 3 prerequisites as merged on `main` and updated past-tense descriptions.
  - Renamed error code literal `bad-route` → `bad_route` (D61, #11800).
  - Updated remediation commands to use `TENANT_DATA_ENCRYPTION_OLD_KEY` (instead of deprecated `--old-key`), `--include-system` for `system:` scoped rows, exact `query_index reindex --force` / `search reindex --force` commands, and missing-map restoration matching #11818.
  - Updated shifted code line references (`entities/cli.ts:1324`, `kms-driver-vault/src/client.ts:114-125, 373-399`, `kms.ts:321, 422, 689`), back-office unreadable-value wording (#11816), and `preflight()` deadline note (#11817).
- Recorded owner-confirmed decisions (A2–A9, A11–A14):
  - `key_deleted` (D73) handled per-tenant without aborting the deployment scan, blocking `READY` only when sealed rows remain, with shared remediation text (no change to `@open-mercato/kms-driver-vault` error contract).
  - Expired legacy `customer_user_sessions` rows treated as non-blocking dead data; active sealed rows block as `neither`.
  - Narrowed unmapped-store `rotate-encryption-key` remediation strictly to #11818's three stores; other unmapped rows route to "manual repair required".
  - Added operational warning to drain pending queue jobs before switching `OM_KMS_DRIVER`.

### 2026-12-05
- Initial specification.
- Review: added character-typed columns, `preflight()` precondition, driver-identical settings parsing, data-driven outside-store detection, per-class remediation, `--tenant` as partial.
- Pre-implementation audit, revised:
  - Vault keys are validated with the driver's `isDekKey`.
  - The pgvector table is in the primary database, so it moves to Phase 1. Discovery covers every non-system schema, and pgvector values count as `reindex_needed`.
  - Every remediation now comes from #11662, which is extended to custom field values, the vector index and system-scoped rows.
  - Added the unowned-table rule, so data left by a disabled module gives `INCOMPLETE`.
  - Widened "manual repair" to rows without an `encryption_maps` row.
  - Three named `shared` exports; avoid the derived-key cap; a structural write-safety rule.
  - Named the DI source contract and listed the BC categories.
  - Agent-artifact references, retention and deleted organizations specified.
  - Removed the `customer_user_sessions` key-id rule (no sealed values there).
  - Key id taken per row from the entity type in shared stores.
  - `bad-route` and `denied` abort.
  - Added the Vault integration test setup and TC-KMS-READY-005.
  - Added the dependency on Phase 3 of the KMS-unavailable policy (A1, A10 confirmed by the owner).
