# Execution Plan: Shared Performance-Seeding Kit (`@open-mercato/shared/lib/perfSeed`)

## Goal

Create a domain-free, deterministic performance-seeding infrastructure kit in `packages/shared/src/lib/perfSeed/` with comprehensive unit tests, extracting the shared infrastructure currently duplicated across `packages/core/src/modules/{customers,catalog,sales}/lib/perfSeed/`.

## Scope

- New files under `packages/shared/src/lib/perfSeed/`:
  - `types.ts` — shared SQL row/scope/tier/schema/state/manifest/link/custom-field types
  - `prng.ts` — unified `sha256` + `mulberry32` PRNG (`createRng`), `zipfWeights`, `uuidV5`, `seedRecordId`, `createSeedNamespace`
  - `options.ts` — reusable CLI option parser (`parseSeedPerfOptions`, `booleanFlagSchema`, `numericOption`, `parseAnchorDate`, `formatAnchorDate`, `readOwnersFile`, `formatSeedPerfUsage`) supporting `--tenant`, `--org`, `--tier`, `--profile`, `--seed`, `--anchor`, `--batch`, `--resume`, `--out-dir`, `--dry-run`, `--scale`, `--allow-non-empty`, `--owners-file`, `--link-existing`, plus module profiles, optional required owners-file, and extra module-specific flags
  - `state.ts` — checkpoint/resume state (`seed-state.json`) with atomic writes, `canonicalJson`, `computeInputsChecksum`, run-mode/resume/collision guards, and `manifest.json`/`catalog.json` output helpers
  - `insert.ts` — Kysely chunked bulk insert (`MAX_PARAMETERS_PER_STATEMENT = 30_000`) with configurable `onConflict`, PostgreSQL session advisory locks (`withPerfSeedLock`), `information_schema.columns` introspection (`inspectTableSchemas`), `countScopedRows` (`scopeMode: 'org' | 'tenant'`, custom predicate, automatic `deleted_at is null`), `countByColumnValues`, and `selectRowsByIds`
  - `encryption.ts` — fail-closed `TenantDataEncryptionService` row encryptor with automatic `jsonb`/`json` ciphertext JSON-encoding (via `inspectTableSchemas` + optional static fallback), unknown-column dropping, plaintext-write refusal, and optional injected custom-field encryption/builder hooks
  - `links.ts` — deterministic cross-module reference loader for `--link-existing` (scoped Postgres table loader with `ORDER BY id` and automatic `deleted_at is null`, upstream `catalog.json` loader, and stable SHA-256 fingerprinting)
  - `index.ts` — clean barrel export
  - `__tests__/` — unit test suites covering `prng`, `options`, `state`, `insert`, `encryption`, and `links`
- Package export entry `./lib/perfSeed` in `packages/shared/package.json`
- Concise library directory entry in `packages/shared/AGENTS.md`

### Non-goals

- Do NOT modify `packages/core/src/modules/{customers,catalog,sales}` (migrating those modules onto the shared kit is tracked for follow-up PRs).
- Zero imports from `@open-mercato/core` or any domain package inside `@open-mercato/shared`.
- No DB migrations, HTTP routes, ACL features, or UI changes.

## Implementation Plan

### Phase 1: Core types, PRNG, and CLI options

- Step 1.1: Create `packages/shared/src/lib/perfSeed/types.ts` with shared types and constants.
- Step 1.2: Create `packages/shared/src/lib/perfSeed/prng.ts` with `sha256` + `mulberry32` PRNG and deterministic UUIDv5 `seedRecordId`.
- Step 1.3: Create `packages/shared/src/lib/perfSeed/options.ts` with reusable zod CLI option parser, anchor date parsing, and owners file reader.

### Phase 2: State, bulk insert, encryption, and cross-module links

- Step 2.1: Create `packages/shared/src/lib/perfSeed/state.ts` with checkpoint/resume state, atomic JSON I/O, checksums, guards, and manifest/catalog helpers.
- Step 2.2: Create `packages/shared/src/lib/perfSeed/insert.ts` with chunked bulk insert, advisory locking, schema introspection, and scoped queries.
- Step 2.3: Create `packages/shared/src/lib/perfSeed/encryption.ts` with fail-closed row encryption, `jsonb`/`json` encoding, and optional custom-field hooks.
- Step 2.4: Create `packages/shared/src/lib/perfSeed/links.ts` with deterministic DB & `catalog.json` reference loaders and SHA-256 fingerprinting.

### Phase 3: Exports, documentation, and comprehensive unit tests

- Step 3.1: Add `packages/shared/src/lib/perfSeed/index.ts`, export entry in `packages/shared/package.json`, and documentation row in `packages/shared/AGENTS.md`.
- Step 3.2: Add comprehensive unit tests in `packages/shared/src/lib/perfSeed/__tests__/` for `prng`, `options`, `state`, `insert`, `encryption`, and `links`.

### Phase 4: Validation

- Step 4.1: Run scoped `@open-mercato/shared` build, typecheck, `perfSeed` Jest tests, lint, logger console check, and AGENTS budget check.

## Risks

- **Fail-closed encryption**: Must never skip encryption on `service.isEnabled()` alone (KMS unhealthy policy must run) and must verify every mapped non-empty field was sealed, including `jsonb`/`json` columns.
- **SQL safety & parameter limits**: Chunked bulk inserts and dynamic schema/table/column queries must strictly use Kysely `sql.table`/`sql.ref`/`sql.id` and stay within 30,000 parameters per statement.
- **Zero core coupling**: `@open-mercato/shared` must remain strictly domain-free with no imports from `@open-mercato/core`.

## Progress

PR: #14210

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Core types, PRNG, and CLI options

- [x] 1.1 Create shared perfSeed types and constants — 59a7e25801f
- [x] 1.2 Create unified sha256 + mulberry32 PRNG and UUIDv5 seedRecordId — 59a7e25801f
- [x] 1.3 Create reusable CLI options parser and owners file loader — 59a7e25801f

### Phase 2: State, bulk insert, encryption, and cross-module links

- [x] 2.1 Create checkpoint/resume state, guards, and manifest/catalog helpers — f532cafff1e
- [x] 2.2 Create chunked bulk insert, advisory locks, schema introspection, and scoped queries — f532cafff1e
- [x] 2.3 Create fail-closed row encryptor with JSONB encoding and custom-field hooks — f532cafff1e
- [x] 2.4 Create deterministic cross-module reference loader and fingerprinting — f532cafff1e

### Phase 3: Exports, documentation, and comprehensive unit tests

- [x] 3.1 Add barrel export, package.json export entry, and AGENTS.md documentation — 9a8e8638cf9
- [x] 3.2 Add comprehensive Jest unit tests for all perfSeed modules — 8105318085f

### Phase 4: Validation

- [x] 4.1 Run scoped validation checks for @open-mercato/shared — 03dfc7d4474
- [x] Post-review fix: harden weighted selection, JSON parse error context, and lock timeout restoration — 03dfc7d4474
