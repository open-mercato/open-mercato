# Execution Plan: Sales Performance Seeder (`mercato sales seed-perf`)

Source doc: .ai/specs/2026-12-21-sales-performance-seeding.md

## Goal

Add the deterministic `mercato sales seed-perf` CLI (`packages/core/src/modules/sales/lib/perfSeed/`) to generate reproducible Sales datasets for `open-mercato/performance-testing`, following the architecture, safety, encryption, and artifact contracts established in #13263 (`customers`) and #13468 (`catalog`).

## Scope

- `packages/core/src/modules/sales/lib/perfSeed/*` — deterministic PRNG, `perf-v1` profile (`XS`/`S`/`M`/`L`), CLI options, checkpoint/resume state, Kysely bulk inserts with advisory locks, `TenantDataEncryptionService` support (including JSONB ciphertext serialization), idempotent setup, order/quote batch generators using `Money`, `manifest.json`/`catalog.json` export, post-seed verification, and orchestration.
- `packages/core/src/modules/sales/cli.ts` — register `seed-perf` (`databaseAccess: 'tenant-or-maintenance'`).
- `packages/core/src/modules/sales/AGENTS.md` and `.ai/specs/2026-12-21-sales-performance-seeding.md` — concise documentation and spec.
- `packages/core/src/modules/sales/lib/perfSeed/__tests__/*` — 6 Jest test suites covering generator parity with `salesCalculationService`, encryption/JSONB sealing, checkpoint/resume, catalog/manifest, verification, and CLI orchestration.

### Non-goals

- No database schema migrations, HTTP API routes, ACL changes, or UI edits.
- No modifications to `open-mercato/performance-testing` (separate repository).

## Risks

- Encrypted `jsonb` columns on `sales_orders`, `sales_quotes`, and `sales_document_addresses` require JSON-encoded ciphertext strings when inserted directly through Kysely so PostgreSQL `jsonb` accepts them and MikroORM decrypts them back cleanly.
- `sales_quotes.acceptance_token` is globally unique across tenants; tokens must derive from tenant/org-scoped deterministic UUIDs to prevent multi-tenant background seeding collisions.
- Financial totals must match `salesCalculationService` (`lib/calculations.ts`), including `0.00` tax amounts on 0% rates and post-adjustment subtotals.

## Implementation Plan

### Phase 1: Seeder Core & Spec

- 1.1 Implement `packages/core/src/modules/sales/lib/perfSeed/` modules (PRNG, profile, types, options, state, insert, encryption, setup, generator, catalog, verify, run).
- 1.2 Wire `seed-perf` into `packages/core/src/modules/sales/cli.ts`, update `packages/core/src/modules/sales/AGENTS.md`, and add `.ai/specs/2026-12-21-sales-performance-seeding.md`.

### Phase 2: Tests & Verification

- 2.1 Add Jest unit test suites in `packages/core/src/modules/sales/lib/perfSeed/__tests__/`.
- 2.2 Run scoped validation (`yarn generate`, `@open-mercato/core` build/typecheck, Jest, ESLint, i18n/logger/money/AGENTS budget checks, built CLI `--dry-run`).
- 2.3 Run authoritative code review pass (`om-auto-review-pr`) and resolve any findings.

## Progress

PR: #13741

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Seeder Core & Spec

- [x] 1.1 Implement `packages/core/src/modules/sales/lib/perfSeed/` modules — `716ae6f9966`
- [x] 1.2 Wire `seed-perf` into `sales/cli.ts`, update `sales/AGENTS.md`, and add spec — `716ae6f9966`

### Phase 2: Tests & Verification

- [x] 2.1 Add Jest unit test suites for `sales/lib/perfSeed` — `716ae6f9966`
- [x] 2.2 Run validation checks and built CLI smoke test — `716ae6f9966`
- [x] 2.3 Complete code review pass and apply any fixes — `76fa955acde`
