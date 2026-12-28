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
| #11662 / #11818 (repair) | Merged (1-line follow-up needed at `entities/cli.ts:852`) | Re-seals mapped columns, standalone `custom_field_values` (`value_text`, `value_multiline`), `custom_entities_storage` (for rows with `tenant_id IS NOT NULL` and active `custom_field_defs`), both integration-credentials layers, `api_keys` session secrets, `agent_orchestrator` web-search secrets in `module_configs` (`value_json.adapterOptions[adapterId][name]`), and `system:` scoped rows (when run with `--include-system`, without `--tenant`/`--org`). Refuses before writing when declared fields have sealed data without active `encryption_maps`, and prints scoped `mercato query_index reindex ... --force` and `mercato search reindex ... --force` commands. **Follow-up bug (Step 0):** `rotateUnmappedStores` (`packages/core/src/modules/entities/cli.ts:852`) currently calls read-only `getWriteDek(id)` instead of `requireWriteDek(id)` on non-dry-run, which aborts on tenants with no Vault key yet; must be fixed before or as Step 0 of Phase 1. |
| KMS-unavailable policy, Phase 3a (#11800) | Merged | `VaultKmsClient.readVault` classifies HTTP 404/401/403/429 responses (`absent`, `bad_route`, `key_deleted`, `denied`, `unavailable`; `kms-driver-vault/src/client.ts:114-125, 375-429`), so a wrong `VAULT_KV_PATH` mount throws `bad_route` instead of looking like "no Vault key". |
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
| `open-mercato/vault` registered in `src/providers/kms.ts` | Abort, non-zero, with remediation instructions to register the Vault driver in `apps/<app>/src/providers/kms.ts` and run `yarn generate` |
| `VAULT_ADDR`, `VAULT_TOKEN` set (`VAULT_KV_PATH` optional) | Abort, non-zero |
| The client's `preflight()` passes (reachable, unsealed, token accepted, `read` and `create` allowed on the key path; writes nothing; bounded by a `3 × VAULT_REQUEST_TIMEOUT_MS` overall deadline since #11817) | Abort, non-zero, "unverifiable". Never count values as fallback-only. `preflight()` checks capabilities on a probe path (`00000000-…`), not per tenant; a per-tenant `denied` during the scan also aborts as "unverifiable" |
| Any tenant key read is classified `bad_route` | Abort, non-zero, "unverifiable: the configured mount does not exist" |
| A derived secret resolves | Continue. Values that Vault cannot open are reported as `neither`, with a note that no fallback secret was configured |

The command does not require a particular `OM_KMS_DRIVER` value and never uses the selected driver service. In CLI bootstrap (`packages/shared/src/lib/bootstrap/dynamicLoader.ts`), `bootstrapFromAppRoot` registers `setKmsDriverManifestLoader(...)` unconditionally (lazy, matching `apps/mercato/src/bootstrap-common.ts:44`) so `resolveKmsDriverSettings('open-mercato/vault')` works when `OM_KMS_DRIVER` is unset, and skips eager `prepareKmsDriver()` / `createKmsService()` for `entities check-kms-readiness` so an already-set `OM_KMS_DRIVER` cannot crash bootstrap before the command reports `unverifiable`. It targets the packaged Vault driver, run with the same Vault address and mount the driver will use. Settings are resolved through the app's driver registration (`apps/mercato/src/providers/kms.ts:20-26`, loaded via `.mercato/generated/kms-drivers.generated.ts`) exactly as the driver would resolve them (see Keys), so quoting, whitespace and path normalization in `VAULT_KV_PATH` match. The report prints the address and the resolved path (never the token), and warns when the implicit profile's effective post-default, slash-trimmed `VAULT_KV_PATH` (`kms.ts:422`, defaulted to `'secret/data'`) differs from the driver's slash-trimmed `settings.mountPath` (`kms-driver-vault/src/index.ts:93`).

### Keys

Four additive exports in `packages/shared/src/lib/encryption/` (which already depends on `@open-mercato/kms-driver-vault`; `core` does not), plus an explicit `"./lib/encryption/kmsReadiness"` subpath entry in `packages/shared/package.json` `"exports"` (never relying on wildcard exports):

| Export | Purpose |
|--------|---------|
| `createStrictVaultKeyReader(settings)` | Wraps `@open-mercato/kms-driver-vault`'s `VaultKmsClient` in `strict` mode with the Phase 3 classification. Exposes `preflight(signal?)`, `close()`, `readKey(tenantId)` returning `{ status: 'ok', key }`, `{ status: 'absent' }`, or `{ status: 'key_deleted' }` (catching `VaultKmsError('key_deleted')` per tenant without opening the breaker or aborting the scan), and a typed error/code guard (`bad_route`, `denied`, `unavailable`, `invalid_response`, `misconfigured`) so `core` never imports `@open-mercato/kms-driver-vault`. Caches per-tenant `ok`/`absent`/`key_deleted` outcomes for the duration of the scan (bypassing `VaultKmsClient.missing`'s 30s `recoveryCooldownMs`). Never writes. |
| `resolveDerivedKeySecret()` | Exports the existing private helper (`kms.ts:321`) implementing the implicit profile's secret precedence: `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, then `TENANT_DATA_ENCRYPTION_KEY`, then the non-production dev default when `ALLOW_DERIVED_KMS_FALLBACK` is on. Returns the secret and which source was used. |
| `resolveKmsDriverSettings(driverId)` | Invokes the registered driver's `settings()` callback from the app manifest (`apps/mercato/src/providers/kms.ts:20-26` via `.mercato/generated/kms-drivers.generated.ts`) and parses the result with `definition.settingsSchema.safeParse(...)` without activating or probing. |
| `createDerivedKeyReader(secret, opts?)` (or additive `{ alreadyNormalized?: boolean }` on `createDerivedKeyKmsService`) | Derives fallback keys without re-running `normalizeEnv(secret)` a second time (existing single-arg `createDerivedKeyKmsService(secret)` at `kms.ts:683` keeps its current normalization for backward compatibility). Wraps `DerivedKmsService` directly (whose bounded 1,000-entry TTL memo at `kms.ts:349-354` avoids `createDerivedKeyKmsService`'s 10,000-key throw cap at `kms.ts:689`). |

Plus `isDekKey` from `kms-driver.ts:376` exported unchanged, so the command applies the same canonical-32-byte-base64 rule the driver host applies at `kms-driver.ts:338`. A Vault key that fails it is reported per tenant as "Vault key rejected by the driver"; every value of that tenant counts as `neither`.

**Write safety, as a structural rule:** the command (including Phase 2 sources) never constructs `createKmsService()`, `TenantDataEncryptionService` or any service that resolves a write key, never calls a `pin*` or `*WriteDek` helper, and never flushes an EntityManager. Every query is a raw `SELECT`. A unit test asserts the fake Vault receives zero `POST`/`PUT`/`PATCH`/`DELETE` requests against any key/KV path during a full run (allowing only `preflight()`'s read-only capability check `POST /v1/sys/capabilities-self` at `kms-driver-vault/src/client.ts:678-682`).

Keys are never printed or logged.

### Classification

| Class | Meaning | Blocks |
|-------|---------|--------|
| `vault` | Opens with the tenant's Vault key, and that key passes `isDekKey` | No |
| `fallback_only` | Opens only with the derived key | Yes |
| `neither` | Sealed shape, opens with neither key | Yes |
| `reindex_needed` | A `fallback_only` or `neither` value in a derived copy: `entity_indexes.doc` or the pgvector table | Yes |

Sealed shape is decided by `looksLikeEncryptedPayload(v) && isEncryptedPayloadShape(v)` (`aes.ts:55-65, 118-132`): combining strict base64 character/length checks with decoded IV (12-byte) and tag (16-byte) byte-length checks matches every server-emitted `iv:ct:tag:v1` envelope while preventing lenient-base64 false positives on benign colon-delimited text ending in `:v1`. Plaintext values are ignored and never tried. Inside JSON the walk recurses through objects and arrays. It also recurses into a decrypted plaintext that is itself JSON or an envelope, so the integration-credentials inner blob (`__om_encrypted_credentials_blob_v1`) is checked even when the outer column already opens with the Vault key.

A tenant with no Vault key (`absent`) or a deleted/destroyed Vault key (`key_deleted`, D73) is reported by name with that status, in addition to its counts. A `key_deleted` tenant does not abort the scan for other tenants: its sealed values are still tested against the derived key (`fallback_only` or `neither`), and the tenant blocks `READY` only when it has blocking sealed values (a crypto-shredded or fully cleared tenant with zero sealed rows does not block `READY`).

### Coverage

**Database.** Every base table (`relkind = 'r'`) in every non-system, non-temporary schema of the primary database (all schemas except `pg_catalog`, `information_schema`, `pg_toast*`, and `pg_temp*`), discovered once at the start of the run via `pg_catalog` (fail-closed on privilege gaps, unlike `information_schema` which silently hides inaccessible tables). Within each table: every character-typed column (`text`, `character varying`, `character` / `bpchar` with defensive `trimEnd()`, and character arrays matched by `udt_name IN ('_text', '_varchar', '_bpchar')`) and every JSON column (`json`, `jsonb`).

This includes, among others: mapped entity columns (including `audit_logs` action/access logs, `forms:form_invitation`, `webhooks`/`webhook_ingestions`, and `attachments` extractions/sections), `custom_field_values`, `custom_entities_storage.doc`, `integration_credentials` (both layers, including OAuth grant rows), `api_keys.session_secret_encrypted` (AI and MCP session secrets), the web-search secrets in `module_configs.value_json`, `entity_indexes.doc`, and the pgvector table (`SEARCH_PGVECTOR_SCHEMA`.`SEARCH_PGVECTOR_TABLE`, default `public.vector_search`). For example, `process_instances.subject_title` is an encrypted `varchar(300)`.

The key id comes from the row:

| Row | Key id |
|-----|--------|
| `entity_indexes.doc` | Base entity fields use `system:<entity_type>` when `entity_type` is system-scoped, else `row.tenant_id`; `cf:*` / `cf_*` custom-field entries inside `doc` always use `row.tenant_id` (`indexDoc.ts:22, 48, 91-116`) |
| `vector_search` (entity type in `entity_id`), `custom_field_values` (entity type in `entity_id`), `custom_entities_storage` (entity type in `entity_type`) | Always `row.tenant_id` (runtime sealing never uses `system:<entityType>` on these stores) |
| Table of a system-scoped entity (from `getSystemScopedEntityIds()`, today only `onboarding:onboarding_request`) | `system:<entityId>`, even when `tenant_id` is set |
| Other row with `tenant_id` | That value |
| Sealed value with no resolvable key id | `neither` |

`customer_user_sessions` has no `tenant_id` and receives no newly sealed values today, though older databases can retain historical sealed `ip_address` / `user_agent` rows (skipped by `rotate-encryption-key` since #11818). Consistent with expired/deleted API-key session secrets (A8), expired (`expires_at < now`) or soft-deleted (`deleted_at IS NOT NULL`) session rows are reported on their own line as non-blocking dead data; active non-expired rows with sealed values are classified as `neither` and block `READY`.

**Batching.** Keyset batches over a single-column, orderable primary key. A table without one is not scanned and makes the result `INCOMPLETE`, with the table named.

**Tables no loaded module owns.** A non-empty table that is not owned by a loaded module — neither mapped by a loaded module's MikroORM entity metadata, nor listed in a loaded module's `DatabaseModuleDeclarations.storageTables` (exposed via a new read-only getter on `packages/shared/src/lib/db/declarations.ts`, covering `vector_search`, the 5 legacy `catalog_*` tables in `catalog/database.ts:29-39`, and `feature_toggle_audit_logs` declared in `feature_toggles/database.ts`), nor declared by a registered source (below), nor on the loaded-module migrations allowlist (`mikro_orm_migrations`, `mikro_orm_migrations_<sanitizedModId>` for loaded modules only, and the configured `vector_search_migrations` table when `search` is loaded) — makes the result `INCOMPLETE`, with the table named. Owned `storageTables` (other than migration ledgers) are still scanned for character/JSON columns. This catches a disabled module's leftover data or migration tables (for example `enterprise` turned off while `agent_runs` still exists). To clear it, the operator re-enables the module for the check or removes the data. In `--tenant` mode (which runs under the tenant DB role and always exits non-zero as `PARTIAL`), deployment-wide unowned-table probing is skipped.

**Outside the primary database.** Agent run and tool-call artifacts in object storage are sealed with tenant keys (`agent_orchestrator/lib/trace/sealArtifactPayload.ts:31-54`). They are covered by a source the owning module registers in DI; `core` resolves sources softly and never imports `enterprise`.

| Contract | Value |
|----------|-------|
| DI key | `kmsReadinessSource:<moduleId>` (precedent: `databaseUsageRetentionProvider:<moduleId>`, process-container safe via `defineProcessDiRegistrar`) |
| Type | `KmsReadinessSource`, exported from `@open-mercato/shared/lib/encryption/kmsReadiness` (with explicit `package.json` `"exports"` entry) |
| Shape | `{ id, ownsTables: string[], derivedCopyTables?: string[], scan(ctx): AsyncIterable<{ keyId, store, class }> }`, where `ctx` gives the classifier, the two read-only key readers, and raw SQL access, never a write path |
| Discovery | `core` enumerates `container.registrations` keys starting with `kmsReadinessSource:`, resolving each via `tryResolve` and skipping `undefined`/`null` (from `applyDiOverridesToContainer` disablement) |

Because all six `agent_orchestrator` artifact tables are mapped by MikroORM entity metadata when `enterprise` is loaded, the unowned-table rule alone would NOT catch off-DB artifacts before Phase 2 ships. Therefore **Phase 1** ships a minimal fail-closed `kmsReadinessSource:agent_orchestrator` stub in `enterprise` that checks `EXISTS` across the artifact reference columns/paths below and emits `INCOMPLETE` ("Phase 2 agent artifact inspection not yet implemented") whenever any non-null artifact reference exists. **Phase 2** replaces the stub with full S3 artifact inspection.

The Phase 2 agent-artifact source reads every reference:
- `agent_runs.output_artifact_key` (wrapper field `output`)
- `agent_tool_calls.request_artifact_key` (`request_summary`) and `response_artifact_key` (`response_summary`)
- `agent_context_bundles.payload_ref` (`input`)
- `agent_run_artifacts.storage_key` (`caption`, plaintext is base64-encoded binary up to `OM_AGENT_ARTIFACT_MAX_BYTES`, default 25 MiB → ~33 MiB JSON)
- `agent_spans.attributes->>'om.content.request.key'` (`input`) and `agent_spans.attributes->>'om.content.response.key'` (`output`) — note the persisted JSONB keys, not the TypeScript property names `contentRequestKey`/`contentResponseKey` (`genAiAttributes.ts:69, 72`)
- the guardrail raw-output key from `agent_guardrail_checks.evidence->'rawOutput'->>'key'` (`lib/guardrails/integrity/summary.ts:69-74`) and `agent_spans.attributes->>'om.integrity.raw_output_key'` on `run.manifest` spans (`lib/trace/runManifest.ts:114, 225`), deduplicated by `(tenantId, organizationId, key)` (wrapper field `output`).

Phase 2 rules:
- **Payload wrapper:** Each S3 object is a UTF-8 JSON wrapper `{"<field>": "<iv>:<ct>:<tag>:v1"}` (`sealArtifactPayload.ts:31-54`), not a bare envelope. `JSON.parse` the object, classify `wrapper[ref.field]` (without recursively JSON-walking decrypted binary file bytes), and treat non-JSON, missing-field, or corrupt objects as `INCOMPLETE`.
- **Content retention & 404s:** Content retention (`lib/trace/contentRetention.ts:3-5, 195-222`) applies **only** to the 2 content families (`agent_spans` `om.content.*` and `agent_context_bundles.payload_ref`) and leaves DB rows untouched. For those 2 families, classify keys where `isTraceContentKeyExpired(key, policy.retentionDays)` (`lib/trace/contentArtifactAccess.ts:31-44`) is true as non-blocking dead data up front (no S3 GET needed). For non-expired content keys returning S3 `404`/`NoSuchKey`, and for **all 5 non-content families** returning S3 `404`/`NoSuchKey`, fail closed as `INCOMPLETE` (missing object — never mask a misconfigured bucket/prefix as retention-deleted). Soft-deleted `agent_runs` and `agent_run_artifacts` (`deleted_at IS NOT NULL`) are reported as non-blocking dead data (consistent with A8).
- **Storage credentials & write-safety:** To preserve the structural write-safety rule and `OM_KMS_DRIVER` independence, the source never resolves DI `storageService` or `integrationCredentialsService` (which construct `tenantEncryptionService` and `createKmsService()`). Instead, it reads `integration_credentials` (`integration_id = 'storage_s3'`, with bundle fallthrough) via raw SQL, unwraps both encryption layers using `ctx`'s read-only Vault + derived key readers, and instantiates `S3StorageDriver` directly for read-only `GetObject`. Credentials that open only with the derived key are themselves reported as `fallback_only` by the database scan; storage that cannot be reached or credentials that cannot be opened make the result `INCOMPLETE`.
- **Deleted organizations vs missing credentials:** Because `directory.organizations.delete` only sets `organizations.deleted_at` and does not delete `integration_credentials`, the source checks `organizations` existence/`deleted_at` explicitly before reporting `"unreachable, organization deleted"` vs `"storage credentials not configured"` (both make the result `INCOMPLETE` with a row count).

**Not tenant-sealed, so not checked:** forms submission revisions/attachments/PDFs (their own master key — note `forms:form_invitation` IS tenant-sealed and covered by the DB scan), backups (`age` keys) and `data_exit` encrypted export archives, signed cookies, seed files, search token hashes, attachment file bytes (note `attachments` extraction/section DB tables ARE tenant-sealed and covered by the DB scan), Meilisearch documents, and `webhook_deliveries` (note `webhooks` and `webhook_ingestions` ARE tenant-sealed and covered by the DB scan; `audit_logs` action/access log snapshots ARE also tenant-sealed and covered by the DB scan). Queue and cache payloads were spot-checked only; they are short-lived and are not scanned.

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
| `fallback_only` in tenant-scoped stores #11662 (#11818) re-seals: mapped columns, `custom_entities_storage` (`tenant_id IS NOT NULL` and active `custom_field_defs`), both `integration_credentials` layers, `custom_field_values` (`value_text`, `value_multiline`, `tenant_id IS NOT NULL`), `api_keys.session_secret_encrypted` (`tenant_id IS NOT NULL`), and `module_configs.value_json` (`module_id = 'agent_orchestrator'`, `name = 'web_search'`, `value_json.adapterOptions[adapterId][name]`, `tenant_id IS NOT NULL`) | Run `yarn mercato entities rotate-encryption-key` (or with `--tenant <uuid>`) with `TENANT_DATA_ENCRYPTION_OLD_KEY=<fallback secret>` injected via your secret manager (dry-run first; never pass `--old-key` on argv; OSS deployments without `rotationProtectionService` also pass `--acknowledge-unprotected-key-rotation`), then run the check again |
| `fallback_only` in `system:` scoped rows | Run `yarn mercato entities rotate-encryption-key --include-system` (without `--tenant` or `--org`) with `TENANT_DATA_ENCRYPTION_OLD_KEY=<fallback secret>` injected via your secret manager (dry-run first), then run the check again |
| `reindex_needed` | Run `yarn mercato query_index reindex [--tenant <uuid>] --force` and, when vector search is enabled, `yarn mercato search reindex [--tenant <uuid>] --force` (wait for vector jobs to finish); delete index rows whose source record is gone |
| Declared encrypted fields with no active `encryption_maps` row for that tenant and entity | Restore or seed the missing map (for example `yarn mercato entities seed-encryption --tenant <uuid>`) before rerunning `rotate-encryption-key` (which refuses before writing when maps are missing) |
| Rows the repair does not select: unmapped stores outside #11818's scope (e.g. other `module_configs` keys, system-scoped `custom_field_values` without `tenant_id`, `custom_entities_storage` rows with null `tenant_id` or deleted `custom_field_defs`), active legacy `customer_user_sessions`, unresolvable key id, or an organization that no longer exists | "manual repair required", with table and row count |
| `fallback_only` in Phase 2 S3 agent artifacts (`agent_orchestrator`) | "manual repair required" (`#11818` does not re-seal S3 objects; for the 2 content-retention families — `agent_spans` `om.content.*` and `agent_context_bundles.payload_ref` — waiting for content-retention expiry is an alternative) |
| A tenant whose Vault key is `key_deleted` and still has sealed rows | Check the key metadata in Vault (also logged as `VAULT_KEY_DELETED` or `VAULT_KEY_DESTROYED`); restore a soft-deleted version with `vault kv undelete`, or restore a destroyed key from an approved backup / re-enter or remove the affected rows, then run the check again |
| A tenant whose Vault key fails `isDekKey` | Replace the key in Vault, then run the check again |
| `neither` | Not repairable by rotation; restore the key that sealed the value or re-enter it |

Session secrets of expired or soft-deleted API keys (`expires_at < now`, `deleted_at` set), expired or soft-deleted historical `customer_user_sessions` rows (`expires_at < now`, `deleted_at` set), expired trace-content artifacts, and soft-deleted `agent_runs` / `agent_run_artifacts` are dead data: reported on their own line and not blocking.

## Internationalization

CLI output is plain English, as for the neighbouring commands. No locale keys.

## UI/UX

None.

## Migration & Backward Compatibility

All changes are additive:

| `BACKWARD_COMPATIBILITY.md` category | Change |
|--------------------------------------|--------|
| 2 Types, 3 Function signatures, 4 Import paths | New `shared` exports: `createStrictVaultKeyReader`, `resolveDerivedKeySecret`, `resolveKmsDriverSettings`, `isDekKey`, `createDerivedKeyReader` (or additive `{ alreadyNormalized?: boolean }` on `createDerivedKeyKmsService`, preserving single-arg behavior), read-only `DatabaseModuleDeclarations` getter, and type `KmsReadinessSource` at `@open-mercato/shared/lib/encryption/kmsReadiness` (with explicit `"./lib/encryption/kmsReadiness"` entry in `packages/shared/package.json` `"exports"` and resolution test) |
| 9 DI Service Names | New key pattern `kmsReadinessSource:<moduleId>`; STABLE once released, to be listed in category 9 |
| 13 CLI Commands | New command `entities check-kms-readiness` |

No existing behaviour changes. Rollback is removing the command and the exports. Document the command in the encryption guide's driver-selection paragraph and add an `UPGRADE_NOTES.md` entry with the operator sequence.

## Implementation Plan

Prerequisites (#11662 / #11818 and Phase 3 of the KMS-unavailable policy) are merged on `main`, with one small follow-up fix in `#11818` (`entities/cli.ts:852`) listed as Step 0 below.

Phases 1 and 2 are designed to ship as **two separate PRs** (or together if preferred): Phase 1 is independently mergeable and safe in production because its minimal `enterprise` stub fails closed (`INCOMPLETE`) whenever any agent artifact reference exists.

### Phase 1: database check + Enterprise fail-closed stub (PR 1)
0. Fix `packages/core/src/modules/entities/cli.ts:852` (`rotateUnmappedStores` `targetKey` callback): use `requireWriteDek(id)` when `!dryRun` (matching mapped entities at `:1025`), with a regression test for a no-Vault-key tenant.
1. Add the `shared` exports (`createStrictVaultKeyReader` with `preflight()`/`close()`/typed error guard, `resolveDerivedKeySecret`, `resolveKmsDriverSettings`, `isDekKey`, non-double-normalizing derived-key reader, `KmsReadinessSource`, explicit `"./lib/encryption/kmsReadiness"` entry in `packages/shared/package.json` `"exports"`, and read-only `DatabaseModuleDeclarations` getter), register `setKmsDriverManifestLoader(...)` unconditionally in `bootstrapFromAppRoot`, and skip eager `prepareKmsDriver()` for `entities check-kms-readiness`, with unit tests.
2. Add the classifier (`looksLikeEncryptedPayload && isEncryptedPayloadShape`) and recursive walker, with unit tests.
3. Add `pg_catalog` schema discovery across non-system/non-temp base tables, keyset batching, exact shared-store key-id resolution, owned `storageTables` + per-module migrations allowlist (`feature_toggle_audit_logs` declared in `feature_toggles/database.ts`), and the unowned-table rule.
4. Add the command, report, exit codes, preconditions (including `src/providers/kms.ts` registration check), and the minimal Phase-1 fail-closed `kmsReadinessSource:agent_orchestrator` stub in `enterprise`.
5. Make `scripts/test-vault-people.mjs` configurable for `OM_KMS_DRIVER`, `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, and `VAULT_KV_PATH`, add integration tests `TC-KMS-READY-001`–`005` plus a dedicated Vault CI job in `.github/workflows/ci.yml`, and update the encryption guide, `UPGRADE_NOTES.md`, and category 9 in `BACKWARD_COMPATIBILITY.md`.

### Phase 2: agent artifacts in object storage (PR 2)
1. Replace the Phase-1 stub with the full `kmsReadinessSource:agent_orchestrator` source in `enterprise` (all 7 artifact families, JSON wrapper parsing, `isTraceContentKeyExpired` for the 2 content families + fail-closed 404s on the other 5, raw-SQL `storage_s3` credential unwrapping via `ctx`'s read-only readers + direct `S3StorageDriver`, explicit `organizations.deleted_at` check, and unit tests).

### Testing

Unit: each class; `looksLikeEncryptedPayload && isEncryptedPayloadShape` rejecting benign colon text ending in `:v1`; a `varchar` column and `text[]` array column; a non-`public` pgvector schema; `entity_indexes.doc` `cf:*` vs base-field key ids and `vector_search`/`custom_field_values`/`custom_entities_storage` tenant key ids; secret with inner quotes/whitespace not double-normalized; `DatabaseModuleDeclarations.storageTables` + per-module `mikro_orm_migrations_<mod>` owned vs disabled module flagged `INCOMPLETE`; Phase-1 `enterprise` stub returning `INCOMPLETE` when any artifact ref exists; a Vault key that fails `isDekKey`; `key_deleted` per-tenant (blocking when sealed rows remain, non-blocking when 0 sealed rows remain, never aborting other tenants); dead API-key session secrets and expired/soft-deleted legacy `customer_user_sessions`; `--tenant` never exits 0; nested JSON and the credentials inner blob; narrow unmapped-store remediation routing (exact #11818 scope vs manual repair); a table without a single-column primary key; an unowned non-empty table; missing `open-mercato/vault` registration in `src/providers/kms.ts`; Vault unavailable, `denied` and `bad_route` abort without counting; fake Vault receives zero `POST`/`PUT`/`PATCH`/`DELETE` requests against key/KV paths (allowing `POST /v1/sys/capabilities-self`); `@open-mercato/shared/lib/encryption/kmsReadiness` subpath export resolution; exit codes.

Integration tests use the containerized Vault setup (`scripts/test-vault-people.mjs`), made configurable for `OM_KMS_DRIVER` (unset for implicit-profile seeding/repair), `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, and `VAULT_KV_PATH`. They run serially in a new dedicated Vault CI job in `.github/workflows/ci.yml` with a fresh environment, not the shared reusable test environment, and use their own fixtures with cleanup in `finally`. No API or UI paths are affected.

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
- **Mitigation:** the shape check combines strict base64 character/length checks (`looksLikeEncryptedPayload`) with decoded IV (12-byte) and tag (16-byte) byte-length checks (`isEncryptedPayloadShape`); the report names the store.
- **Residual risk:** needs a manual fix of that value.

## Resolved assumptions

Command shape, coverage and full scan were decided by the task owner. A1 and A10 were confirmed on 2026-12-05; A2–A9 and A11–A18 were confirmed by the owner on 2026-12-07.

| # | Question | Decision | Why |
|---|----------|----------|-----|
| A1 | Order relative to #11662 and the KMS-unavailable policy | After #11662 and Phase 3 (owner, 2026-12-05; both now merged) | The printed repair must work, and `READY` must not go stale at the next outage. |
| A2 | Do values that open with neither key block? | Yes (owner, 2026-12-07) | Fail closed. |
| A3 | One spec or a split for outside-database sources | One spec, two phases (two separate PRs; owner, 2026-12-07) | Phase 1 is safe alone because it ships a minimal fail-closed `kmsReadinessSource:agent_orchestrator` stub that returns `INCOMPLETE` whenever any artifact reference exists. |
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
| A15 | Missing `open-mercato/vault` registration in `src/providers/kms.ts` | Abort non-zero with remediation instructions rather than falling back to raw `VAULT_*` parsing (owner, 2026-12-07) | Single source of truth: check must resolve the exact driver config production will use. |
| A16 | Healthy non-ORM tables (`vector_search`, legacy `catalog_*`, `feature_toggle_audit_logs`) and per-module migrations | Treat loaded modules' `DatabaseModuleDeclarations.storageTables` as owned (still scanned) and allowlist per-module `mikro_orm_migrations_<loadedMod>` + `vector_search_migrations` (owner, 2026-12-07) | Declarative module ownership; disabling a module still fails closed with `INCOMPLETE`. |
| A17 | Phase 2 S3 `404` / content retention and soft-deleted `agent_runs` / `agent_run_artifacts` | Check `isTraceContentKeyExpired` only for the 2 content families; treat non-expired 404s and all 5 non-content 404s as `INCOMPLETE`; treat soft-deleted runs/artifacts as non-blocking dead data (owner, 2026-12-07) | Prevents a misconfigured bucket/prefix from causing false `READY`; aligns soft-deleted records with A8. |
| A18 | Remediation for `fallback_only` S3 agent artifacts in Phase 2 | Route to `"manual repair required"` (with retention-expiry note for the 2 content families); do not add an S3 rotation command here (owner, 2026-12-07) | Keeps the command strictly read-only and honors A13. |

## Final Compliance Report — 2026-12-07

### AGENTS.md files reviewed
Root, `.ai/specs/AGENTS.md`, `packages/shared/AGENTS.md`, `packages/core/AGENTS.md`, `BACKWARD_COMPATIBILITY.md`.

### Compliance matrix

| Rule source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root | No cross-tenant exposure | Compliant | Counts only; key per row |
| root | Never bypass encryption helpers | Compliant | Uses the existing AES helpers (`looksLikeEncryptedPayload && isEncryptedPayloadShape`), KMS clients and `isDekKey` |
| root | No direct ORM relations between modules | Compliant | None added; the scan is read-only SQL |
| root | Backward compatibility | Compliant | Additive; categories 2, 3, 4, 9, 13 listed; explicit `shared` `package.json` subpath export; `createDerivedKeyKmsService` single-arg preserved; `kms-driver-vault` error contract unchanged |
| root | Integration coverage listed | Compliant | TC-KMS-READY-001–005 + dedicated Vault CI job |
| core | Optional peers resolved softly | Compliant | `kmsReadinessSource:<moduleId>`; no `enterprise` import |
| core | `findWithDecryption` for encrypted reads | N/A | The check must see raw stored values |
| lessons | Security registries fail closed; explicit shared subpath exports | Compliant | Phase-1 Enterprise stub, unowned tables, unreadable stores, non-content S3 404s, active sealed legacy sessions, `key_deleted` tenants with sealed rows, and unverifiable Vault give non-zero; explicit `./lib/encryption/kmsReadiness` export |

### Internal consistency
Data models, API contracts, dependencies and risks agree; no cache, UI or domain-command surface.

### Verdict
Compliant. Both prerequisites (#11662 / #11818, with Step 0 fix at `entities/cli.ts:852`, and Phase 3 of the KMS-unavailable policy) are merged on `main`, all assumptions (A1–A18) are confirmed, and all pre-implementation audit findings (C1–C8, I1–I5) are resolved. Ready for review and implementation.

## Changelog

### 2026-12-07
- Folded in pre-implementation audit fixes and owner-confirmed defaults (A15–A18):
  - **C1 / A3:** Added minimal Phase-1 fail-closed `kmsReadinessSource:agent_orchestrator` stub in `enterprise` (because the 6 artifact tables are mapped by MikroORM entity metadata when `enterprise` is loaded) and documented the 2-PR delivery split.
  - **C2 / I1 / A15:** Registered `setKmsDriverManifestLoader(...)` unconditionally in `bootstrapFromAppRoot`, skipped eager `prepareKmsDriver()` for `entities check-kms-readiness`, clarified `resolveKmsDriverSettings` invokes `src/providers/kms.ts`, and required `open-mercato/vault` registration in `src/providers/kms.ts`.
  - **C3 / A16:** Recognized loaded modules' `DatabaseModuleDeclarations.storageTables` (`vector_search`, legacy `catalog_*`, `feature_toggle_audit_logs` in `feature_toggles/database.ts`), `vector_search_migrations`, and per-module `mikro_orm_migrations_<loadedMod>` tables; skipped deployment-wide unowned-table probing in `--tenant` mode.
  - **C4:** Fixed shared-store key-ID rules (`vector_search`, `custom_field_values`, `custom_entities_storage`, and `cf:*`/`cf_*` in `entity_indexes.doc` always use `row.tenant_id`; only base fields of `entity_indexes.doc` use `system:<entity_type>`).
  - **C5:** Avoided double-normalizing `secret` while preserving single-arg `createDerivedKeyKmsService(secret)` compatibility.
  - **C6 / A17 / A18:** Corrected Phase 2 `agent_spans.attributes` JSONB keys (`om.content.request.key`/`om.content.response.key`), guardrail raw-output paths + deduplication, JSON wrapper parsing, `isTraceContentKeyExpired` retention for the 2 content families + fail-closed 404s on the other 5 + soft-deleted runs/artifacts, raw-SQL `storage_s3` credential unwrapping via `ctx` (preserving write-safety), explicit `organizations.deleted_at` check, and Phase 2 `"manual repair required"` remediation.
  - **C7:** Added Step 0 fix for merged `#11818` (`entities/cli.ts:852` `getWriteDek` → `requireWriteDek` on non-dry-run in `rotateUnmappedStores`).
  - **C8:** Corrected line 164 so `audit_logs` snapshots, `forms:form_invitation`, `webhooks`/`webhook_ingestions`, and `attachments` extractions are not listed as unencrypted.
  - **I2–I5 / BC:** Combined `looksLikeEncryptedPayload && isEncryptedPayloadShape`, exposed `preflight()`/`close()`/typed error guard + run-long key caching from `createStrictVaultKeyReader`, allowed `POST /v1/sys/capabilities-self` in write-safety test, added explicit `./lib/encryption/kmsReadiness` `package.json` export, switched discovery to `pg_catalog` (base tables, excluding `pg_temp*`, `udt_name` for char arrays), fixed `VAULT_KV_PATH` effective-path comparison, added soft-deleted `customer_user_sessions` and `custom_entities_storage` edge cases, and expanded `scripts/test-vault-people.mjs` + dedicated CI job requirements.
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
