# Deterministic WMS performance fixtures

## Summary

`mercato wms seed-perf` generates deterministic, reconciliation-clean Warehouse Management System (WMS) datasets across all 12 `wms_*` tables in dedicated performance-test organizations for `open-mercato/performance-testing`. Built on the shared `@open-mercato/shared/lib/perfSeed` kit, it supports standalone synthetic seeding by default and optional `--link-existing` integration with real Catalog, Sales, and Customers records, emitting `seed-state.json`, `manifest.json`, and `catalog.json` for repeatable k6 benchmarks.

## Problem

WMS queries — inventory balance lookups, availability aggregation (`availabilityCalculation.ts`), FEFO/FIFO/LIFO reservation allocation, operational dashboard KPIs (`loadOperationalDashboard.ts`), ASN receiving, putaway queues, and movement ledger pagination — degrade non-linearly under warehouse, location, SKU, lot, and movement skew. Example data is too small to benchmark these surfaces, and naive bulk inserts easily drift from `verifyBalances` reconciliation, violate partial unique indexes, or fail when tenant encryption (including encrypted `jsonb`) is enabled.

## CLI contract and shared perfSeed integration

Register `seed-perf` in `packages/core/src/modules/wms/cli.ts` (`databaseAccess: 'tenant-or-maintenance'`) delegating to `packages/core/src/modules/wms/lib/perfSeed/run.ts`:

```text
mercato wms seed-perf --tenant <uuid> --org <uuid> --tier XS|S|M|L
  [--profile perf-v1] [--owners-file <path>] [--out-dir <dir>]
  [--seed 42] [--anchor YYYY-MM-DD] [--batch 1000] [--resume]
  [--scale <float>] [--dry-run] [--allow-non-empty]
  [--link-existing] [--catalog-catalog <path>] [--sales-catalog <path>] [--customers-catalog <path>]
```

- **Shared kit (`@open-mercato/shared/lib/perfSeed`)**: reuse the kit's `sha256` + `mulberry32` PRNG and UUIDv5 helpers, PostgreSQL session advisory locks (`wms.seed-perf:scope:<tenantId>:<orgId>` and `wms.seed-perf:output:<outDir>` with `idle_session_timeout = '0'` restored in `finally`), chunked Kysely bulk inserts (`ON CONFLICT (id) DO NOTHING`, <=30,000 params/statement), atomic JSON checkpointing (`seed-state.json`) with `inputsChecksum` validation on `--resume`, and fail-closed `RowEncryptor` with `information_schema.columns` `jsonb` detection.
- **Defaults & exit codes**: `--profile` defaults to `perf-v1`, `--seed` to `42`, `--batch` to `1000` (`1..20000`), `--scale` to `1` (`(0, 100]`), `--out-dir` to `.mercato/perf-seed/wms/<tier>`, and `--anchor` to current UTC date (`YYYY-MM-DD`, preserved from checkpoint on `--resume` if omitted). Exit codes match `customers`/`sales`: `0` ok, `2` usage/validation/precondition error, `3` post-seed verification failure, `4` resumable failure (advisory lock contention or mid-run batch error).
- **Scope & collision guards**: validate `organizationId` belongs to `tenantId` and every `--owners-file` user belongs to `tenantId` before writes (when `--owners-file` is omitted, resolve active tenant users deterministically sorted by `id`, refusing if none exist so `performed_by` / `assigned_to` / `assigned_by` always reference real tenant users). Non-empty WMS tables in scope require `--allow-non-empty` or their matching checkpoint; a fresh run refuses if deterministic primary keys or seeded warehouse codes (`WH-PERF-001`) already exist in scope.
- **`--dry-run`**: computes deterministic target counts for all 12 tables without writing to PostgreSQL (`--link-existing` dry-run still resolves read-only reference pool sizes if DB/catalog files are supplied, or reports standalone counts otherwise).
- **Artifacts in `--out-dir`**:
  - `seed-state.json` — resumable phase cursors (`topology`, `profiles`, `lots`, `asns`, `movements`, `balances`, `reservations`, `assignments`), per-table counts, baseline counts, run identity, and SHA-256 `inputsChecksum`.
  - `manifest.json` — run identity, `checksum`, exact seeded counts across all 12 tables, `references` provenance block (mode, sources, pool counts, `poolChecksum`), and timing.
  - `catalog.json` — bounded deterministic pools (`catalogArrayCap = 2000`) for k6 journeys: warehouses (primary, hot, active, inactive), zones, locations (reservable bins/slots, staging, dock), hot/tracked/low-stock variant IDs and SKUs, lot IDs/numbers (available, expiring-soon, past-due, hold/quarantine), balance IDs, reservations (active reserved/allocated, aging, checkout, fulfilled, released), sales order assignments, ASNs (by status + reference numbers), putaway tasks (by status), owners, and `searchTerms` (`unique`, `prefix`, `common`, `noMatch`) matching `wms/search.ts`.

