# Execution plan — pluggable KMS drivers (OSS Phase 1)

Source doc: .ai/specs/2026-11-25-pluggable-kms-drivers.md
Refs: #10670 (merged spec PR), #9344

## Goal

Ship the OSS KMS driver host and the extracted default Vault driver package (spec Implementation Plan steps 1, 2 and 4, plus the readiness part of the write-safety step), so an app can register an npm KMS driver in `src/providers/kms.ts` and select it with `OM_KMS_DRIVER`, while deployments that leave `OM_KMS_DRIVER` unset behave exactly as before.

## Scope

- `@open-mercato/shared/lib/encryption/kms-driver`: `defineKmsDriver`, `defineKmsDriverRegistration`, `KmsDriverError`, selector parsing, registration/manifest state, the single-flight process resolver (`prepareKmsDriver`), readiness probe and close.
- `createKmsService()` returns the initialized explicit driver handle; an explicit selector without initialization fails with a configuration error; unset selector keeps the legacy Vault / derived / noop path unchanged.
- CLI generator `kms-drivers.generated.ts` (deterministic empty entry when `src/providers/kms.ts` is absent) + watch wiring.
- Bootstrap: web (`bootstrap-common.ts` manifest loader in app and create-app template), Node app root (`bootstrapFromAppRoot`), both core bootstrap paths, starter / template encryption preflight child process.
- `/api/healthz`: selected driver readiness folded into the existing 200/503 contract (response shape unchanged).
- New package `@open-mercato/kms-driver-vault` (id `open-mercato/vault`, edition `oss`): self-contained Vault KV v2 client + driver descriptor with strict explicit-selection semantics. `HashicorpVaultKmsService` stays exported from `@open-mercato/shared/lib/encryption/kms` as a compatibility facade over the extracted client.
- Default Vault registration in `apps/mercato/src/providers/kms.ts` and `packages/create-app/template/src/providers/kms.ts`; dependency in both app layouts.
- Operator docs.

## Non-goals (follow-up PRs)

- OpenBao package, Testcontainers QA runner and Compose examples (OSS spec Phase 2).
- Enterprise cloud drivers, envelope store and maintenance integration (`.ai/specs/enterprise/2026-11-25-cloud-kms-drivers.md`).
- Optional database binding check (spec Data Model) and the full fail-closed audit of every `isHealthy() === false` guard (spec step 3) — the explicit driver handle avoids those guards instead (see Risks).
- Archiving the capability spec.

## Implementation Plan

### Phase 1: Driver contract and resolver

1.1 Add the `kms-driver` contract module with registration validation (static package metadata, reserved `open-mercato/` namespace, contract version, edition) and unit tests.
1.2 Add the process resolver (selection, Enterprise activation check, load + descriptor reconciliation, settings validation, bounded create/probe, publish, close) and route `createKmsService()` through it; unit tests.

### Phase 2: Generator and bootstrap wiring

2.1 Add the `kms-drivers` CLI generator with watch-plan wiring and tests.
2.2 Load the manifest and prepare the driver in Node app-root bootstrap, both core bootstrap paths and the encryption preflight child processes.
2.3 Register the web manifest loader in both `bootstrap-common.ts` files and add selected-driver readiness to `/api/healthz`.

### Phase 3: Vault package

3.1 Create `packages/kms-driver-vault` with the extracted client and the driver descriptor; parity and strict-mode tests.
3.2 Turn `HashicorpVaultKmsService` into a facade over the extracted client and add the package dependency.
3.3 Ship the default Vault registration in both app layouts (replacing `kms.example.ts`) and update env examples.

### Phase 4: Documentation

4.1 Document installation, selection and verification in the encryption and provider guides.

## Risks

- Strict write safety: the full outage-policy prerequisite (#10648) is not yet implemented everywhere. An explicitly selected driver therefore reports `isHealthy() === true` while initialized and throws `TenantDataEncryptionError(KMS_UNAVAILABLE)` on any dependency failure, so no fail-open `isHealthy()` guard can route a write to plaintext; readiness is reported through `/api/healthz` instead.
- Implicit Vault stays on the synchronous legacy path (same extracted client through the facade) because `createKmsService()` must remain synchronous; only explicit selection loads the package registration.

## Progress

PR: #11514

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Driver contract and resolver

- [x] 1.1 Add the kms-driver contract module with registration validation — 096765dc77
- [x] 1.2 Add the process resolver and route createKmsService through it — 096765dc77

### Phase 2: Generator and bootstrap wiring

- [x] 2.1 Add the kms-drivers CLI generator — eabf775199
- [x] 2.2 Prepare the driver in Node bootstrap paths and preflight — 968bab58fe
- [x] 2.3 Web manifest loader and healthz readiness — 124a1e8ff5

### Phase 3: Vault package

- [x] 3.1 Create the kms-driver-vault package — 69c3dd7221
- [x] 3.2 Turn HashicorpVaultKmsService into a facade — 2e89fe430a
- [x] 3.3 Ship the default Vault registration in both app layouts — ad55b59617

### Phase 4: Documentation

- [x] 4.1 Document installation, selection and verification — 3964fab1c8
