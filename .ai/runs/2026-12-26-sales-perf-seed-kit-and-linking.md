# Sales perfSeed Shared Kit Migration & `--link-existing`

**Goal:** Migrate `packages/core/src/modules/sales/lib/perfSeed/` onto `@open-mercato/shared/lib/perfSeed` and add optional `--link-existing` cross-module linking (plus optional `--customers-catalog` and `--catalog-catalog` upstream filters matching PR #14229) so `mercato sales seed-perf` supports both standalone benchmarks and integrated `customers -> catalog -> sales -> wms` benchmarks.

**Source doc:** `.ai/specs/2026-12-21-sales-performance-seeding.md`
**Reference PRs:** #14210 (`@open-mercato/shared/lib/perfSeed`), #14229 (WMS `--link-existing` conventions)

## Scope

- `packages/core/src/modules/sales/lib/perfSeed/`:
  - Replace duplicated infrastructure (`prng.ts`, `options.ts`, `state.ts`, `insert.ts`, `encryption.ts`, shared types in `types.ts`, canonical JSON / manifest checksum helpers in `catalog.ts`) with imports and thin wrappers from `@open-mercato/shared/lib/perfSeed`.
  - Add `links.ts` to deterministically load scoped real customers (with `customer_people` / `customer_companies` / `customer_addresses` and fail-closed decryption when tenant encryption is enabled) and real catalog products/variants (with `catalog_product_variant_prices` / UoMs), honoring optional `--customers-catalog` and `--catalog-catalog` JSON candidate pools.
  - Wire `referenceMode` (`standalone` | `linked`), `linkedCustomers`, `linkedProducts`, and `linkedReferences` into `GeneratorContext`, `generator.ts`, `state.ts`, `catalog.ts`, `verify.ts`, and `run.ts`.
  - Keep standalone behavior unchanged when `--link-existing` is omitted.
- `packages/core/src/modules/sales/lib/perfSeed/__tests__/`: update tests for shared kit wrappers and add `links.test.ts`.
- Docs: `.ai/specs/2026-12-21-sales-performance-seeding.md`, `packages/core/src/modules/sales/AGENTS.md`.

## Non-goals

- Do not modify `customers`, `catalog`, `wms`, or `packages/shared/src/lib/perfSeed/`.
- No DB schema migrations, HTTP API routes, ACL changes, or UI edits.

## Risks

- **Encrypted customer data in `customer_snapshot`:** Under `TENANT_DATA_ENCRYPTION=true`, raw Kysely reads return ciphertext; `links.ts` must decrypt `customer_entities`, `customer_people`, `customer_companies`, and `customer_addresses` via `TenantDataEncryptionService` (fail-closed if unavailable) before snapshots are constructed and re-encrypted by sales.
- **Portable `inputsChecksum` & `manifest.json`:** Omit machine-local absolute `catalogPath` from both `inputsChecksum` and `manifest.json` `linkedReferences`, matching PR #14229.
- **Missing upstream data with `--link-existing`:** Fail clearly with an actionable error when the target scope has zero eligible customers or products; never silently fall back to synthetic UUIDs.
- **Calculation parity:** Linked products must preserve `Money` precision and `salesCalculationService` parity.

## Progress

PR: #14392

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Migrate infrastructure to shared perfSeed kit

- [x] 1.1 Migrate `types.ts`, `prng.ts`, `options.ts`, `state.ts`, `insert.ts`, `encryption.ts`, and `catalog.ts` onto `@open-mercato/shared/lib/perfSeed` — `0edde33b875`
- [x] 1.2 Add `--link-existing`, `--customers-catalog`, and `--catalog-catalog` options in `options.ts` — `0edde33b875`

### Phase 2: Add `--link-existing` loader and generator wiring

- [x] 2.1 Implement `links.ts` with deterministic scoped customer/product loaders, decryption, and upstream catalog extraction — `0edde33b875`
- [x] 2.2 Wire `referenceMode`, linked pools, `inputsChecksum` fingerprinting, and `manifest.json` `linkedReferences` into `generator.ts`, `state.ts`, `catalog.ts`, `verify.ts`, and `run.ts` — `0edde33b875`

### Phase 3: Tests, documentation, and verification

- [x] 3.1 Update existing unit tests and add `links.test.ts` covering standalone and `--link-existing` modes — `0edde33b875`
- [x] 3.2 Update `.ai/specs/2026-12-21-sales-performance-seeding.md` and `packages/core/src/modules/sales/AGENTS.md` — `0edde33b875`
- [x] 3.3 Run scoped validation checks and `sales seed-perf --dry-run` smoke check — `0edde33b875`