## Frozen profile (`perf-v1`) and deterministic volumes

At `--scale 1` (standalone mode), `perf-v1` freezes deterministic row targets across all 12 WMS tables in topological FK order (`historyDays = 180`, `recentWindowDays = 7`):

| Insertion phase & table | Entity ID | XS | S | M | L | Deterministic structure & skew |
|---|---|---:|---:|---:|---:|---|
| 1. `wms_warehouses` | `wms:warehouse` | 2 | 4 | 8 | 16 | Exactly 1 primary (`is_primary = true`, `is_active = true`, full address); 1 inactive on `S`/`M`/`L` (`is_primary = false`). Top 25% hot warehouses hold ~60% of stock/activity. |
| 1. `wms_warehouse_zones` | `wms:warehouse_zone` | 6 | 16 | 40 | 96 | 3 / 4 / 5 / 6 zones per warehouse (`RCV`, `PICK`, `BULK`, `COLD`, `SER`, `RET`) with deterministic `priority` (`0..50`). |
| 1. `wms_warehouse_locations` | `wms:warehouse_location` | 80 | 400 | 2,000 | 8,000 | Per warehouse: 2 `dock` + 2 `staging` (non-reservable) + acyclic tree `zone -> aisle -> rack -> bin/slot` (inserted parent-first); hot fast-pick bins receive Zipf-skewed traffic. |
| 2. `wms_product_inventory_profiles` | `wms:product_inventory_profile` | 150 | 1,200 | 6,000 | 24,000 | 1 product-level profile (`catalog_variant_id = null`) per product (`100`/`800`/`4,000`/`16,000` products, 2 variants/product -> `200`/`1,600`/`8,000`/`32,000` variants) plus variant-level override profiles for 50% of products. Tracking mix across variants: 60% standard (`fifo`/`lifo`), 20% lot+expiration (`fefo`), 10% lot-only (`fifo`/`lifo`), 10% serial-tracked (`fifo`). |
| 3. `wms_inventory_lots` | `wms:inventory_lot` | 300 | 2,400 | 12,000 | 48,000 | 5 lots per lot/expiration-tracked variant (30% of variants). Status mix: 74% `available` (incl. 15% expiring within 30d of `anchor` for `expiringSoon`), 10% `expired` (`expires_at < startOfUtcDay(anchor)` for `pastDue`), 10% `hold`, 6% `quarantine`. |
| 4. `wms_asns` | `wms:asn` | 50 | 400 | 2,000 | 8,000 | Status mix: 10% `draft`, 20% `in_transit`, 25% `received`, 45% `closed`. 50% carry deterministic `source_key`; `expected_at` spans `anchor - 90d .. anchor + 30d`. |
| 4. `wms_receiving_lines` | `wms:receiving_line` | 200 | 1,600 | 8,000 | 32,000 | Average 4 lines/ASN (bucketed 1–12). `draft`/`in_transit` ASNs stay `qc_status = 'pending'` (`received_qty = 0`); `received`/`closed` split 92% `passed` / 8% `failed` (with `rejection_reason`) and populate `applied_receive_idempotency_keys`. |
| 5. `wms_putaway_tasks` | `wms:putaway_task` | 150 | 1,200 | 6,000 | 24,000 | Backed by QC-passed receiving lines. Status mix: 25% `open`, 15% `in_progress`, 52% `done`, 8% `cancelled`. `source_location_id` is `staging`; `target_location_id` is always reservable storage (never `staging`/`dock`, nullable on unassigned `open`). Serial receipts emit quantity-1 tasks with `serial_number`. |
| 6. `wms_inventory_movements` | `wms:inventory_movement` | 2,400 | 24,000 | 120,000 | 480,000 | Historical ledger spanning 180 days (6-month trend + `anchor`-day moves for `todaysMoves`). Mix: `receipt` (~32%), `putaway` (~18%), `pick`/`pack`/`ship` (~28%), `transfer` (~10%), `adjust`/`cycle_count` (~8%, signed deltas), `return_receive` (~4%). |
| 7. `wms_inventory_balances` | `wms:inventory_balance` | 600 | 6,000 | 30,000 | 120,000 | ~3 location buckets per active variant with Zipf SKU skew (top 10% hot SKUs span up to 12 bins/lots; ~12% below `reorder_point` and ~5% below `safety_stock` for dashboard KPIs). Includes staging balances backing `open`/`in_progress` putaway tasks and quantity-1 serial buckets. |
| 8. `wms_inventory_reservations` | `wms:inventory_reservation` | 300 | 3,000 | 15,000 | 60,000 | Status mix: 45% `active` (30% `allocationState: 'reserved'`, 15% `'allocated'`, incl. ~15% aging >7d for `agingReservations`), 35% `fulfilled`, 20% `released`. Source types: 75% `order`, 10% `checkout` (with `expires_at`), 10% `transfer`, 5% `manual`. |
| 8. `wms_sales_order_warehouse_assignments` | `wms:sales_order_warehouse_assignment` | 200 | 2,000 | 10,000 | 40,000 | 1 unique active row per assigned `sales_order_id`, aligned with `warehouse_id` of every `source_type = 'order'` reservation for that order. |

