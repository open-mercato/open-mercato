# KMS readiness check before selecting an explicit KMS driver

## TLDR

**Key points:**
- A new read-only command, `yarn mercato entities check-kms-readiness`, tells an operator whether every tenant-sealed value already opens with the Vault key, before they set `OM_KMS_DRIVER=open-mercato/vault`.
- It exits non-zero when any value does not, or when it could not check everything.

**Scope:** the command, its classification and coverage rules, its report, and its tests.

**Out of scope:** re-sealing, `rotate-encryption-key` fixes and the stale encryption maps (all #11662); KMS driver behaviour; the dual-key read path; third-party KMS drivers; any UI.

Tracks #11658. Related: #11662, #11582, #11616, [KMS-unavailable policy](2026-11-25-tenant-encryption-kms-unavailable-policy.md), [pluggable KMS drivers](2026-11-25-pluggable-kms-drivers.md).

## Overview

The audience is an operator moving a deployment from the implicit Vault-plus-fallback profile to an explicitly selected Vault driver. The command is run just before the switch and again after any repair.

> **Market reference:** HashiCorp Vault's `rewrap` workflow and Rails Active Record Encryption's key rotation both separate "which key protects this data" from "re-encrypt it". Adopted: a read-only verification step with a machine-checkable exit code. Rejected: re-encrypting inside the check.

## Problem Statement

In the implicit profile, `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` backs Vault up. Values can be sealed with the key derived from that secret:

- during a Vault outage;
- permanently, for a tenant that has no Vault key: `FallbackKmsService.getTenantDek` returns the derived key when Vault answers "not found", so none is ever provisioned.

An explicitly selected driver never holds the fallback key. After the switch those values read as ciphertext, and integration credentials have to be re-entered.

Nothing detects this. `entities decrypt-database --check` samples 100 rows per scope, walks only `encryption_maps` entities, and accepts any read key, so it cannot say which key opened a value.

## Proposed Solution

One new command that:

1. reads each tenant's key from Vault strictly and without ever creating one;
2. derives the fallback key for the same tenant;
3. scans every place a tenant-sealed value can live, in full, in batches;
4. tries each key separately on every sealed value and reports the counts;
5. exits `0` only when everything was inspected and everything opens with the Vault key.

### Design decisions

| Decision | Rationale |
|----------|-----------|
| New command, not a `decrypt-database` flag | "Is any ciphertext left" and "can I switch drivers" are different questions. Existing exit-code meaning stays unchanged. Namespace `entities` follows `rotate-encryption-key` and `decrypt-database`. |
| Full scan, no sampling | A sample cannot prove absence, and the switch depends on the answer. |
| Discover columns from the database schema, not from `encryption_maps` | Covers custom fields, session secrets, module config and deactivated maps, and cannot silently miss a store added later. Stale maps do not block the check. |
| A strict Vault reader, not `createKmsService()` | The implicit service swallows Vault failures and returns the derived key, which would make an outage look like fallback-only data. |
| Fail closed | Anything not inspected makes the result "not ready". |

### Alternatives considered

| Alternative | Why rejected |
|-------------|-------------|
| Extend `decrypt-database --check` | Mixes two questions and changes an existing command. |
| A hand-written list of stores | Goes stale; each missed store is a false "ready". |
| Report only `encryption_maps`, credentials and sessions | A false "ready" is worse than no tool. |

## User Stories

- An operator wants to know whether the driver switch is safe so that no data turns into ciphertext.
- An operator wants counts per tenant and store so that they know what to repair and can confirm the repair.

## Architecture

### Preconditions

| Condition | Behaviour when unmet |
|-----------|----------------------|
| Tenant data encryption enabled | Abort, non-zero: nothing can be verified |
| `VAULT_ADDR`, `VAULT_TOKEN` set (`VAULT_KV_PATH` optional) | Abort, non-zero |
| The client's `preflight()` passes (reachable, unsealed, token accepted, `read` and `create` allowed on the key path; writes nothing) | Abort, non-zero, "unverifiable". Never count values as fallback-only. A read-only token would pass key reads and still fail the driver on new tenants |
| A derived secret resolves | Continue. Values that Vault cannot open are reported as "opens with neither", with a note that no fallback secret was configured |

The command does not require a particular `OM_KMS_DRIVER` value and never uses the selected driver service. It targets the packaged Vault driver. The operator must run it with the same Vault address and mount the driver will use. Settings are parsed with the driver's own settings schema and the environment mapping of `apps/mercato/src/providers/kms.ts`, so quoting and whitespace in `VAULT_KV_PATH` resolve the same way; the report prints both (never the token).

### Keys

- **Vault key:** the `@open-mercato/kms-driver-vault` client in `strict` mode. `null` only means "not found"; denied, unavailable and invalid responses throw. Exposed to `core` through a small additive factory in `packages/shared/src/lib/encryption/kms.ts`, since `shared` already depends on that package.
- **Fallback key:** `createDerivedKeyKmsService(secret)` with the same secret precedence and quote handling as the implicit profile, exposed by an additive export rather than copied.
- The command must not call `createDek`, `createTenantDek`, `requireWriteDek`, `resolveWriteDek({ createIfMissing: true })` or `encryptEntityPayload`.
- Keys are never printed or logged.

### Classification

| Class | Meaning | Blocks |
|-------|---------|--------|
| `vault` | Opens with the Vault key | No |
| `fallback_only` | Opens only with the derived key | Yes |
| `neither` | Sealed shape, opens with neither key | Yes |
| `reindex_needed` | A `fallback_only` or `neither` value inside `entity_indexes.doc` | Yes |

Sealed shape is decided by `isEncryptedPayloadShape`. Plaintext values are ignored and never tried. Inside JSON the walk recurses through objects and arrays, and it also recurses into a decrypted plaintext that is itself JSON or an envelope, so the integration-credentials inner blob (`__om_encrypted_credentials_blob_v1`) is checked even when the outer column already opens with the Vault key.

A tenant with no Vault key is reported by name as such, in addition to its counts.

### Coverage

**Database.** Every character-typed column (`text`, `character varying`, `character`, and arrays of these) and every JSON column of every application table, discovered from `information_schema`. The key id comes from the row:

| Row | Key id |
|-----|--------|
| Has `tenant_id` | that value |
| System-scoped entity (today `onboarding_requests`) | `system:<entityId>`, even when `tenant_id` is also set |
| Known table without `tenant_id` (`customer_user_sessions`) | tenant of the related `customer_users` row |
| Sealed value with no resolvable key id | reported as `neither` |

This includes, among others: mapped entity columns, `custom_field_values`, `custom_entities_storage.doc`, `integration_credentials` (both layers, including OAuth grant rows), `api_keys.session_secret_encrypted` (AI and MCP session secrets), the web-search secrets in `module_configs.value_json`, and `entity_indexes.doc`.

For example, `process_instances.subject_title` is an encrypted `varchar`.

**Outside the primary database.** Agent run and tool-call artifacts in object storage, and vector rows in a separate vector database, hold values sealed with tenant keys too. Each is covered by an additional source that its owning module registers in DI; `core` resolves them softly and never imports `enterprise` or `search`. "Configured" is decided by data, not by current settings: if any row references a stored artifact and the store cannot be read (including removed, disabled or unopenable storage credentials), the result is "incomplete". The same applies to a vector store that is or was in use and cannot be reached.

**Not tenant-sealed, so not checked:** forms (their own master key), backups (age keys), signed cookies, seed files and search token hashes.

### Warning, not a failure

When `LOOKUP_HASH_PEPPER` is unset, lookup hashes use `TENANT_DATA_ENCRYPTION_FALLBACK_KEY`, or else `TENANT_DATA_ENCRYPTION_KEY`, as pepper. The command names the variable in use and warns that removing it after the switch breaks lookups such as sign-in by e-mail, even when every value is Vault-sealed.

### Commands and events

No domain commands, events or undo: the command writes nothing.

## Data Models

No entity, column or migration changes.

## API Contracts

No HTTP routes. One new CLI command (an additive contract surface).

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

The summary states `READY`, `NOT READY`, `INCOMPLETE` or `PARTIAL`, the number of rows scanned, and the stores not inspected. It never prints plaintext, ciphertext or keys.

Remediation printed when blocked. The command only names a repair that actually reaches the row:

| Blocking values | Remediation |
|-----------------|-------------|
| `fallback_only` that rotation visits (mapped columns, custom fields and documents, integration credentials once #11662 covers the inner blob) | `entities rotate-encryption-key` with the fallback secret as the old key, then run the check again |
| `reindex_needed` | Reindex the affected entity types; delete index rows whose source record is gone |
| Live API-key session secrets, web-search secrets | #11662 must cover them; otherwise revoke the session key or re-enter the secret |
| System-scoped rows (rotation skips them, and `backfill-system-encryption` only handles plaintext) | No tool today; reported as "manual repair required" |
| Rows rotation does not select (no tenant id, or an organization that no longer exists) | "manual repair required", with table and row count |
| `neither` | Not repairable by rotation; restore the key that sealed the value or re-enter it |

Session secrets of expired or soft-deleted API keys are dead data: reported in their own line and not blocking.

A deployment with `fallback_only` system-scoped rows cannot reach `READY` until a repair path exists. Adding it is a requirement on #11662 or a follow-up issue, to be settled before Phase 1 ships.

## Internationalization

CLI output is plain English, as for the neighbouring commands. No locale keys.

## UI/UX

None.

## Migration & Compatibility

Additive only: one CLI command, two exports in `shared`, one optional DI source contract. No existing behaviour changes. Rollback is removing the command. Document the command in the encryption guide's driver-selection section and in `UPGRADE_NOTES.md`.

## Implementation Plan

Implementation starts after #11662 lands, so that the printed remediation works on a stock tenant (see Resolved assumptions).

### Phase 1: database check
1. Export the strict Vault reader and the derived-secret resolver from `shared`, with unit tests.
2. Add the classifier and the recursive walker, with unit tests.
3. Add schema discovery, keyset batching by primary key, and key-id resolution.
4. Add the command, report, exit codes and preconditions.
5. Add the integration test and the docs.

### Phase 2: sources outside the primary database
1. Add the optional source contract.
2. Register the object-storage artifact source in `enterprise` and the external vector source in `search`.

Until Phase 2 ships, a deployment that has either store configured gets `INCOMPLETE`.

### Testing

Unit: each class; a `varchar` column; dead session secrets; `--tenant` never exits 0; nested JSON and the credentials inner blob; system key ids; Vault unavailable and denied abort without counting; no key is ever created; exit codes.

Integration (fake Vault, own fixtures, cleanup in `finally`; no API or UI paths are affected):

| ID | Scenario | Expected |
|----|----------|----------|
| TC-KMS-READY-001 | Freshly seeded tenant, healthy Vault with a tenant key | `READY`, exit 0 |
| TC-KMS-READY-002 | A mapped value, an integration credential inner blob and an API-key session secret sealed with the derived key | Reported per tenant and store, exit non-zero |
| TC-KMS-READY-003 | The same values re-sealed with the Vault key | `READY`, exit 0 |
| TC-KMS-READY-004 | Vault unreachable | Non-zero, "unverifiable", no `fallback_only` counts |

## Risks & Impact Review

#### False "ready"
- **Scenario:** a sealed value lives somewhere the scan does not look, or in a column type it skips.
- **Severity:** High
- **Affected area:** any module's data after the switch
- **Mitigation:** schema discovery instead of a list; configured outside sources that cannot be inspected give `INCOMPLETE`; the report lists what was not inspected.
- **Residual risk:** a third-party module that seals values outside the primary database without registering a source.

#### Writes during or after the check
- **Scenario:** a Vault outage between the check and the switch seals new values with the derived key.
- **Severity:** Medium
- **Affected area:** rows written in that window
- **Mitigation:** docs say to run the check immediately before the switch and again before removing the fallback secret.
- **Residual risk:** a short window remains while the implicit profile is still writing.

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

#### User text shaped like an envelope
- **Scenario:** plaintext matches the envelope shape and is counted as `neither`, so the check never passes.
- **Severity:** Low
- **Affected area:** readiness result
- **Mitigation:** the shape check validates IV and tag byte lengths; the report names the store.
- **Residual risk:** needs a manual fix of that value.

## Resolved assumptions (autonomous defaults)

Command shape, coverage and full scan were decided by the task owner. The rest are defaults open to override.

| # | Question | Default | Why |
|---|----------|---------|-----|
| A1 | Order relative to #11662 | Implement after it | The remediation must work. The owner has not confirmed this. |
| A2 | Do values that open with neither key block? | Yes | Fail closed. |
| A3 | One spec or a split for outside-database sources | One spec, two phases | Phase 1 is safe alone because it reports `INCOMPLETE`. |
| A4 | How to cover "every store" | Schema discovery plus registered outside sources | A hand list goes stale. |
| A5 | Which drivers | Packaged Vault driver only | The only target of the issue. |
| A6 | Default tenant scope | All tenants | The driver switch is deployment-wide. |
| A7 | `reindex_needed` blocks | Yes | Stale index copies read as ciphertext too. |
| A8 | Do expired or deleted session secrets block? | No, reported only | Nothing reads them again. |
| A9 | Can a `--tenant` run exit 0? | No | It does not establish readiness. |
| A10 | Repair of system-scoped rows | Outside this spec | The check reports; #11662 or a follow-up repairs. |

## Final Compliance Report — 2026-12-05

### AGENTS.md files reviewed
Root, `.ai/specs/AGENTS.md`, `packages/core/AGENTS.md`.

### Compliance matrix

| Rule source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root | No cross-tenant exposure | Compliant | Counts only; key per row |
| root | Never bypass encryption helpers | Compliant | Uses the existing AES helpers and KMS clients |
| root | No direct ORM relations between modules | Compliant | None added; the scan is read-only SQL |
| root | Backward compatibility | Compliant | Additive |
| root | Integration coverage listed | Compliant | TC-KMS-READY-001–004 |
| core | Optional peers resolved softly | Compliant | Outside sources registered through DI |
| core | `findWithDecryption` for encrypted reads | N/A | The check must see raw stored values |

### Internal consistency
Data models, API contracts and risks agree; no cache, UI or domain-command surface.

### Verdict
Compliant. Ready for implementation once #11662 lands.

## Changelog

### 2026-12-05
- Initial specification.
- Review: added character-typed columns, `preflight()` precondition, driver-identical settings parsing, data-driven outside-store detection, per-class remediation, `--tenant` as partial.
