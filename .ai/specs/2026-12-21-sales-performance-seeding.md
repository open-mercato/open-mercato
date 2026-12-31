# Deterministic Sales performance fixtures

## Summary

`yarn perf:seed sales` creates repeatable Sales datasets in dedicated performance-test organizations for `open-mercato/performance-testing`. It emits `manifest.json` and `catalog.json` alongside a resumable `seed-state.json` checkpoint so benchmark runs can verify inputs and drive k6 journeys.

## Problem

Example sales data is too small to benchmark orders, quotes, fulfillment, billing, payments, returns, search, and list filtering under realistic skew. Teams need deterministic volumes, multi-currency financial consistency, and encryption-at-rest support (including encrypted JSONB snapshots).

## Implementation

- Select the frozen `perf-v1` profile, a tier (`XS`: 500 orders / 200 quotes, `S`: 5,000 / 2,000, `M`: 25,000 / 10,000, `L`: 100,000 / 40,000), a seed, an anchor date, and optional `--scale`. Use `--dry-run` to preview deterministic counts without touching the database.
- Validate the organization (and any supplied `--owners-file` users) against the tenant before writing. Non-empty scopes require `--allow-non-empty` or their original checkpoint; a fresh run refuses to collide with an existing `(profile, seed)` in the same scope.
- Seed channels, shipping methods, delivery windows, payment methods, tax rates, document tags, settings, sequences, and status dictionaries idempotently in setup.
- Generate orders (with bucketed line counts, adjustments, shipments, shipment items, invoices, invoice lines, returns, return lines, credit memos, credit memo lines, payments, payment allocations, addresses, notes, and tag assignments) followed by quotes (including converted quotes linked to orders and globally unique tenant-scoped `acceptance_token` values). Compute all line and document totals using `Money` (`@open-mercato/shared/lib/money`) matching `salesCalculationService`.
- Shared infrastructure (`prng`, `options`, `state`, `insert`, `encryption`, `types`, canonical JSON / manifest checksum helpers) delegates to `@open-mercato/shared/lib/perfSeed`.
- By default (`standalone` mode), generate deterministic synthetic customers and products so isolated Sales benchmarks run solo in one command.
- With `--link-existing` (and optional `--customers-catalog <path>` / `--catalog-catalog <path>` JSON candidate filters), deterministically load active, non-deleted, tenant/org-scoped customers (`customer_entities` + `customer_people` / `customer_companies` / `customer_addresses`) and catalog variants (`catalog_product_variants` + `catalog_products` + `catalog_product_variant_prices`). Decrypt customer fields via `TenantDataEncryptionService` when encryption is enabled (fail-closed if unavailable) before snapshots are built and re-encrypted by Sales. Fail with an actionable usage error when either pool is empty (never fall back to synthetic UUIDs). Hash the sanitized linked pool fingerprints into `inputsChecksum` (omitting machine-local `catalogPath`) and record `linkedReferences` in `manifest.json`.
- Commit each batch with deterministic UUIDv5 primary keys (`ON CONFLICT (id) DO NOTHING`) before updating `seed-state.json`. Serialize runs with PostgreSQL session advisory locks and verify `inputsChecksum` on `--resume`.
- Honor `TenantDataEncryptionService` when enabled, fail closed if any mapped field is not sealed, and JSON-encode encrypted ciphertext strings for PostgreSQL `jsonb` columns so MikroORM round-trips decrypt cleanly.
- Verify scoped counts, decrypted round-trip reads, and ciphertext at rest. Populate search and query indexes afterwards via `mercato search reindex` and `mercato query_index reindex`.

## Contracts and compatibility

The CLI command is additive (`databaseAccess: 'tenant-or-maintenance'`). It writes existing Sales tables and introduces no schema, HTTP, ACL, or UI changes. Output directory artifacts: `seed-state.json`, `manifest.json`, and `catalog.json`.

## Risks and verification

| Risk | Mitigation and verification |
|---|---|
| Encrypted JSONB snapshots fail PostgreSQL `jsonb` parsing on direct Kysely inserts | Detect `jsonb`/`json` columns via `information_schema.columns` (with static fallback) and JSON-encode sealed ciphertext strings; verified in `encryption.test.ts` and `verify.ts`. |
| Multi-tenant background seeding collides on globally unique `sales_quotes.acceptance_token` | Derive tokens from tenant/org-scoped UUIDv5 quote IDs; verified in `generator.test.ts`. |
| Order/quote financial totals drift from `salesCalculationService` or 0% tax writes non-zero amounts | Compute via `Money` and verify parity against `createSalesCalculationRegistry().calculateDocument` in `generator.test.ts`. |
| Interruption between batch commit and checkpoint write | Replay deterministic UUIDv5 IDs with `ON CONFLICT (id) DO NOTHING` and verify counts; covered in `state.test.ts` and `run.test.ts`. |

## Compliance

No schema, dependency, access-control, or existing CLI changes. Uses scoped lookups, `TenantDataEncryptionService`, `Money`, telemetry error reporting, and generated CLI registration.

## Changelog

- 2026-12-21. Added `yarn perf:seed sales` deterministic performance seeder and unit test suite.
- 2026-12-26. Migrated `sales/lib/perfSeed` onto `@open-mercato/shared/lib/perfSeed` and added optional `--link-existing` (`--customers-catalog`, `--catalog-catalog`) cross-module linking matching WMS (#14229).

## Migration & Backward Compatibility (move to perf-seed)

The seeder moved from `core` to the private `@open-mercato/perf-seed` package and `mercato sales seed-perf` was
removed without a deprecation bridge: it never shipped in a tagged release or a published npm build.
Maintainer-approved exception to `BACKWARD_COMPATIBILITY.md` category 13.