For small `--scale` values (e.g. integration tests at `--scale 0.05`), structural minimums are enforced: >=1 active primary warehouse, >=2 zones, >=1 `dock`, >=1 `staging`, and >=4 reservable storage locations, with transactional counts scaled proportionally while preserving exact ledger/reservation parity.

## Cross-module reference modes

WMS avoids direct ORM/SQL foreign keys to other modules (`catalog`, `sales`, `customers`). `mercato wms seed-perf` supports two deterministic reference modes:

1. **Standalone mode (default)**:
   - Generates deterministic UUIDv5 `catalog_product_id`, `catalog_variant_id`, `sales_order_id`, and `vendor_id` (populated on 80% of ASNs, `null` on 20% to exercise both branches of `wms_asns_org_vendor_expected_idx`) from `idNamespace(profile, seed, scope)`.
   - Zero cross-module database prerequisites: runs in one command for isolated WMS benchmarks and CI tests.
   - `wms_sales` and `wms_customers` subscribers are bypassed during direct bulk inserts (no event bus emission), so synthetic IDs never trigger failing cross-module lookups during seeding.

2. **Linked mode (`--link-existing`)**:
   - Loads real, non-deleted, `(tenantId, organizationId)`-scoped references deterministically sorted ascending by `id`:
     - **Catalog**: `catalog_products` + `catalog_product_variants` (preserving `(product_id, variant_id, sku)` pairs), or from `--catalog-catalog <path>` verified against the target DB scope.
     - **Sales**: `sales_orders` (preferring confirmed non-fulfilled orders for active reservations and fulfilled/cancelled orders for terminal reservations), or from `--sales-catalog <path>` verified against the target DB scope.
     - **Customers (optional)**: `customer_entities` (or `--customers-catalog <path>`) for `wms_asns.vendor_id` when present in scope; falls back to `null` if no customer/vendor rows exist.
   - Refuses with exit code `2` when `--link-existing` finds zero active `catalog_product_variants` or zero `sales_orders` in scope, or when a supplied upstream `catalog.json` has a mismatched `tenantId`/`organizationId`.
   - When the real pool is smaller than the tier target, caps unique-indexed entities (`wms_product_inventory_profiles`, `wms_sales_order_warehouse_assignments`) to `min(target, poolSize)` and cycles variants across remaining movements/ASNs deterministically so partial unique indexes never collide.
   - **Determinism & resume safety**: hashes the canonical sorted reference pool IDs (`poolChecksum = sha256(canonicalJson({ mode, products, variants, orders, vendors }))`) into `inputsChecksum` in `seed-state.json` and records `{ mode, sources, poolCounts, poolChecksum }` in `manifest.json`. Any drift in the linked pool fails `--resume` closed (exit code `2`).

## Domain invariants, encryption, and post-seed verification

