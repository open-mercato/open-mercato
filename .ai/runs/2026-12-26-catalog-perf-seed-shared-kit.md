# Execution Plan: Migrate catalog perfSeed onto `@open-mercato/shared/lib/perfSeed`

- **Slug:** `catalog-perf-seed-shared-kit`
- **Branch:** `feat/catalog-perf-seed-shared-kit`
- **Base branch:** `main`
- **Date:** 2026-12-26

## Goal

Migrate `packages/core/src/modules/catalog/lib/perfSeed/` onto the shared `@open-mercato/shared/lib/perfSeed` kit (merged in PR #14210) to remove duplicated infrastructure (`prng`, `options`, `state`, `insert`, `encryption`, shared types) and unify PRNG/UUID generation on the shared `sha256` + `mulberry32` implementation.

## Scope

### In scope
- `packages/core/src/modules/catalog/lib/perfSeed/` (`types.ts`, `profile.ts`, `options.ts`, `state.ts`, `encryption.ts`, `setup.ts`, `generator.ts`, `catalog.ts`, `verify.ts`, `run.ts`; remove duplicated `prng.ts` and `insert.ts`)
- `packages/core/src/modules/catalog/lib/perfSeed/__tests__/` (update existing unit tests and add coverage for shared-kit guards, PG advisory lock contention, `inputsChecksum`, resume anchor reuse, and `jsonb` encryption handling)
- `packages/core/src/modules/catalog/AGENTS.md` (document the shared-kit-backed `seed-perf` command and its invariants)

### Non-goals
- No changes to `packages/shared/src/lib/perfSeed/` (unless a clear bug blocks migration)
- No edits to `customers`, `sales`, or `wms`
- No DB schema migrations, HTTP routes, ACL changes, or UI edits
- No legacy `fnv1a32` / `sha1` output parity (existing perf baselines will be re-run cleanly)

## Implementation Plan

### Phase 1: Shared kit wiring & infrastructure migration
- Replace duplicated base types (`SqlValue`, `SqlRow`, `SeedScope`, `PerfTier`, `PERF_TIERS`) with imports/re-exports from `@open-mercato/shared/lib/perfSeed`.
- Replace duplicated `prng.ts` and `insert.ts` with direct imports from `@open-mercato/shared/lib/perfSeed` (`createRng`, `createSeedNamespace`, `seedRecordId`, `zipfWeights`, `insertRows`, `withPerfSeedLock`, `inspectTableSchemas`, `countScopedRows`, `countByColumnValues`, `selectRowsByIds`).
- Convert `options.ts`, `state.ts`, and `encryption.ts` into thin catalog wrappers around the shared kit (`CATALOG_PERF_OPTIONS_CONFIG`, `createSeedStateSchema` with `progress` + `inputsChecksum`, `CATALOG_FALLBACK_JSONB_COLUMNS` + fail-closed `createRowEncryptor` / `resolvePerfEncryptionService`).
- Update `setup.ts`, `generator.ts`, `catalog.ts`, `verify.ts`, and `run.ts` to use shared PRNG/UUIDv5, `buildManifestBase` / `computeManifestChecksum`, `writeManifest` / `writeCatalog`, PG advisory locks (`withPerfSeedLock`), `resolveResumeAnchor`, `checkNonEmptyGuard`, `checkFreshCollisionGuard`, `checkInputsChecksumGuard`, and `inspectTableSchemas`-aware counts/encryption.

### Phase 2: Tests & documentation
- Update `packages/core/src/modules/catalog/lib/perfSeed/__tests__/*` to align with the shared `SeedStateFile` (`progress` + `inputsChecksum`), shared `insert`/`encryption` mocks, and add focused tests for `jsonb` encryption, advisory lock contention (exit 4), `inputsChecksum` mismatch (exit 2), resume anchor reuse, and fresh collision guard.
- Update `packages/core/src/modules/catalog/AGENTS.md` to document the shared kit integration and invariants.

### Phase 3: Verification & smoke check
- Run scoped validation: `@open-mercato/shared` + `@open-mercato/core` build/typecheck, `catalog/lib/perfSeed` Jest suite, ESLint on changed files, logger/money/AGENTS checks, and `mercato catalog seed-perf --dry-run` smoke check.

## Risks

- **PRNG & UUIDv5 shift:** Switching from local `fnv1a32` + `sha1` to shared `sha256` + `mulberry32` changes deterministic IDs and sampled values; explicitly expected per task brief because perf baselines will be re-run cleanly.
- **Checkpoint schema change:** `seed-state.json` moves to the shared `SeedStateFile` shape (`progress.{nextProductIndex,nextServiceIndex}` + `inputsChecksum`), so pre-migration checkpoints cannot be resumed — guarded cleanly by schema validation.
- **Soft-delete filtering in counts:** Passing `TableSchemaInfo` from `inspectTableSchemas` filters `deleted_at IS NULL` consistently for baseline, verification counts, and collision checks on tables with `deleted_at`.

## Progress

PR: #14394

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared kit wiring & infrastructure migration

- [x] 1.1 Migrate `types.ts`, `profile.ts`, `options.ts`, `state.ts`, and `encryption.ts` onto `@open-mercato/shared/lib/perfSeed` and remove duplicated `prng.ts` and `insert.ts` — 34454a4e1f5
- [x] 1.2 Update `setup.ts`, `generator.ts`, `catalog.ts`, `verify.ts`, and `run.ts` to use shared kit PRNG, advisory locks, schema inspection, `inputsChecksum`/collision guards, and manifest/catalog writers — 34454a4e1f5

### Phase 2: Tests & documentation

- [x] 2.1 Update and expand unit tests in `packages/core/src/modules/catalog/lib/perfSeed/__tests__/` — 5078819a6f1
- [x] 2.2 Update `packages/core/src/modules/catalog/AGENTS.md` — 5078819a6f1

### Phase 3: Verification & smoke check

- [x] 3.1 Run scoped validation and `catalog seed-perf --dry-run` smoke check — 7ec3729831f
