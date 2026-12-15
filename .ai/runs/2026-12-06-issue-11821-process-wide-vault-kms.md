# Execution plan — process-wide implicit KMS and single-flight Vault key reads (#11821)

Source doc: `.ai/specs/implemented/2026-11-25-tenant-encryption-kms-unavailable-policy.md` (D55, Risks)
Issue: #11821
Base: `feat/kms-phase3d-release` (#11817). Phase 3b, 3c and 3d change both files this run edits (`kms.ts`, `client.ts`, including `VaultKmsClient.resolveTenantWriteDek`), so the PR is stacked on the 3d branch like 3d is stacked on 3c.

## Goal

With default settings (`OM_PROCESS_CONTAINER_ROOT` and `OM_BOOTSTRAP_CACHE` off) a Vault outage costs one Vault request per web request and a cold tenant waits one `VAULT_REQUEST_TIMEOUT_MS` per request, because `createKmsService()` builds a new Vault client (empty key cache, closed breaker) for every `bootstrap()`. Make the implicit KMS one instance per process for its configuration, and coalesce concurrent non-creating key reads of one tenant into one Vault read.

## Scope

- `packages/shared/src/lib/encryption/kms.ts`: memo in `createKmsService()`, test reset seam.
- `packages/core/src/bootstrap.ts`: the process-root path uses the same memo (drop `KMS_GLOBAL_KEY`).
- `packages/kms-driver-vault/src/client.ts`: single-flight for non-creating key reads.
- Tests in `packages/shared`, `packages/kms-driver-vault`, and existing tests that need a cold instance.
- Spec: D55 follow-up decision, Risks row, changelog.

## Non-goals

- #8989 (process root by default, request scopes). This run makes the KMS a process service in the sense #8989 uses; it does not touch the container, the dispatcher or `OM_BOOTSTRAP_CACHE`.
- No change to the `KmsService` interface, `HashicorpVaultKmsService` constructor, the selected-driver lifecycle (`OM_KMS_DRIVER`), or `TenantDataEncryptionService`.
- No breaker per tenant (the breaker stays global for the Vault endpoint, as inside one request today).

## Decision record

### A — memo key and invalidation

Settings `createKmsService()` reads for the implicit selection, all at construction: `TENANT_DATA_ENCRYPTION`, `TENANT_DATA_ENCRYPTION_DEBUG`, `VAULT_ADDR`, `VAULT_TOKEN` (secret), `VAULT_KV_PATH`, `VAULT_REQUEST_TIMEOUT_MS`, `VAULT_RECOVERY_COOLDOWN_MS`, the derived secret from `TENANT_DATA_ENCRYPTION_FALLBACK_KEY` / `TENANT_DATA_ENCRYPTION_KEY` / (`NODE_ENV` + `ALLOW_DERIVED_KMS_FALLBACK`) (secret). No namespace, AppRole or token file exists; the DEK TTL is a constant; `OM_KMS_DERIVED_KEY_CACHE_*` and banner flags are read at call time. `OM_KMS_DRIVER` selects the driver path, which `getSelectedKmsDriverService()` already memoizes on `globalThis` keyed by driver id only, restart-only, reset by `resetKmsDriverStateForTests()`.

| Option | Cost |
|---|---|
| Restart-only (first instance forever, like `bootstrap.ts` `KMS_GLOBAL_KEY`) | ~25 test files switch env per case and would get a stale instance; a CLI or test that changes env in-process gets the old KMS silently |
| Memo in `bootstrap.ts` only (reuse `getProcessKmsService()` at line 241) | Per-call fallbacks (`apiKeyService`, OAuth `grant-service`, credentials service, `setup-app`, CLIs) keep a cold client per call; two memo rules to keep in step |
| **Key on the resolved configuration, one slot, rebuild when the key changes** | One fingerprint per call (env reads and two HMACs, microseconds); tests that build "a new KmsService per simulated request" with unchanged env now share one and need the reset seam |

**Choice:** memo inside `createKmsService()`, keyed on a fingerprint of the resolved settings above (the token and derived secret enter only as HMAC-SHA256 under a random per-process key held in the same `globalThis` state, so no secret or low-entropy hash sits in the key). One slot on `globalThis` (`Symbol.for('@open-mercato/shared/kms-service')`, like the driver state, so duplicated module copies share it). A different key replaces the slot. In production the key never changes because a KMS configuration change already needs a restart; rebuild-on-change exists so tests and in-process env changes can never get an instance built for other settings. The selected-driver path is not memoized again: it returns `getSelectedKmsDriverService()` as today, keeping its `not_initialized` throw and close lifecycle. Reset seam: `resetKmsServiceForTests()`. `bootstrapProcessRoot` uses `createKmsService()` directly, so both bootstrap paths and every direct caller share the one instance.

### B — profiles

| Profile | Request state | Shared across tenants | Mutable state |
|---|---|---|---|
| Selected driver (`OM_KMS_DRIVER`) | none | yes, already a process singleton | driver's own (Vault driver: strict `VaultKmsClient`) |
| `NoopKmsService` (encryption off, or no key source) | none | yes | none (reads env per call) |
| `DerivedKmsService` (env key only) | none | yes; keys derived with the tenant id as salt | none per instance; module-level memo keyed `fingerprint:tenantId` |
| `HashicorpVaultKmsService` (Vault only) | none | yes; key cache and missing-key memory keyed by tenant id | DEK cache (15 min), missing-key memory (one cooldown), breaker (global for the endpoint) |
| `FallbackKmsService` (Vault + env key) | none | yes | the Vault client's state, plus a once-only banner flag |

**Choice:** memoize every implicit profile. None holds request state and every per-tenant entry is keyed by tenant id; Noop and Derived gain nothing but cost nothing, and one rule ("`createKmsService()` returns the process KMS for the current configuration") is simpler than a profile switch. It also stops the Noop path from logging its warning on every request. Cost: the breaker becomes process-wide, so one tenant's 403 or bad route cools down Vault calls for every tenant of the process for one cooldown; that is already the behaviour inside one request and with `OM_PROCESS_CONTAINER_ROOT`, and it is the point of the change. A key replaced in Vault is seen after the 15-minute DEK TTL, as with the process-wide service caches today.

### D — single-flight

- In-flight map per `VaultKmsClient` instance keyed by tenant id (the path is the tenant id under the instance's fixed mount).
- Only `getTenantDek` and `resolveTenantWriteDek` without `createIfMissing` join it. `createTenantDek`, `resolveTenantWriteDek({ createIfMissing: true })` and the CAS-conflict re-read always send their own read (D66), so a creating caller never decides from a read that started before a concurrent write.
- Order per caller is unchanged: cache, then (strict) breaker, then remembered absent/deleted, then join or start the read. The leader's `readVault` records breaker transitions and the missing-key memory once per real request; it never rejects (`failed` outcome), so every waiter gets the same outcome and interprets it under its own contract (lenient `null` or strict `VaultKmsError`).
- The entry is removed when the read settles (identity-checked), by `invalidateDek` and by `close`, so a caller after an invalidation starts a fresh read.
- An `absent` answer is not remembered when a key is already cached when the read settles (a concurrent create stored it).
- Timeouts: the leader's request deadline bounds the shared read; key reads take no caller signal, so one caller cannot abort the others.

### E — fail-closed and isolation

Unchanged paths: an unavailable key answers 503 (`EncryptionUnavailableError`) or, under `plaintext` policy, a non-secret plaintext write, never ciphertext on reads. No state keyed by anything other than the tenant id is added; the breaker was already global per client.

## Risks

- Tests that simulate separate requests or processes with one env now share an instance: they call `resetKmsServiceForTests()` where they mean "new process".
- An out-of-tree caller that casts the shared instance and calls `close()` would close it for the process. No in-repo caller does; `HashicorpVaultKmsService` stays constructible for callers that need their own client.
- `retryWithFreshKms` (MCP session lookup) used to bypass an open breaker with a second client; it now retries through the same process KMS, so it sends no Vault read while it cools down (what the issue's acceptance asks for; a selected driver already behaved this way). Recorded in D75 and the compatibility record.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Process-wide implicit KMS

- [x] 1.1 Memoize createKmsService per configuration with a reset seam — dc19cea5fb
- [x] 1.2 Process root uses the same memo — dc19cea5fb
- [x] 1.3 Tests for the memo and cross-request breaker; fix tests that need a cold instance — dc19cea5fb

### Phase 2: Single-flight Vault key reads

- [x] 2.1 Coalesce non-creating key reads in VaultKmsClient — 25b17ec43c
- [x] 2.2 Single-flight tests — 25b17ec43c

### Phase 3: Spec and verification

- [x] 3.1 Spec D55 follow-up, Risks, changelog — 95ff08c674
- [x] 3.2 Validation gate — 05fb60b6d7, 8db07f972a
- [x] 3.3 Live QA P3-S2, P3-S3, P3-S8 with Vault audit counts — 8db07f972a