- **Ledger-to-balance & reservation parity**:
  - `wms_inventory_balances.quantity_on_hand` is derived directly from the generated `wms_inventory_movements` stream using the exact sign rule of `recomputeBalanceFromMovements` (`+quantity` on `location_to_id`, `-quantity` on `location_from_id`; `adjust` and `cycle_count` carry signed deltas on `location_to_id` with `location_from_id = null`; `ship` carries positive quantity on `location_from_id` with `location_to_id = null`). Every movement enforces `received_at <= performed_at`, preserving the originating receipt timestamp on downstream `putaway`/`pick`/`pack`/`ship`/`transfer`/`adjust`/`cycle_count` movements so FIFO/LIFO `sortBucketsForStrategy` and `wms_inventory_movements_variant_received_at_idx` behave accurately.
  - Every `active` `wms_inventory_reservations` row populates `metadata.allocatedBuckets` (`[{ balanceId, locationId, lotId, serialNumber, quantity }]`) and `metadata.allocationState` (`'reserved' | 'allocated'`) pointing exclusively to reservable locations (never `dock`/`staging`) and eligible lots (`status = 'available'`, not expired). Summing active buckets equals `quantity_reserved` and `quantity_allocated` on each balance, with `quantity_on_hand >= quantity_reserved + quantity_allocated >= 0`.
  - **`quantity_available` generated column**: `wms_inventory_balances.quantity_available` is `GENERATED ALWAYS AS (quantity_on_hand - quantity_reserved - quantity_allocated) STORED NOT NULL` (`Migration20260707180000.ts`). Bulk inserts MUST omit `quantity_available`; verification asserts `quantity_available = quantity_on_hand - quantity_reserved - quantity_allocated >= 0`.
- **Unique & partial unique index compliance** (all 13 unique partial indexes across the 12 tables):
  - `wms_warehouses_org_code_unique_idx` (`organization_id, code`) and `wms_warehouses_org_primary_unique_idx` (`organization_id` where `is_primary = true`, plus `is_active = true`). Under `--allow-non-empty`, if scope already has an active primary warehouse, set all newly seeded perf warehouses `is_primary = false` and hash that flag into `inputsChecksum` so `--resume` stays deterministic without violating the partial unique index.
  - `wms_warehouse_zones_warehouse_code_unique_idx` (`warehouse_id, code`) and `wms_warehouse_locations_warehouse_code_unique_idx` (`warehouse_id, code`).
  - `wms_inventory_profiles_product_unique_idx` (`organization_id, catalog_product_id` where `catalog_variant_id is null`) and `wms_inventory_profiles_variant_unique_idx` (`organization_id, catalog_variant_id` where `catalog_variant_id is not null`).
  - `wms_inventory_lots_variant_lot_unique_idx` (`organization_id, catalog_variant_id, lot_number`).
  - `wms_inventory_balances_serial_unique_idx` (`organization_id, warehouse_id, location_id, catalog_variant_id, serial_number` where `serial_number is not null`).
  - `wms_inventory_reservations_idempotency_unique_idx` (`organization_id, idempotency_key` where `status = 'active'`), `wms_inventory_movements_idempotency_unique_idx` (`organization_id, idempotency_key`), `wms_asns_org_source_key_unique_idx` (`organization_id, source_key`), and `wms_putaway_tasks_org_putaway_key_unique_idx` (`organization_id, putaway_key` where `status <> 'cancelled'`; `cancelled` rows set `putaway_key = null`).
  - `wms_sowa_org_order_unique_idx` (`organization_id, sales_order_id`).
- **Tracking, lot dates, and UoM dictionaries**:
  - `track_expiration = true` requires `default_strategy = 'fefo'` and `track_lot = true`.
  - Lot dates satisfy `manufactured_at <= best_before_at <= expires_at`.
  - Serial-tracked balances, movements, reservations, and putaway tasks carry non-null `serial_number` and unit quantities (`1.0000` per serial unit; receiving lines carry `serial_numbers` array of length `received_qty`).
  - Setup ensures valid canonical UoM codes matching `REFERENCE_UNIT_CODES` (`pc`, `kg`, `l`, `m`, `m2`, `m3`) plus packaging codes (`box`, `pallet`) exist in the organization's `measurement_units` dictionary (reusing existing entries idempotently) and uses only those codes in `default_uom`.
- **Encryption at rest (fail-closed, incl. `jsonb`)**:
  - When `isTenantDataEncryptionEnabled()` is true, pass every row of all 12 WMS entities through the shared `RowEncryptor` using `TenantDataEncryptionService`. Refuse unsealed mapped non-empty values before insert, and JSON-encode ciphertext strings for all `jsonb` columns (`metadata` on all 12 tables, `wms_warehouse_locations.constraints`, `wms_receiving_lines.serial_numbers`, and `wms_receiving_lines.applied_receive_idempotency_keys`) discovered via `information_schema.columns` with a static fallback map.
