# Deterministic WMS performance fixtures

> **Status:** Ready for implementation (blocked on PR #14210 — `@open-mercato/shared/lib/perfSeed`)

## TLDR

**Key Points:**
- `yarn perf:seed wms` generates deterministic, reconciliation-clean Warehouse Management System (WMS) datasets across all 12 `wms_*` tables in dedicated performance-test organizations for `open-mercato/performance-testing`.
- Built on `@open-mercato/shared/lib/perfSeed`, supporting standalone synthetic seeding by default and optional `--link-existing` integration with real Catalog, Sales, and Customers records, emitting `seed-state.json`, `manifest.json`, and `catalog.json`.

**Scope:**
- Additive CLI command `seed-perf` in `packages/core/src/modules/wms/cli.ts` delegating to `packages/perf-seed/src/modules/wms/lib/`.
- Frozen `perf-v1` tier profile (`XS`/`S`/`M`/`L`), resumable chunked Kysely bulk inserts, fail-closed tenant encryption (including `jsonb`), bidirectional post-seed reconciliation, and unit + PostgreSQL integration tests.
- Zero database migrations, zero HTTP API/UI/ACL/event changes, and zero static imports from `catalog`, `sales`, `customers`, `wms_sales`, or `wms_customers`.

**Concerns:**
- Implementation depends on the shared `@open-mercato/shared/lib/perfSeed` kit landing first (PR #14210, Phase 0).
- Direct bulk inserts intentionally bypass the WMS command bus (documented Command-Pattern Exception below).

---

## Overview

`yarn perf:seed wms` provides repeatable, realistic high-volume WMS fixtures for k6 load testing and query-plan profiling. Every run with identical inputs (`tenant`, `org`, `profile`, `tier`, `seed`, `anchor`, `scale`, and linked reference pools) produces identical UUIDv5 primary keys, movement histories, balance states, reservations, and k6 catalogs, with crash-safe `--resume` support and strict reconciliation parity.

## Problem Statement

WMS queries — inventory balance lookups, availability aggregation (`availabilityCalculation.ts`), FEFO/FIFO/LIFO reservation allocation, operational dashboard KPIs (`loadOperationalDashboard.ts`), ASN receiving, putaway queues, and movement ledger pagination — degrade non-linearly under warehouse, location, SKU, lot, and movement skew. Example seed data is too small to benchmark these surfaces, and naive bulk inserts easily drift from ledger reconciliation (`verifyBalances`), violate partial unique indexes, omit generated-column constraints, or fail when tenant encryption (including encrypted `jsonb`) is enabled.

## Proposed Solution

Implement `yarn perf:seed wms` in `packages/perf-seed/src/modules/wms/lib/` on top of `@open-mercato/shared/lib/perfSeed`, reusing its PRNG/UUIDv5 helpers, PostgreSQL session advisory locks, chunked Kysely inserter, atomic `seed-state.json` checkpointing, `PerfManifestBase`, and fail-closed `RowEncryptor`.

Two reference modes are supported:
1. **Standalone mode (default):** generates deterministic UUIDv5 cross-module IDs (`catalog_product_id`, `catalog_variant_id`, `sales_order_id`, `vendor_id`) with zero cross-module DB prerequisites.
2. **Linked mode (`--link-existing`):** binds WMS profiles, movements, balances, reservations, warehouse assignments, and ASN vendors to real scoped Catalog, Sales, and (optional) Customers records read from PostgreSQL, optionally filtered by candidate IDs from upstream `catalog.json` artifacts.

---

## Architecture

### Shared `perfSeed` Kit Integration

- **PRNG & IDs:** use `createSeedNamespace`, `createRng`, `seedRecordId`, `uuidV5`, and `zipfWeights` from `@open-mercato/shared/lib/perfSeed`.
- **Advisory locks:** wrap live runs in `withPerfSeedLock` (`wms.seed-perf:scope:<tenantId>:<orgId>` and `wms.seed-perf:output:<outDir>`, setting `idle_session_timeout = '0'` and restoring it in `finally`). Lock contention exits with code `4`.
- **Chunked inserts (explicit conflict target):** call `insertRows(db, table, rows, { onConflict: { columns: ['id'] } })` on **every** bulk insert (<= 30,000 parameters/statement). Never rely on the kit's bare `ON CONFLICT DO NOTHING` default, so PK replay during `--resume` stays idempotent while any secondary unique-index violation fails immediately instead of silently dropping rows.
- **Checkpointing & resume:** write `seed-state.json` atomically after each batch commit with phase cursors (`topology`, `profiles`, `lots`, `asns`, `putaway`, `movements`, `balances`, `reservations`, `assignments`), baseline/seeded counts, run identity, and `inputsChecksum` (`computeInputsChecksum`). On `--resume`, mismatch in identity or `inputsChecksum` fails closed with exit code `2`.
- **Fail-closed encryption at rest (`jsonb` included):** when `isTenantDataEncryptionEnabled()` is true, pass every row of all 12 WMS entities through `RowEncryptor` backed by `TenantDataEncryptionService`. Refuse unsealed mapped non-empty values before insert, and JSON-encode ciphertext strings for `jsonb` columns (`metadata` on all 12 tables, `wms_warehouse_locations.constraints`, `wms_receiving_lines.serial_numbers`, `wms_receiving_lines.applied_receive_idempotency_keys`) discovered via `inspectTableSchemas` (`information_schema.columns`) with a static WMS fallback map.
- **No cross-module runtime coupling:** never statically import `wms_sales`, `wms_customers`, `catalog`, `sales`, or `customers` modules. Linked-mode reads use scoped SQL via `@open-mercato/shared/lib/perfSeed` helpers.

### Command-Pattern Exception

Per `packages/core/AGENTS.md`, normal domain mutations must flow through commands. Consistent with `customers`, `sales`, and `catalog` `perfSeed`, `yarn perf:seed wms` uses direct chunked Kysely bulk inserts as an **explicit performance-seeding exception** restricted to CLI fixture generation in dedicated performance-test organizations.

Bypassed side effects and mitigations:
- **Audit logs & undo history:** intentionally skipped; perf fixtures are disposable benchmark datasets.
- **Event bus & subscribers (`wms_sales`, `wms_customers`):** intentionally skipped so synthetic standalone IDs never trigger failing cross-module lookups and bulk runs avoid event storms.
- **Read-through inventory caches:** `wms:availability` (60s TTL, `availabilityCache.ts`), `wms:inventory` / `wms:warehouse` enricher caches (30s TTL, `wms/data/enrichers.ts`, `wms_sales/data/enrichers.ts`), and `wms:inventory:has-data:<tenant>:<org>` (30s TTL) are not invalidated during bulk inserts. When seeding into a non-empty organization (`--allow-non-empty`), callers should wait out the 60s TTL or flush/restart the app cache before benchmarking cached read paths.
- **Search & query indexes:** bypassed during bulk inserts; the CLI prints exact follow-up reindex commands at completion.

### Scope, Owner, and Collision Guards

All pre-write guards run before any insert and fail closed with exit code `2`:
1. **Organization & tenant scope:** verify `organizationId` exists in `organizations` with `tenant_id = $tenantId`, `is_active = true`, `deleted_at IS NULL`.
2. **Owners & actor attribution (`wms/privacy.ts`):**
   - If `--owners-file <path>` is provided, validate every UUID exists in `users` with `tenant_id = $tenantId AND deleted_at IS NULL AND anonymized_at IS NULL`.
   - If `--owners-file` is omitted, resolve default human users deterministically from `users` where `tenant_id = $tenantId AND deleted_at IS NULL AND anonymized_at IS NULL AND is_confirmed = true AND kind = 'human'` (preferring `organization_id = $organizationId OR organization_id IS NULL`, falling back to any matching tenant human user if none match the org filter), sorted ascending by `id`. Refuse with exit code `2` if zero matching users exist so `performed_by`, `assigned_to`, and `assigned_by` always reference real tenant human users.
3. **Flag preconditions:** passing `--catalog-catalog`, `--sales-catalog`, or `--customers-catalog` without `--link-existing` is a usage error (exit code `2`).
4. **Non-empty scope & fresh collision guard:** non-empty WMS tables in scope require `--allow-non-empty` or a matching checkpoint (`--resume`). On a fresh run (`!resume`), refuse if any deterministic seeded primary key or `WH-PERF-001` already exists in scope.
5. **Primary-warehouse check:** query `wms_warehouses` for any row in scope with `deleted_at IS NULL AND is_primary = true` (regardless of `is_active`, matching the exact `wms_warehouses_org_primary_unique_idx` predicate). Under `--allow-non-empty`, if such a row exists, set `is_primary = false` on all seeded warehouses and hash `hasExistingPrimaryWarehouse: true` into `inputsChecksum` so `--resume` remains deterministic.
6. **Linked-mode secondary-index collision guard:** on a fresh run with `--allow-non-empty --link-existing`, check whether any selected linked `catalog_product_id` / `catalog_variant_id` already has a non-deleted `wms_product_inventory_profiles` row or any selected linked `sales_order_id` already has a non-deleted `wms_sales_order_warehouse_assignments` row in the organization. If any collision exists, refuse with exit code `2` (instructing the caller to use a clean org or disjoint upstream catalog) rather than failing mid-run or silently altering existing product tracking strategies.

### Cross-Module Reference Modes & Provenance

- **Standalone mode (default):** generates deterministic UUIDv5 `catalog_product_id`, `catalog_variant_id`, `sales_order_id`, and `vendor_id` (populated on 80% of ASNs, `null` on 20% to exercise both branches of `wms_asns_org_vendor_expected_idx`).
- **Linked mode (`--link-existing`):**
  - **Upstream catalog files as candidate ID filters only:** existing `catalog` `catalog.json` files store `variants.ids` and `variants.skus` in independent reservoir collectors (so positions do not align) and `variants.byProduct` lacks SKUs; existing `customers` `catalog.json` files omit the `suite` field. Therefore:
    - Validate each supplied catalog file's `(tenantId, organizationId)` scope via `loadUpstreamCatalog` (`expectedSuite: 'catalog'` for `--catalog-catalog`, `expectedSuite: 'sales'` for `--sales-catalog`, and **no `expectedSuite`** for `--customers-catalog`, instead validating its `people`/`companies` schema).
    - Extract candidate UUIDs only (`variants.ids` ∪ flattened `variants.byProduct` for catalog; `orders.{light,medium,heavy,extreme,hot,recent}` ∪ flattened `orders.byStatus` ∪ flattened `orders.byChannel` for sales — explicitly excluding `orders.numbers` and filtering to valid UUIDs; flattened `companies` ∪ flattened `people` bucket arrays for customers).
  - **Authoritative scoped DB re-read:** load non-deleted `(tenant_id, organization_id)`-scoped rows from PostgreSQL (filtered to candidate IDs when a catalog file was supplied, or full org scope otherwise), ordered ascending by `id`:
    - `products` & `variants`: `catalog_product_variants` joined/paired with `catalog_products` to obtain exact `(product_id, variant_id, sku)` tuples (when `catalog_product_variants.sku` is null or blank, derive a deterministic non-empty fallback `SKU-<variantId.slice(0, 8)>` so `NOT NULL` `wms_inventory_lots.sku` never fails).
    - `orders`: `sales_orders` (`id`, `status`), preferring confirmed non-fulfilled orders for active reservations and fulfilled/`canceled`/`cancelled` orders for terminal reservations.
    - `vendors` (optional): `customer_entities` (`id`) for `wms_asns.vendor_id`; falls back to `null` if zero rows exist.
  - Refuse with exit code `2` if zero active `variants` or zero `orders` resolve in scope.
  - When a resolved pool is smaller than the tier target, cap unique-indexed tables (`wms_product_inventory_profiles`, `wms_sales_order_warehouse_assignments`) to `min(target, poolSize)` and cycle variants deterministically across ASNs/movements so unique indexes never collide.
  - **Manifest & checksum provenance (PR #14210 contract):** build `LinkedReferencePool`s from the DB-verified pools (`source: 'database'`, `table`, `ids`, `count`, `fingerprint`), pass `summarizeLinkedPools(pools)` to `buildManifestBase` as `linkedReferences` (omitting machine-local absolute `catalogPath` so `manifest.checksum` and `inputsChecksum` are identical across machines), and include `{ referenceMode, catalogInputs: { catalog: boolean, sales: boolean, customers: boolean } }` plus `linkedPoolsFingerprint(pools)` in `inputsChecksum.extra`. Any pool drift fails `--resume` with exit code `2`.

### Post-Seed Verification & Reindexing

`verify.ts` runs after inserts finish (exit code `3` on any failure):
1. **Scoped count parity:** assert exact `baseline + seeded` counts across all 12 tables.
2. **Bidirectional reconciliation (no orphan buckets, bounded memory):**
   - Run SQL aggregation scoped to the seeded warehouses comparing `wms_inventory_balances` against aggregated movement deltas (`+quantity` on `location_to_id`, `-quantity` on `location_from_id`) and active reservation `metadata.allocatedBuckets` (SQL `jsonb_array_elements` when unencrypted; bounded-chunk `findWithDecryption` accumulator when encrypted). Assert **0 mismatched balance rows**, **0 orphan non-zero movement or reservation buckets** lacking a balance row, and `quantity_available = quantity_on_hand - quantity_reserved - quantity_allocated >= 0`.
   - Also run `verifyBalances(em, scope, { warehouseId })` directly on every seeded warehouse when per-warehouse movements <= 25,000 (`XS`/`S`), or on a deterministic sample of variants per warehouse on `M`/`L` / high `--scale` (because `verifyBalances` loads all warehouse entities into memory as ORM objects).
3. **Encryption round-trip:** when tenant encryption is enabled, verify ciphertext shape at rest and decrypted round-trip reads via `findWithDecryption` on sampled rows (including `jsonb` fields).
4. **Reindex guidance:** print exact commands for the 6 entities registered in `wms/search.ts` (`warehouse`, `warehouse_location`, `product_inventory_profile`, `inventory_lot`, `asn`, `putaway_task`) and query index:
   - `yarn mercato search reindex --tenant <tenantId> --org <orgId> --force`
   - `yarn mercato query_index reindex --tenant <tenantId> --force`

---

## Data Models

No schema changes or migrations are introduced. All rows target the 12 existing `wms_*` tables in topological FK order.

### Frozen Profile (`perf-v1`) and Deterministic Volumes

At `--scale 1` (standalone mode, `historyDays = 180`, `recentWindowDays = 7`):

| Phase & table | Entity ID | XS | S | M | L | Deterministic structure, skew & testable tolerances |
|---|---|---:|---:|---:|---:|---|
| 1. `wms_warehouses` | `wms:warehouse` | 2 | 4 | 8 | 16 | 1 primary (`is_primary = true`, `is_active = true`, full address; unless suppressed by `--allow-non-empty` existing primary); 1 inactive on `S`/`M`/`L` (`is_primary = false`). Top 25% hot warehouses hold `60% ± 5pp` of stock/activity. |
| 1. `wms_warehouse_zones` | `wms:warehouse_zone` | 6 | 16 | 40 | 96 | 3 / 4 / 5 / 6 zones/warehouse (`RCV`, `PICK`, `BULK`, `COLD`, `SER`, `RET`), deterministic `priority` (`0..50`). |
| 1. `wms_warehouse_locations` | `wms:warehouse_location` | 80 | 400 | 2,000 | 8,000 | Per warehouse: 2 `dock` + 2 `staging` (non-reservable) + acyclic tree `zone -> aisle -> rack -> bin/slot` (inserted parent-first); hot fast-pick bins receive Zipf-skewed traffic. |
| 2. `wms_product_inventory_profiles` | `wms:product_inventory_profile` | 150 | 1,200 | 6,000 | 24,000 | 1 product-level profile (`catalog_variant_id = null`) per product (`100`/`800`/`4,000`/`16,000` products, 2 variants/product -> `200`/`1,600`/`8,000`/`32,000` variants) + variant-level override profiles for 50% of products. Variant tracking mix (`±2pp`): 60% standard (`fifo`/`lifo`), 20% lot+expiration (`fefo`), 10% lot-only (`fifo`/`lifo`), 10% serial-tracked (`fifo`). |
| 3. `wms_inventory_lots` | `wms:inventory_lot` | 300 | 2,400 | 12,000 | 48,000 | 5 lots per lot/expiration-tracked variant (30% of variants). Status mix (`±2pp`): 74% `available` (incl. `15% ± 3pp` of all lots expiring within 30d of `anchor` for `expiringSoon` and `10% ± 2pp` of all lots with `status = 'available'`, `expires_at < startOfUtcDay(anchor)`, and `quantity_available > 0` for `pastDue` — matching `loadOperationalDashboard.ts` & `/api/wms/lots?expiryWindow=pastDue`, while remaining excluded from active reservations per `isLotEligible`), 10% `expired` (already-marked-expired with past `expires_at`), 10% `hold`, 6% `quarantine`. |
| 4. `wms_asns` | `wms:asn` | 50 | 400 | 2,000 | 8,000 | Status mix (`±2pp`): 10% `draft`, 20% `in_transit`, 25% `received`, 45% `closed`. 50% carry deterministic `source_key`; `expected_at` spans `anchor - 90d .. anchor + 30d`. |
| 4. `wms_receiving_lines` | `wms:receiving_line` | 200 | 1,600 | 8,000 | 32,000 | Average 4 lines/ASN (bucketed 1–12). `draft`/`in_transit` ASNs stay `qc_status = 'pending'` (`received_qty = 0`); `received`/`closed` split `92% ± 2pp` `passed` / `8% ± 2pp` `failed` (with `rejection_reason`) and populate `applied_receive_idempotency_keys`. |
| 5. `wms_putaway_tasks` | `wms:putaway_task` | 150 | 1,200 | 6,000 | 24,000 | Backed exclusively by QC-passed receiving lines. Status mix (`±2pp`): 25% `open`, 15% `in_progress`, 52% `done`, 8% `cancelled`. `source_location_id` is `staging`; `target_location_id` is always reservable storage (never `staging`/`dock`, nullable on unassigned `open`). Serial receipts emit qty-1 tasks with `serial_number`. |
| 6. `wms_inventory_movements` | `wms:inventory_movement` | 2,400 | 24,000 | 120,000 | 480,000 | 180-day ledger (6-month trend + `anchor`-day moves for `todaysMoves`). Mix (`±2pp`): `receipt` (32%), `putaway` (18%), `pick`/`pack`/`ship` (28% total), `transfer` (10%), `adjust`/`cycle_count` (8%), `return_receive` (4%). |
| 7. `wms_inventory_balances` | `wms:inventory_balance` | 600 | 6,000 | 30,000 | 120,000 | Average `3.0` (`XS`) / `3.75` (`S`/`M`/`L`) location buckets per active variant with Zipf SKU skew (top 10% hot SKUs hold `>= 45%` of balance rows, spanning up to 12 bins/lots). Low-stock KPIs evaluated over active **variant-warehouse pairs** using reservable locations only (excluding `staging`/`dock`, matching `loadOperationalDashboard.ts`): `12% ± 3pp` below `reorder_point` and `5% ± 2pp` below `safety_stock`, drawn from variants with a **variant-level override profile** (`catalog_variant_id IS NOT NULL`, 25% of variants) so `loadOperationalDashboard.ts` and `/api/wms/inventory/balances?lowStock=...` observe exact non-zero counts in both standalone mode (where `catalog_product_variants` has no synthetic rows) and linked mode. Includes staging balances backing `open`/`in_progress` putaway tasks and qty-1 serial buckets. |
| 8. `wms_inventory_reservations` | `wms:inventory_reservation` | 300 | 3,000 | 15,000 | 60,000 | Status mix (`±2pp`): 45% `active` (30% `allocationState: 'reserved'`, 15% `'allocated'`, incl. `15% ± 3pp` aging >7d for `agingReservations`), 35% `fulfilled`, 20% `released`. Source types (`±2pp`): 75% `order`, 10% `checkout` (with `expires_at`), 10% `transfer`, 5% `manual`. |
| 8. `wms_sales_order_warehouse_assignments` | `wms:sales_order_warehouse_assignment` | 200 | 2,000 | 10,000 | 40,000 | 1 unique active row per assigned `sales_order_id`, aligned with `warehouse_id` of every `source_type = 'order'` reservation for that order. |

For small `--scale` values (e.g. `--scale 0.05` in integration tests), structural minimums apply: >=1 primary warehouse (when not suppressed), >=2 zones, >=1 `dock`, >=1 `staging`, and >=4 reservable storage locations, with transactional counts scaled proportionally while preserving exact ledger/reservation parity.

### Movement Construction & ASN Receiving-Line Parity

Every `wms_inventory_movements` row populates `NOT NULL` columns `reference_type` (`'po' | 'so' | 'transfer' | 'manual' | 'qc' | 'rma'`) and `reference_id` (UUID) and obeys `recomputeBalanceFromMovements` (`+quantity` on `location_to_id`, `-quantity` on `location_from_id`) and `received_at <= performed_at`:

| Movement `type` | `location_from_id` | `location_to_id` | `quantity` | `reference_type` | `reference_id` | `received_at` rule |
|---|---|---|---|---|---|---|
| `receipt` | `null` | `staging` or reservable storage | `> 0` | `'po'` | Deterministic UUIDv5 (ASN/receiving line) | `performed_at` |
| `putaway` | `staging` | Reservable storage | `> 0` | `'manual'` | Deterministic UUIDv5 (putaway task) | Originating `receipt` time |
| `pick` | Reservable storage | `staging` | `> 0` | `'so'` | `sales_order_id` | Originating `receipt` time |
| `pack` | `staging` | `dock` | `> 0` | `'so'` | `sales_order_id` | Originating `receipt` time |
| `ship` | `dock` (or storage for direct-ship) | `null` | `> 0` | `'so'` | `sales_order_id` | Originating `receipt` time |
| `transfer` | Reservable storage A | Reservable storage B | `> 0` | `'transfer'` | Deterministic UUIDv5 | Originating `receipt` time |
| `adjust` | `null` | Reservable storage | Signed (`±`) | `'manual'` | Deterministic UUIDv5 | `performed_at` (matches `wms.inventory.adjust`) |
| `cycle_count` | `null` | Reservable storage | Signed (`±`) | `'manual'` | Deterministic UUIDv5 | Originating `receipt` time (matches `wms.inventory.cycleCount`) |
| `return_receive` | `null` | `staging` or `RET` zone storage | `> 0` | `'rma'` | Deterministic UUIDv5 | `performed_at` |

- **No triple deduction:** `pick` (`storage -> staging`) and `pack` (`staging -> dock`) transfer within the warehouse, and only `ship` (`dock -> null`) deducts stock outbound once.
- **ASN receiving-line parity (`wms/commands/asn.ts`):** QC-passed lines (`qc_status = 'passed'`) emit `receipt` movement(s) (`reference_type = 'po'`) into `target_staging_location_id` and back `wms_putaway_tasks`. QC-failed lines (`qc_status = 'failed'`) record `received_qty > 0`, `rejection_reason`, and `applied_receive_idempotency_keys`, and emit **zero** movements, **zero** balances, and **zero** putaway tasks.

### Domain Invariants, Unique Indexes, and UoM Setup

- **Balance & reservation parity:** `wms_inventory_balances.quantity_on_hand` is derived directly from the generated movement stream. Every `active` reservation populates `metadata.allocatedBuckets` (`[{ balanceId, locationId, lotId, serialNumber, quantity }]`) and `metadata.allocationState` (`'reserved' | 'allocated'`) targeting only reservable locations (never `dock`/`staging`) and eligible lots (`status = 'available'`, not expired). Summing active buckets equals `quantity_reserved` and `quantity_allocated`, with `quantity_on_hand >= quantity_reserved + quantity_allocated >= 0`.
- **Generated column:** `wms_inventory_balances.quantity_available` is `GENERATED ALWAYS AS (quantity_on_hand - quantity_reserved - quantity_allocated) STORED NOT NULL` (`Migration20260707180000.ts`); bulk inserts MUST omit `quantity_available`.
- **All 13 partial unique indexes (all `where deleted_at is null`):**
  - `wms_warehouses_org_code_unique_idx` (`organization_id, code`) and `wms_warehouses_org_primary_unique_idx` (`organization_id` where `is_primary = true`, regardless of `is_active`).
  - `wms_warehouse_zones_warehouse_code_unique_idx` (`warehouse_id, code`) and `wms_warehouse_locations_warehouse_code_unique_idx` (`warehouse_id, code`).
  - `wms_inventory_profiles_product_unique_idx` (`organization_id, catalog_product_id` where `catalog_variant_id is null`) and `wms_inventory_profiles_variant_unique_idx` (`organization_id, catalog_variant_id` where `catalog_variant_id is not null`).
  - `wms_inventory_lots_variant_lot_unique_idx` (`organization_id, catalog_variant_id, lot_number`).
  - `wms_inventory_balances_serial_unique_idx` (`organization_id, warehouse_id, location_id, catalog_variant_id, serial_number` where `serial_number is not null`).
  - `wms_inventory_reservations_idempotency_unique_idx` (`organization_id, idempotency_key` where `status = 'active'`), `wms_inventory_movements_idempotency_unique_idx` (`organization_id, idempotency_key`), `wms_asns_org_source_key_unique_idx` (`organization_id, source_key`), `wms_putaway_tasks_org_putaway_key_unique_idx` (`organization_id, putaway_key` where `status <> 'cancelled'`; `cancelled` tasks set `putaway_key = null`).
  - `wms_sowa_org_order_unique_idx` (`organization_id, sales_order_id`).
- **Tracking, lot dates, and serials:** `track_expiration = true` requires `default_strategy = 'fefo'` and `track_lot = true`; lot dates satisfy `manufactured_at <= best_before_at <= expires_at`; serial-tracked balances, movements, reservations, and putaway tasks carry non-null `serial_number` and quantity `1.0000` (receiving lines carry `serial_numbers` of length `received_qty`).
- **UoM dictionary resolution (matching `catalog/lib/unitResolution.ts` & `sales/lib/perfSeed/setup.ts`):** resolve the oldest active non-deleted `Dictionary` in scope matching `key IN ('unit', 'units', 'measurement_units')` ordered by `created_at ASC`. If none is active, reactivate an existing soft-deleted/inactive `key = 'unit'` dictionary if present, otherwise create `key = 'unit'`. Idempotently ensure canonical `REFERENCE_UNIT_CODES` (`pc`, `kg`, `l`, `m`, `m2`, `m3`) plus packaging codes (`box`, `pallet`) exist as entries in that resolved dictionary, and use only those codes in `default_uom`.

---

## API Contracts

### HTTP, ACL, Event, and UI Contracts

**No HTTP API route, ACL feature, event schema, or UI changes.** Existing WMS read APIs (`/api/wms/warehouses`, `/api/wms/inventory/balances`, `/api/wms/asns`, `/api/wms/putaway-tasks`, `/api/wms/dashboard/operational`) remain unchanged and are validated by integration read-back tests. Per `BACKWARD_COMPATIBILITY.md`, adding one module CLI command (Surface 13) is strictly additive and requires no migration or deprecation bridge.

### CLI Contract

Register `seed-perf` in `packages/core/src/modules/wms/cli.ts` (`databaseAccess: 'tenant-or-maintenance'`) delegating to `packages/perf-seed/src/modules/wms/lib/run.ts`:

```text
yarn perf:seed wms --tenant <uuid> --org <uuid> --tier XS|S|M|L
  [--profile perf-v1] [--owners-file <path>] [--out-dir <dir>]
  [--seed 42] [--anchor YYYY-MM-DD] [--batch 1000] [--resume]
  [--scale <float>] [--dry-run] [--allow-non-empty]
  [--link-existing] [--catalog-catalog <path>] [--sales-catalog <path>] [--customers-catalog <path>]
```

- **Defaults & bounds:** `--profile` = `perf-v1`, `--seed` = `42`, `--batch` = `1000` (`1..20000`), `--scale` = `1` (`(0, 100]`), `--out-dir` = `.mercato/perf-seed/wms/<tier>`, `--anchor` = current UTC date (`YYYY-MM-DD`, preserved from checkpoint on `--resume` if omitted).
- **Exit codes:** `0` ok, `2` usage/validation/precondition/collision error, `3` post-seed verification failure, `4` resumable failure (advisory lock contention or mid-run batch error).
- **`--dry-run`:** computes deterministic target counts for all 12 tables without writing to PostgreSQL (in `--link-existing` mode, resolves read-only pool sizes when DB/catalog files are available, otherwise prints standalone counts).
- **Artifacts in `--out-dir`:**
  - `seed-state.json` — `SeedStateFile` with resumable phase cursors, per-table counts, baseline counts, identity, and `inputsChecksum`.
  - `manifest.json` — `PerfManifestBase` (`suite: 'wms'`, identity, deterministic `checksum`, exact counts across all 12 tables, `linkedReferences` when `--link-existing` is used, timing).
  - `catalog.json` — bounded deterministic pools (`catalogArrayCap = 2000`, `suite: 'wms'`) for k6 journeys: warehouses (primary, hot, active, inactive), zones, locations (reservable bins/slots, staging, dock), hot/tracked/low-stock variant IDs and SKUs, lot IDs/numbers (available, expiring-soon, past-due available with positive balance, expired, hold/quarantine), balance IDs, reservations (active reserved/allocated, aging, checkout, fulfilled, released), sales order assignments, ASNs (by status + reference numbers), putaway tasks (by status), owners, and `searchTerms` (`unique`, `prefix`, `common`, `noMatch`) matching `wms/search.ts`.

---

## Implementation Plan

Each phase leaves the repository compiling and passing its scoped tests.

| Phase | Depends on | Deliverables | Exit gate |
|---|---|---|---|
| **0. Shared kit landed** | PR #14210 merged | `@open-mercato/shared/lib/perfSeed` exports available in workspace | `import { ... } from '@open-mercato/shared/lib/perfSeed'` resolves cleanly from `packages/core` |
| **1. Options, profile, pure generator & dry-run** | Phase 0 | `types.ts`, `options.ts`, `profile.ts`, `generator.ts`, `catalog.ts`, `cli.ts` registration (`--dry-run` path), unit tests | `options.test.ts`, `generator.test.ts`, `catalog.test.ts` pass; `--dry-run` outputs all 12 counts across `XS`–`L` and `--scale 0.05` |
| **2. Live DB run, guards, encryption, checkpoint & verify** | Phase 1 | `setup.ts` (scope/owners/UoM/collision guards), `insert.ts` (`onConflict: { columns: ['id'] }`), `encryption.ts`, `state.ts`, `verify.ts` (bidirectional SQL + `verifyBalances`), `run.ts`, unit + standalone integration test | `state.test.ts`, `encryption.test.ts`, `run.test.ts`, `verify.test.ts` pass; standalone `TC-WMS-SEED-PERF-001.spec.ts` passes (`--scale 0.05`, `--resume` adds 0 rows, encryption round-trip passes) |
| **3. Linked mode (`--link-existing`)** | Phase 2 | `links.ts` (catalog candidate ID extraction + scoped DB re-read + `linkedReferences` + collision pre-check), linked-mode tests in `TC-WMS-SEED-PERF-001.spec.ts` | Linked-mode integration tests pass (real IDs matched, `linkedReferences` verified, empty-pool/collision/pool-drift refusals exit `2`) |
| **4. API read-back & scale/memory validation** | Phases 2, 3 | API read-back assertions in `TC-WMS-SEED-PERF-001.spec.ts`, streaming/batched memory verification on `M`/`L` tier | Read APIs return seeded rows & KPIs after reindex; `L` tier completes within <= 2 GB peak RSS and 0 reconciliation drift |

### File Manifest

| File | Action | Purpose |
|---|---|---|
| `packages/core/src/modules/wms/cli.ts` | Modify | Register `seed-perf` (`databaseAccess: 'tenant-or-maintenance'`) |
| `packages/perf-seed/src/modules/wms/lib/{types,options,profile,setup,links,generator,insert,encryption,state,catalog,verify,run}.ts` | Create | Modular perfSeed implementation reusing `@open-mercato/shared/lib/perfSeed` |
| `packages/perf-seed/src/modules/wms/lib/__tests__/{options,generator,setup,state,encryption,catalog,run,verify}.test.ts` | Create | Unit coverage for all invariants, guards, and error codes |
| `packages/core/src/modules/wms/__integration__/TC-WMS-SEED-PERF-001.spec.ts` | Create | Self-contained PostgreSQL + CLI + KMS + API read-back integration suite |

### Requirement Traceability & Testing Strategy

Following `.ai/qa/AGENTS.md` and `packages/core/src/modules/customers/__integration__/TC-CUSTOMERS-SEED-001.spec.ts` (the single integration test pattern committed here is `packages/core/src/modules/wms/__integration__/TC-WMS-SEED-PERF-001.spec.ts`, with self-contained org setup and `finally` cleanup):

| Req | Requirement | Phase | Unit / Integration Verification |
|---|---|---|---|
| REQ-1 | CLI flags, bounds, exit codes, catalog-flag-without-`--link-existing` refusal, `--dry-run` | 1 | `options.test.ts`, `run.test.ts` |
| REQ-2 | Deterministic `perf-v1` volumes, skew tolerances, small `--scale` minimums, 13 unique indexes | 1 | `generator.test.ts` |
| REQ-3 | Movement construction (9 types, no triple deduction, `adjust.received_at`), ASN QC-pass/fail parity | 1, 2 | `generator.test.ts`, `verify.test.ts` |
| REQ-4 | UoM dictionary resolution (`unit`/`units`/`measurement_units` oldest active, fallback `unit`) | 2 | `setup.test.ts`, `TC-WMS-SEED-PERF-001.spec.ts` |
| REQ-5 | Scope/tenant guards, default human user resolution, primary-warehouse check, `--allow-non-empty` | 2 | `setup.test.ts`, `run.test.ts`, `TC-WMS-SEED-PERF-001.spec.ts` |
| REQ-6 | Explicit `ON CONFLICT (id) DO NOTHING`, advisory lock contention (exit `4`), atomic `--resume` | 2 | `state.test.ts`, `run.test.ts`, `TC-WMS-SEED-PERF-001.spec.ts` |
| REQ-7 | Fail-closed encryption at rest (`jsonb` ciphertext encoding + `findWithDecryption` round-trip; integration test explicitly seeds scoped `encryption_maps` covering both a text field and a `jsonb` field, e.g. `wms:warehouse` + `wms:inventory_reservation.metadata`, since `wms` ships no default `encryption.ts`) | 2 | `encryption.test.ts`, `TC-WMS-SEED-PERF-001.spec.ts` |
| REQ-8 | Bidirectional SQL reconciliation (bounded decrypted keyset reconciliation when serial numbers are encrypted; 0 mismatches, 0 orphan buckets), `quantity_available` parity, `verify-balances` CLI check (asserting stdout contains `No balance drift detected`, because `verify-balances` reports drift in text without setting a non-zero exit code) | 2 | `verify.test.ts`, `reconcile-encrypted.test.ts`, `TC-WMS-SEED-PERF-001.spec.ts` |
| REQ-9 | `--link-existing` candidate ID extraction, scoped DB re-read, `linkedReferences` checksums, empty-pool / collision / pool-drift refusals (exit `2`) | 3 | `catalog.test.ts`, `state.test.ts`, `TC-WMS-SEED-PERF-001.spec.ts` |
| REQ-10 | Existing WMS read APIs (`/warehouses`, `/inventory/balances`, `/asns`, `/putaway-tasks`, `/dashboard/operational`) return seeded rows & KPIs cleanly | 4 | `TC-WMS-SEED-PERF-001.spec.ts` |
| REQ-11 | Bounded memory (<= 2 GB RSS) on `M`/`L` tiers without ORM OOM | 4 | `verify.test.ts` + tier `L` smoke verification |

---

## Risks & Impact Review

| Risk | Severity | Affected area | Mitigation and verification | Residual risk |
|---|---|---|---|---|
| Explicit insert into `wms_inventory_balances.quantity_available` fails on PostgreSQL `GENERATED ALWAYS` column | High | `wms_inventory_balances` bulk insert | Omit `quantity_available` from generated rows and verify columns via `inspectTableSchemas`; covered in `generator.test.ts` and `TC-WMS-SEED-PERF-001.spec.ts`. | Low — static omission + schema check. |
| Linked mode collides with pre-existing WMS profiles or sales-order warehouse assignments (`--allow-non-empty --link-existing`) | High | `wms_product_inventory_profiles`, `wms_sales_order_warehouse_assignments` | Pre-check selected linked product/variant/order IDs on fresh runs and refuse with exit code `2` before any write; use `onConflict: { columns: ['id'] }` so secondary collisions never fail silently. | Low — fail-closed pre-write guard. |
| Shared kit (`@open-mercato/shared/lib/perfSeed`, PR #14210) not yet merged and API could shift | High | Entire `wms/lib/perfSeed/` module | Gate Phase 1 on Phase 0 (PR #14210 merge) and re-verify imports/types against merged `main` before opening implementation PR. | Low — explicit phase dependency. |
| Movement ledger or reservation metadata drifts from balances, or orphan buckets escape `verifyBalances` / OOM on `L` | High | `wms_inventory_balances`, `wms_inventory_movements`, `wms_inventory_reservations`, `verify.ts` | Derive balances directly from emitted movements/reservations; run bidirectional SQL aggregation in `verify.ts` (detecting orphan buckets in bounded memory) plus `verifyBalances` on `XS`/`S` and sampled variants on `M`/`L`. | Low — full-outer SQL + reconciler verification. |
| Cross-tenant organization, owner, or upstream `catalog.json` leakage / suite mismatch | High | Tenant isolation (`setup.ts`, `links.ts`) | Validate active org-in-tenant and tenant users before writes; validate upstream catalog scope (`tenantId`/`organizationId`), omit `expectedSuite` for `customers` catalogs, and re-read authoritative rows strictly scoped by `(tenant_id, organization_id)`. | Low — fail-fast scoped guards. |
| Encrypted `jsonb` columns fail inserts or KMS errors leak plaintext | High | Tenant encryption (`RowEncryptor`, `jsonb` columns) | Reuse fail-closed `RowEncryptor` with `information_schema.columns` `jsonb` detection + static WMS fallback; verify ciphertext shape and `findWithDecryption` round-trip in `encryption.test.ts` and `TC-WMS-SEED-PERF-001.spec.ts`. | Low — fail-closed before insert. |
| Interruption between batch commit and `seed-state.json` write, or linked-pool drift before `--resume` | Medium | Checkpoint/resume (`seed-state.json`, advisory locks) | Commit each batch with deterministic UUIDv5 PKs (`ON CONFLICT (id) DO NOTHING`) before atomic checkpoint rename; hash DB-verified linked pool fingerprints (without absolute file paths) into `inputsChecksum`. | Low — verified by simulated crash & pool-drift tests. |
| Fixtures age relative to wall clock after `--anchor` date | Medium | `expiringSoon`, `pastDue`, `agingReservations`, `todaysMoves` KPIs | Document that KPI-sensitive benchmarks must seed with `--anchor` matching the benchmark day; `anchor` is recorded in `manifest.json`. | Low — expected behavior of deterministic anchored fixtures. |
| Seeded records invisible in search or masked by stale read-through caches on non-empty orgs | Low | `wms/search.ts` (6 entities), `query_index`, `wms:availability` / `wms:inventory` / `wms:warehouse` caches | Print exact `search reindex` and `query_index reindex` commands; document 30s–60s cache TTL / flush expectation under `--allow-non-empty`. | Low — documented operational step. |

---

## Final Compliance Report — 2026-12-23

### AGENTS.md Files Reviewed
- `AGENTS.md` (root)
- `packages/core/AGENTS.md`
- `packages/shared/AGENTS.md`
- `packages/cli/AGENTS.md`
- `.ai/specs/AGENTS.md`
- `.ai/qa/AGENTS.md`
- `BACKWARD_COMPATIBILITY.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|---|---|---|---|
| root `AGENTS.md` | Tenant & organization scoping on every query | Compliant | All reads, guards, inserts, and verification queries scope by `(tenant_id, organization_id)` |
| root `AGENTS.md` | No direct ORM relationships between modules | Compliant | Zero static imports from other modules; cross-module IDs are UUIDs only |
| root `AGENTS.md` | Backward compatibility (`BACKWARD_COMPATIBILITY.md`) | Compliant | Additive CLI command only (Surface 13); zero schema/route/ACL/event changes |
| `packages/core/AGENTS.md` | Domain writes through commands (audit, undo, cache, events, indexing) | Documented Exception | Direct chunked Kysely bulk inserts for CLI perf fixtures only (matching `customers`/`sales`/`catalog` perfSeed); bypassed side effects and reindex/cache mitigations documented under Architecture |
| `packages/core/AGENTS.md` | Encryption via `TenantDataEncryptionService` / `findWithDecryption` | Compliant | Fail-closed `RowEncryptor` with `jsonb` encoding and post-seed round-trip checks |
| `packages/core/AGENTS.md` | Module privacy (`wms/privacy.ts`) | Compliant | Actor columns populated solely with validated tenant human user UUIDs |
| `packages/cli/AGENTS.md` | Auto-discovered `cli.ts` registration (`yarn generate`) | Compliant | Registers `seed-perf` with `databaseAccess: 'tenant-or-maintenance'` |
| `.ai/qa/AGENTS.md` | Self-contained integration tests with fixture setup & cleanup | Compliant | `TC-WMS-SEED-PERF-001.spec.ts` creates/cleans its own org without demo data |
| `.ai/specs/AGENTS.md` | Required spec sections & concrete risk register | Compliant | All 10 required sections + Implementation Plan and traceability included |

### Internal Consistency Check

| Check | Status | Notes |
|---|---|---|
| Data models match CLI & verification contracts | Pass | All 12 tables, 13 partial unique indexes, generated column, and 9 movement types align |
| Linked-mode contract matches PR #14210 & upstream catalogs | Pass | Uses `PerfManifestBase.linkedReferences`, DB-verified candidate IDs, and customers suite omission |
| Risks cover all write, resume, encryption, and scale failure modes | Pass | 9 concrete risks with severities, mitigations, and residual risks |
| Implementation phases map every requirement to tests | Pass | Phases 0–4 and REQ-1..REQ-11 traceability table complete |

### Non-Compliant Items
- None. (The Command-Pattern Exception for bulk performance fixture seeding is explicitly documented with mitigations and follows merged `customers`/`sales`/`catalog` perfSeed precedent.)

### Verdict
- **Fully compliant**: Approved — ready for implementation once Phase 0 (PR #14210) merges to `main`.

---

## Changelog

- **2026-12-28**: Keep full movement, reservation, available-quantity and orphan reconciliation for encrypted serial numbers through scoped decrypted keyset pages; cover encrypted serial fixture round-trips and bounded reconciliation regressions.

- **2026-12-23**: Authored specification for `yarn perf:seed wms` deterministic performance fixtures (spec-only), aligned with `@open-mercato/shared/lib/perfSeed` (PR #14210), `unitResolution.ts` UoM dictionary resolution, full 9-type movement/ASN parity, bidirectional SQL reconciliation, and phased implementation plan.

## Migration & Backward Compatibility (move to perf-seed)

The seeder moved from `core` to the private `@open-mercato/perf-seed` package and `mercato wms seed-perf` was
removed without a deprecation bridge: it never shipped in a tagged release or a published npm build.
Maintainer-approved exception to `BACKWARD_COMPATIBILITY.md` category 13.
