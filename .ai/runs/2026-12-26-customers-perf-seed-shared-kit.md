# Execution Plan: Migrate Customers Perf Seeder onto Shared `@open-mercato/shared/lib/perfSeed` Kit

Source doc: .ai/specs/2026-12-21-customers-performance-seeding.md

## Goal

Migrate `packages/core/src/modules/customers/lib/perfSeed/` onto the shared `@open-mercato/shared/lib/perfSeed` infrastructure kit (merged in PR #14210) to remove duplicated PRNG, CLI option parsing, checkpoint/resume state, chunked Kysely insertion/advisory locking, and fail-closed row encryption logic, unifying on `sha256` + `mulberry32` PRNG.

## Scope

- `packages/core/src/modules/customers/lib/perfSeed/`:
  - Remove duplicated `prng.ts` and replace duplicated types, options parsing, checkpoint/resume state, Kysely insert/lock/count helpers, and row encryption with imports and thin wrappers over `@open-mercato/shared/lib/perfSeed`.
  - Keep `--owners-file` required unless `--dry-run`, preserve `perf-v1` / `perf-v2` profiles and default `.mercato/perf-seed/<tier>` output path.
  - Inject customers' `loadScopedCustomFieldDefs` and fail-closed `encryptCustomFieldValue` into the shared `createRowEncryptor` hook so `packages/shared` remains decoupled from `packages/core`.
  - Preserve fail-closed `TenantDataEncryptionService`, PG advisory locks, checkpoint/resume (`inputsChecksum`), `Money` deal amounts, and `manifest.json`/`catalog.json` structure (with additive `suite: 'customers'` and `scale` alignment with `PerfManifestBase` / upstream catalog loading).
- `packages/core/src/modules/customers/lib/perfSeed/__tests__/`: update unit tests to cover the migrated wrappers, new `sha256` + `mulberry32` pins, encryption/custom-field hooks, options, catalog, verify, and run orchestration while keeping `TC-CUSTOMERS-SEED-001.spec.ts` compatible.
- `.ai/specs/2026-12-21-customers-performance-seeding.md` and `packages/core/src/modules/customers/AGENTS.md`: document shared kit usage.

### Non-goals

- No edits to `packages/shared/src/lib/perfSeed/` (unless a blocking bug is uncovered).
- No edits to `sales`, `catalog`, or `wms` modules.
- No DB schema migrations, HTTP routes, ACL changes, or UI edits.

## Implementation Plan

### Phase 1: Core infrastructure migration

- Replace duplicated shared types in `types.ts` and `profile.ts`, add `scale` to `GeneratorContext`, and delete `prng.ts`.
- Convert `options.ts`, `state.ts`, `insert.ts`, and `encryption.ts` into thin wrappers over `@open-mercato/shared/lib/perfSeed`, injecting customers' `loadScopedCustomFieldDefs` and fail-closed `encryptCustomFieldValue` hooks.

### Phase 2: Generator, setup, catalog, verify, and orchestration

- Migrate `generator.ts`, `setup.ts`, and `catalog.ts` onto the shared `sha256` + `mulberry32` PRNG, `createSeedNamespace`/`seedRecordId`, `parseAnchorDate`/`formatAnchorDate`, `canonicalJson`, and `buildManifestBase`.
- Migrate `verify.ts` and `run.ts` onto shared checkpoint/guards (`resolveResumeAnchor`, `checkNonEmptyGuard`, `checkInputsChecksumGuard`, `checkFreshCollisionGuard`, `computeInputsChecksum`, `markInsertFinished`, `writeManifest`, `writeCatalog`), `inspectTableSchemas`, `resolvePerfEncryptionService`, and `SEED_PERF_EXIT`.

### Phase 3: Tests, docs, and validation

- Update unit tests in `packages/core/src/modules/customers/lib/perfSeed/__tests__/` and confirm `TC-CUSTOMERS-SEED-001.spec.ts` compatibility.
- Update `.ai/specs/2026-12-21-customers-performance-seeding.md` and `packages/core/src/modules/customers/AGENTS.md`.
- Run scoped validation (`@open-mercato/core` build/typecheck, `customers/lib/perfSeed` Jest tests, ESLint, logger/money/AGENTS checks, and `customers seed-perf --dry-run` smoke check).

## Risks

- Shared `createRowEncryptor` fast-paths entities with zero encrypted fields (`getEncryptedFieldNames` returning `[]`), which changes mock expectations in unit tests; verify fail-closed encryption and null-scope handling remain intact.
- `seed-state.json` adopts the shared `SeedStateFile` shape (`identity.suite`, `progress.nextEntityIndex`) and `manifest.json`/`catalog.json` add `suite: 'customers'` + `scale`; confirm `TC-CUSTOMERS-SEED-001.spec.ts` assertions remain green.

## Progress

PR: #14393

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Core infrastructure migration

- [x] 1.1 Migrate `types.ts` and `profile.ts` to shared types and remove duplicated `prng.ts` — e22b49ea43a
- [x] 1.2 Migrate `options.ts`, `state.ts`, `insert.ts`, and `encryption.ts` onto thin wrappers over `@open-mercato/shared/lib/perfSeed` — 052a3c2542c

### Phase 2: Generator, setup, catalog, verify, and orchestration

- [x] 2.1 Migrate `generator.ts`, `setup.ts`, and `catalog.ts` onto shared PRNG, date, and manifest helpers — 7cba5aa325f
- [x] 2.2 Migrate `verify.ts` and `run.ts` onto shared guards, schema inspection, and encryption resolution — e381b467508

### Phase 3: Tests, docs, and validation

- [x] 3.1 Update `customers/lib/perfSeed/__tests__/` unit tests and verify `TC-CUSTOMERS-SEED-001.spec.ts` compatibility — a8f6462b447
- [x] 3.2 Update `.ai/specs/2026-12-21-customers-performance-seeding.md` and `packages/core/src/modules/customers/AGENTS.md` — f0cb76f4a96
- [x] 3.3 Run scoped validation and `customers seed-perf --dry-run` smoke check — f0cb76f4a96