- **Post-seed verification and reindexing**:
  - Verify scoped row counts across all 12 tables against `baseline + seeded`, run `verifyBalances(em, scope, { warehouseId })` across every seeded warehouse (so `--allow-non-empty` checks 100% of seeded balances without false positives from unrelated pre-existing warehouses) asserting **0 drift rows**, verify `quantity_available >= 0`, verify sampled decrypted round-trip reads via `findWithDecryption`, and verify ciphertext shape at rest for any active encryption maps.
  - Print follow-up reindex commands covering the 6 entities registered in `wms/search.ts` (`warehouse`, `warehouse_location`, `product_inventory_profile`, `inventory_lot`, `asn`, `putaway_task`) and query index:
    - `yarn mercato search reindex --tenant <tenantId> --org <orgId> --force`
    - `yarn mercato query_index reindex --tenant <tenantId> --force`

## Contracts and compatibility

- **Additive CLI only**: adds `seed-perf` to `packages/core/src/modules/wms/cli.ts` (`databaseAccess: 'tenant-or-maintenance'`). Introduces zero database migrations, zero HTTP API route changes, zero ACL feature changes, zero event schema changes, and zero UI changes.
- **No `wms_sales` / `wms_customers` runtime coupling**: the seeder lives in `packages/core/src/modules/wms/lib/perfSeed/` and never statically imports `wms_sales`, `wms_customers`, `catalog`, or `sales` services. Optional `--link-existing` reads target tables strictly by scoped SQL queries or upstream `catalog.json` files.
- **Privacy & actor attribution**: respects `wms/privacy.ts` by populating actor columns (`wms_inventory_movements.performed_by`, `wms_putaway_tasks.assigned_to`, `wms_sales_order_warehouse_assignments.assigned_by`) only with validated tenant user UUIDs.

## Risks and verification

| Risk | Severity | Affected area | Mitigation and verification | Residual risk |
|---|---|---|---|---|
| Explicit insert into `wms_inventory_balances.quantity_available` fails on PostgreSQL `GENERATED ALWAYS` column | High | `wms_inventory_balances` bulk insert | Exclude `quantity_available` from generated row payloads and verify schema columns via `information_schema.columns`; covered in `insert.test.ts` and PostgreSQL integration test. | Low — column exclusion is static and schema-checked. |
| Movement ledger or active reservation metadata drifts from `wms_inventory_balances` | High | `wms_inventory_balances`, `wms_inventory_movements`, `wms_inventory_reservations`, `verifyBalances` | Derive `quantity_on_hand` directly from emitted movements and `quantity_reserved`/`quantity_allocated` from active `metadata.allocatedBuckets`; run `verifyBalances` in post-seed `verify.ts` and unit/integration tests asserting 0 drift rows. | Low — deterministic builder + mandatory post-seed reconciliation. |
| Partial unique index collisions on fresh re-run, `--allow-non-empty`, `--scale`, or small `--link-existing` pools | High | All 13 unique partial indexes (`wms_warehouses`, `wms_product_inventory_profiles`, `wms_sowa_*`, idempotency/putaway/source keys) | Derive deterministic tenant/org-scoped UUIDv5 IDs and keys, pre-check scope collisions before writes, skip setting `is_primary = true` when a primary warehouse already exists under `--allow-non-empty`, cap unique-indexed rows to `min(target, poolSize)` in `--link-existing`, null `putaway_key` on `cancelled` tasks; verified in `generator.test.ts` and PostgreSQL integration test. | Low — tested against real PostgreSQL indexes. |
| Cross-tenant organization, owner, or upstream `catalog.json` leakage | High | Tenant isolation (`scope`, `--owners-file`, `--link-existing`) | Validate org-in-tenant and owners-in-tenant before acquiring writes, scope every SQL query by `(tenant_id, organization_id)`, and reject mismatched `catalog.json` scopes with exit code `2`; verified in PostgreSQL integration test. | Low — fail-fast pre-write guards. |
| Encrypted `jsonb` columns fail PostgreSQL inserts or KMS errors leak plaintext | High | Tenant encryption (`RowEncryptor`, `jsonb` columns) | Reuse fail-closed `RowEncryptor` with `information_schema.columns` `jsonb` detection + static WMS `jsonb` fallback and post-seed ciphertext/decrypt checks; verified in `encryption.test.ts` and encrypted PostgreSQL integration test. | Low — fail-closed before insert. |
| Interruption between batch commit and `seed-state.json` write or linked-pool drift before `--resume` | Medium | Checkpoint/resume (`seed-state.json`, advisory locks) | Commit each batch with deterministic UUIDv5 PKs (`ON CONFLICT (id) DO NOTHING`) before atomic checkpoint rename; hash linked reference pool into `inputsChecksum`; covered in `state.test.ts`, `run.test.ts`, and PostgreSQL resume test. | Low — idempotent replay verified under simulated crash. |
| Seeded records invisible in WMS search/list screens without reindexing | Low | `wms/search.ts` (6 entities), `query_index` | Emit exact reindex commands at end of run and verify API/list reads in integration coverage. | Low — documented operational step matching `customers`/`sales`. |

