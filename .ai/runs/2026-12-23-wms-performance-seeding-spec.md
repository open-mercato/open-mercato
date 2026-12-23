# Execution Plan — WMS Performance Seeding Specification

Source doc: `.ai/specs/2026-12-23-wms-performance-seeding.md`

## Goal

Author a concise, implementation-ready specification at `.ai/specs/2026-12-23-wms-performance-seeding.md` for `mercato wms seed-perf` and deliver it in a ready spec-only PR against `main`.

## Scope

- Create `.ai/specs/2026-12-23-wms-performance-seeding.md` following the concise format and conventions of `.ai/specs/2026-12-21-sales-performance-seeding.md`, `.ai/specs/2026-12-21-customers-performance-seeding.md`, and `.ai/specs/AGENTS.md`.
- Ground every table, index, foreign key, generated column, status enum, reconciliation invariant, search entity, and privacy declaration in the real `packages/core/src/modules/wms/`, `wms_sales/`, and `wms_customers/` codebase.
- Define:
  1. CLI contract (`mercato wms seed-perf`, `databaseAccess: 'tenant-or-maintenance'`) built on `@open-mercato/shared/lib/perfSeed`.
  2. Frozen `perf-v1` profile with deterministic counts per tier (`XS`, `S`, `M`, `L`) across all 12 WMS tables and realistic skew/distributions.
  3. Dual cross-module reference mode (default standalone synthetic IDs vs optional `--link-existing` loading real `catalog_products`/`catalog_product_variants`/`sales_orders` or upstream `catalog.json` with pool hashing in `inputsChecksum` and `manifest.json`).
  4. Domain invariants, risks, encryption at rest, post-seed verification + reindexing, and required unit + PostgreSQL integration tests.

### Non-goals

- Do not implement `packages/core/src/modules/wms/lib/perfSeed/` or modify `packages/core/src/modules/wms/cli.ts`.
- Do not modify any runtime code, database migrations, schemas, ACLs, translations, or UI files.

## Implementation Plan

### Phase 1: Author and audit specification

- Step 1.1: Write `.ai/specs/2026-12-23-wms-performance-seeding.md` covering CLI contract, shared `perfSeed` integration, frozen `perf-v1` tier counts and distributions across all 12 WMS tables, dual cross-module reference modes, domain invariants, risks, compatibility, compliance, and unit + PostgreSQL integration test matrix.
- Step 1.2: Cross-check the spec against all 12 WMS entities/migrations, `inventoryReconciliation.ts`, `inventoryPolicy.ts`, `validators.ts`, `search.ts`, `privacy.ts`, `wms_sales`, `wms_customers`, `.ai/specs/AGENTS.md`, and `.ai/qa/AGENTS.md`, fixing any discrepancy.

### Phase 2: Docs-only validation and PR finalization

- Step 2.1: Run docs-only validation checks (spec filename convention check and full diff audit confirming zero runtime code edits) and finalize PR body, labels, authoritative design review, and ready promotion.

## Risks

- Spec drift against actual WMS constraints or reconciliation logic (mitigated by verifying every table, partial unique index, generated column, and `verifyBalances` formula directly in `packages/core/src/modules/wms/`).
- Spec drift against the upcoming `@open-mercato/shared/lib/perfSeed` kit (mitigated by aligning flags, PRNG, advisory lock, checkpoint/resume, fail-closed encryption, and artifact contracts with the existing `sales` and `customers` seeders).

## Progress

PR: #14206

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Author and audit specification

- [x] 1.1 Write `.ai/specs/2026-12-23-wms-performance-seeding.md` — 7aba4ba6350
- [x] 1.2 Cross-check spec against WMS schema, invariants, and spec/QA guidelines — 7aba4ba6350

### Phase 2: Docs-only validation and PR finalization

- [x] 2.1 Run docs-only validation checks and diff audit — ffc625229df
- [x] Post-review fix: clarify verifyBalances warehouse scoping, received_at <= performed_at, and standalone ASN vendor_id — 9d4b6f12d44