## Testing requirements

Per `.ai/qa/AGENTS.md` and the `sales`/`customers` perfSeed standard, the implementation PR must ship both unit and PostgreSQL integration coverage (no new HTTP/UI paths are added by this CLI, so integration coverage verifies CLI execution against PostgreSQL plus read-back through existing WMS API endpoints):

1. **Unit tests** (`packages/core/src/modules/wms/lib/perfSeed/__tests__/`):
   - `options.test.ts` — CLI flag parsing, `--link-existing` and catalog path options, validation errors (exit `2`).
   - `generator.test.ts` — determinism for identical inputs, tier counts across `XS`/`S`/`M`/`L` and small `--scale`, exact movement-to-balance and reservation-to-balance parity (`recomputeBalanceFromMovements`), FEFO/expiration and lot date invariants, non-reservable `dock`/`staging` exclusion, serial quantity-1 rules, and unique key uniqueness.
   - `state.test.ts` — checkpoint schema validation, `--resume` identity/anchor preservation, `inputsChecksum` mismatch refusal (including linked reference pool drift).
   - `encryption.test.ts` — fail-closed refusal on unsealed fields and `jsonb` ciphertext encoding (`metadata`, `constraints`, `serial_numbers`, `applied_receive_idempotency_keys`).
   - `catalog.test.ts` — deterministic `manifest.json` checksum, `references` provenance block, and bounded `catalog.json` pools.
   - `run.test.ts` & `verify.test.ts` — dry-run output, advisory lock contention (exit `4`), non-empty scope guards, interrupted batch replay, and verification failure handling (exit `3`).
2. **PostgreSQL integration tests** (`packages/core/src/modules/wms/__integration__/TC-WMS-SEED-PERF-001.spec.ts` or colocated `*.postgres.test.ts` + Playwright API read-back spec):
   - Self-contained setup creating a dedicated test organization (cleaned up in `finally`), never relying on seeded demo data.
   - Standalone mode (`--tier XS --scale 0.05`): verifies all 12 table counts match `manifest.json`, `mercato wms verify-balances` reports 0 drift rows, `quantity_available` matches generated formula, `--resume` is idempotent with 0 added rows, and existing WMS read APIs (`/api/wms/warehouses`, `/api/wms/inventory/balances`, `/api/wms/asns`, `/api/wms/putaway-tasks`, `/api/wms/dashboard/operational`) return seeded records and KPIs cleanly.
   - `--link-existing` mode: creates real `catalog_products`/`catalog_product_variants` and `sales_orders` fixtures in the test org, runs `mercato wms seed-perf --link-existing`, verifies `wms_product_inventory_profiles`, `wms_inventory_balances`, `wms_inventory_reservations`, and `wms_sales_order_warehouse_assignments` reference the exact real IDs, verifies `manifest.json` `references.poolChecksum`, and verifies empty-pool refusal (exit `2`) and pool-drift `--resume` refusal (exit `2`).
   - Security & encryption: verifies foreign-tenant org/owner refusal (exit `2`, zero rows written) and active encryption-map sealing + decrypted round-trip reads (including `jsonb` fields).

## Compliance

- No database schema changes, migrations, new dependencies, ACL changes, or breaking changes to existing CLI/HTTP/event contracts (`BACKWARD_COMPATIBILITY.md`).
- Uses `@open-mercato/shared/lib/perfSeed`, tenant/organization-scoped queries, `TenantDataEncryptionService`, `wms/privacy.ts` actor rules, telemetry error reporting (`reportTelemetryError`), and auto-discovered `cli.ts` registration (`yarn generate`).
- Depends on `@open-mercato/shared/lib/perfSeed` landing before the implementation PR (`packages/core/src/modules/wms/lib/perfSeed/`).

## Changelog

- 2026-12-23. Authored specification for `mercato wms seed-perf` deterministic performance fixtures (spec-only).
