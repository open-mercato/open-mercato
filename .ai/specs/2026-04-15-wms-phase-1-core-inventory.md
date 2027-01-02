# WMS Phase 1 Specification — Core Inventory

| Field | Value |
|-------|-------|
| **Status** | Draft |
| **Author** | Cursor Agent |
| **Created** | 2026-04-15 |
| **Related** | 2026-04-15-wms-roadmap, Issue #388, SPEC-047, ANALYSIS-009 |

## TLDR
**Key Points:**
- Phase 1 creates the minimum durable inventory core: warehouse topology, product inventory profiles, lot-aware stock ledger, balances, reservations, allocations, and adjustment workflows.
- It establishes the first direct contracts with `catalog` and `sales`, including product-level inventory settings and sales-order availability/reservation integration.
- The phase is intentionally backend-first and stops short of receiving, putaway, picking, or packing execution.

**Scope:**
- `Warehouse`, `WarehouseZone`, `WarehouseLocation`
- `ProductInventoryProfile`, `InventoryLot`, `InventoryBalance`, `InventoryReservation`, `InventoryMovement`
- Core CRUD, zod validation, command handlers, admin UI, search config, events, ACL, and i18n
- Direct `catalog` and `sales` integration contracts needed to make inventory useful from day one

**Concerns:**
- Balance and reservation updates are concurrency-sensitive and must be transaction-safe.
- The phase must replace "inventory as metadata" behavior without taking over shipment or commercial return ownership from `sales`.

---

## Overview

Phase 1 turns Open Mercato from a platform with product records and shipment snapshots into a platform with a real inventory engine. It does this by introducing an append-only movement ledger and a derived balance model keyed by warehouse, location, variant, and optional lot/serial buckets. The result is a source of truth that other modules can query and extend safely.

The phase is targeted at warehouse administrators, sales operations users who need availability visibility, and integration authors who require a stable inventory contract.

> **Market Reference**: This phase adopts the "stock ledger + bin/location balance" foundation used by ERPNext and Odoo, along with OpenBoxes-style lot and expiry discipline. It rejects phase-1 adoption of advanced execution logic such as directed putaway or wave planning because those need the inventory core first.

## Problem Statement

Open Mercato currently lacks all of the following:

1. A warehouse/location model that supports multi-warehouse stock segregation.
2. A traceable stock ledger explaining why quantity changed.
3. Reservation semantics that can support sales-order demand without mutating catalog records directly.
4. Product-level inventory behavior settings such as lot tracking, serial tracking, FEFO, safety stock, and reorder points.
5. A stable, additive way to expose inventory state inside `catalog` and `sales`.

Without these pieces:
- integrations cannot map external stock engines safely
- sales users cannot see trustworthy availability
- later execution phases would have no durable stock source to act on

## Proposed Solution

Phase 1 introduces a WMS-owned inventory core with six parts:

1. **Warehouse topology** for warehouses, zones, and hierarchical locations.
2. **Product inventory profile** for variant-level tracking behavior.
3. **Lot and serial-aware inventory buckets** using derived balances.
4. **Append-only movement ledger** as the auditable write model.
5. **Reservation and allocation engine** that can bind demand to stock.
6. **Cross-module projections** into `catalog` and `sales` via widgets and response enrichers.

### Design Decisions

| Decision | Rationale |
|----------|-----------|
| Use `InventoryMovement` as append-only truth and `InventoryBalance` as transactional read model | Supports auditability, replay, and low-latency availability queries |
| Keep reservations separate from balances | Preserves source traceability (`order`, `transfer`, `manual`) and supports lifecycle transitions |
| Store tracking rules on `ProductInventoryProfile` | Prevents catalog schema pollution while keeping product-specific behavior explicit |
| Expose sales inventory data via `_wms.*` enrichments | Matches SPEC-047 and keeps `sales` route ownership intact |
| Keep barcode support API-only in this phase | Allows later scanner/mobile UX without overextending phase 1 |

### Alternatives Considered

| Alternative | Why Rejected |
|-------------|-------------|
| Store quantities directly on `catalog` variants | Cannot support multiple locations, lots, or reservations |
| Derive availability from reservations only without a balance table | Too expensive for operational reads and hard to scale on large ledgers |
| Add warehouse fields directly into `sales_orders` | Violates module-isolation rules and makes WMS a passenger inside `sales` |

## User Stories / Use Cases

- **Warehouse admin** wants to create warehouses and bins so that inventory can be segregated physically.
- **Inventory controller** wants to adjust stock with reasons so that discrepancies are auditable.
- **Sales user** wants to see available quantity and assigned warehouse context on orders so that fulfillment promises are realistic.
- **Catalog admin** wants to mark a variant as FEFO + lot-tracked so that future receiving and picking enforce the correct constraints.
- **Integrator** wants `GET /api/wms/inventory/balances` and reservation APIs so that external systems can read and orchestrate stock safely.

## Architecture

```mermaid
flowchart TD
    catalog[Catalog]
    sales[Sales]
    ui[BackendUi]
    profile[ProductInventoryProfile]
    commands[WmsInventoryCommands]
    ledger[InventoryMovement]
    balances[InventoryBalance]
    reservations[InventoryReservation]

    catalog -->|"variant and product IDs"| profile
    sales -->|"order demand"| commands
    commands --> ledger
    commands --> balances
    commands --> reservations
    balances --> ui
    reservations --> ui
    profile --> ui
```

### Command Flow

```text
API / injected UI action
  -> zod validation
  -> command execute()
  -> withAtomicFlush transaction
  -> append InventoryMovement rows
  -> update InventoryBalance and Reservation rows
  -> emit WMS events
  -> invalidate query index / caches
```

### Commands & Events

Commands introduced in phase 1:
- `createWarehouse`
- `updateWarehouse`
- `createWarehouseZone`
- `updateWarehouseZone`
- `createLocation`
- `updateLocation`
- `createProductInventoryProfile`
- `updateProductInventoryProfile`
- `receiveInventory`
- `reserveInventory`
- `releaseReservation`
- `allocateReservation`
- `moveInventory`
- `adjustInventory`
- `cycleCountReconcile`

Primary events emitted in phase 1:
- `wms.warehouse.created`
- `wms.warehouse.updated`
- `wms.location.created`
- `wms.location.updated`
- `wms.inventory.received`
- `wms.inventory.adjusted`
- `wms.inventory.reserved`
- `wms.inventory.released`
- `wms.inventory.allocated`
- `wms.inventory.moved`
- `wms.inventory.reconciled`
- `wms.inventory.low_stock`

Events consumed by WMS (subscribers):

| Event | Source Module | WMS Action |
|-------|-------------|------------|
| `sales.order.confirmed` | Sales | Create inventory reservation for order line items (`source_type = order`) |
| `sales.order.cancelled` | Sales | Release active reservations that have no non-cancelled pick task, including an allocated reservation with no pick task. A reservation with a non-cancelled pick task follows the phase 3 order-cancel rules |
| `sales.document.totals.calculated` | Sales | For a confirmed order, trim each reservation above what its lines need down to the required quantity in place (variants with an allocated reservation are skipped) |

Undo expectations:
- CRUD-style configuration commands are undoable by reverting fields or soft-deleting the created row.
- Primary warehouse reassignment captures `demotedPrimariesBefore` in warehouse create/update undo payloads; undo re-promotes a demoted sibling only while it is live, active and no other warehouse is primary.
- Inventory mutations must write inverse movement entries rather than mutating historical ledger rows.
- Reconcile/adjust commands must preserve before/after bucket snapshots for reversal.

## Data Models

### Warehouse
- `id`: UUID
- `name`: string
- `code`: string, unique per organization
- `is_active`: boolean
- `is_primary`: boolean, at most one `true` per organization (partial unique index)
- `address_line1`, `city`, `postal_code`, `country`, `timezone`
- standard tenant/org/lifecycle columns

### WarehouseZone
- `id`: UUID
- `warehouse_id`: UUID
- `code`: string
- `name`: string
- `priority`: number

### WarehouseLocation
- `id`: UUID
- `warehouse_id`: UUID
- `code`: string, unique per warehouse
- `type`: `zone | aisle | rack | bin | slot | dock | staging`
- `parent_id`: UUID nullable
- `is_active`: boolean
- `capacity_units`, `capacity_weight`: numeric nullable
- `constraints`: jsonb for temperature/hazmat/size rules

### ProductInventoryProfile
- `id`: UUID
- `catalog_product_id`: UUID
- `catalog_variant_id`: UUID nullable
- `default_uom`: string
- `track_lot`: boolean
- `track_serial`: boolean
- `track_expiration`: boolean
- `default_strategy`: `fifo | lifo | fefo`
- `reorder_point`: numeric
- `safety_stock`: numeric

All entities include the global columns: `id (uuid)`, `created_at`, `updated_at`, `deleted_at`, `tenant_id`, `organization_id`, `metadata (jsonb)`.

### InventoryLot
- `id`: UUID
- `catalog_variant_id`: UUID
- `sku`: string snapshot
- `lot_number`: string
- `batch_number`: string nullable
- `manufactured_at`, `best_before_at`, `expires_at`
- `status`: `available | hold | quarantine | expired`

### InventoryBalance
- `id`: UUID
- `warehouse_id`: UUID
- `location_id`: UUID
- `catalog_variant_id`: UUID
- `lot_id`: UUID nullable
- `serial_number`: string nullable
- `quantity_on_hand`: numeric
- `quantity_reserved`: numeric
- `quantity_allocated`: numeric
- computed `quantity_available`

Indexes required:
- `(organization_id, warehouse_id, catalog_variant_id)`
- `(organization_id, location_id, catalog_variant_id)`
- `(organization_id, lot_id)` when `lot_id` is not null
- partial unique index on serial-number buckets where `serial_number is not null`

### InventoryReservation
- `id`: UUID
- `warehouse_id`: UUID
- `catalog_variant_id`: UUID
- `lot_id`: UUID nullable
- `serial_number`: string nullable
- `quantity`: numeric
- `source_type`: `order | transfer | manual`
- `source_id`: UUID
- `expires_at`: timestamp nullable
- `status`: `active | released | fulfilled`
- `order_cancelled_at`: timestamp nullable. Set only by the phase 3 `sales.order.cancelled` subscriber. Public reserve, allocate, and release do not accept or clear it.

Indexes required:
- `(organization_id, source_type, source_id)`
- `(organization_id, warehouse_id, catalog_variant_id, status)`

### InventoryMovement
- `id`: UUID
- `warehouse_id`: UUID
- `location_from_id`: UUID nullable
- `location_to_id`: UUID nullable
- `catalog_variant_id`: UUID
- `lot_id`: UUID nullable
- `serial_number`: string nullable
- `quantity`: numeric
- `type`: `receipt | putaway | pick | pack | ship | adjust | transfer | cycle_count | return_receive`
- `reference_type`: `po | so | transfer | manual | qc | rma`
- `reference_id`: UUID
- `performed_by`: UUID
- `performed_at`: timestamp
- `received_at`: timestamp (stock-rotation timestamp inherited from the original inbound receipt; equals `performed_at` on direct receipt rows)
- `reason`: string nullable

Indexes required:
- `(organization_id, catalog_variant_id, received_at desc)`
- `(organization_id, reference_type, reference_id)`
- `(organization_id, warehouse_id, performed_at desc)`

## API Contracts

### CRUD Resources

Collection routes:
- `GET|POST /api/wms/warehouses`
- `GET|POST /api/wms/zones`
- `GET|POST /api/wms/locations`
- `GET|POST /api/wms/inventory-profiles`
- `GET|POST /api/wms/lots`

Member routes:
- `GET|PUT|DELETE /api/wms/warehouses/:id`
- `GET|PUT|DELETE /api/wms/zones/:id`
- `GET|PUT|DELETE /api/wms/locations/:id`
- `GET|PUT|DELETE /api/wms/inventory-profiles/:id`
- `GET|PUT|DELETE /api/wms/lots/:id`

Read-only collection routes:
- `GET /api/wms/inventory/balances`
- `GET /api/wms/inventory/movements`
- `GET /api/wms/inventory/reservations`

#### Operational dashboard
- `GET /api/wms/dashboard/operational`
- Optional query: `warehouseId` (UUID) scopes KPIs, expiry rows, trends, and activity to one warehouse; omit for tenant-wide aggregation
- Response fields:
  - `lastUpdatedAt`: ISO timestamp when the payload was assembled
  - `warehouseId`: selected warehouse id or `null` for all warehouses
  - `kpis`: six KPI cards (`lowStock`, `reorderCritical`, `expiringSoon`, `pastDue`, `agingReservations`, `todaysMoves`) with `count`, `deltaSinceYesterday`, and 7-day `sparkline`
  - `expiryLots`: up to five expiring-soon and five past-due lot preview rows with `id`, `lotNumber`, `sku`, `expiresAt`, `availableQuantity`, and `category` (`expiringSoon` | `pastDue`); only lots with available on-hand stock in the selected scope
  - `monthlyTrends`: six-month receive vs allocate movement counts
  - `recentActivity`: latest inventory movements with SKU, location label, and reference metadata
- Errors: `401` unauthorized, `404` unknown `warehouseId`

All list routes:
- accept `page`, `pageSize`, `search`, and entity-specific filters
- default to `pageSize = 25`
- reject `pageSize > 100`
- must opt into query index coverage where entity types are indexable

### Custom Action Endpoints

#### Reserve inventory
- `POST /api/wms/inventory/reserve`
- Request:
```json
{
  "warehouseId": "uuid",
  "catalogVariantId": "uuid",
  "quantity": "5",
  "sourceType": "order",
  "sourceId": "uuid",
  "strategy": "fifo"
}
```
- Response:
```json
{
  "ok": true,
  "reservationId": "uuid",
  "allocatedBuckets": [
    { "locationId": "uuid", "lotId": "uuid", "quantity": "3" }
  ]
}
```
- Errors: `409 insufficient_stock`, `422 invalid_tracking_state`

#### Release reservation
- `POST /api/wms/inventory/release`
- A caller releasing a quantity can supply the optional `Idempotency-Key` header. Keep it stable for retries of that release and use a new key for each independent release. A matching replay returns success without changing stock again. Reusing the key on that reservation for different release details returns 409. Unkeyed partial releases remain independent operations.
- Allocation saves the event identity and quantity in the same transaction as the balance change. If publication fails, retrying allocation on the active reservation publishes the pending event without moving the stock a second time. A claim expires after 60 seconds. After queue acceptance, persistent subscribers can retry with the same delivery ID.
- Request: `{ "reservationId": "uuid", "reason": "order_cancelled" }`
- Response: `{ "ok": true }`
- A reservation with no non-cancelled pick task releases as before. `allocationState = allocated` decrements `quantity_allocated`. Every other state decrements `quantity_reserved`. A non-cancelled pick task returns `409 release_blocked_by_wave` and writes nothing. The phase 3 order-cancel subscriber handles that reservation.

#### Allocate reservation
- `POST /api/wms/inventory/allocate`
- Request: `{ "reservationId": "uuid", "buckets": [{ "balanceId": "uuid", "quantity": "2" }] }`
- `buckets` is optional. Omitted, allocate moves every still-reserved bucket (the original behavior). When present, only those buckets move from `quantity_reserved` to `quantity_allocated`.
- Response: `{ "ok": true, "allocationState": "allocated" }`
- `allocationState` may also be `partial` when reserved and allocated buckets remain on the same reservation. Phase 3 release uses the filter so a second wave cannot allocate stock already sitting on the pack location. See `2026-04-15-wms-phase-3-picking-packing.md`.

#### Adjust inventory
- `POST /api/wms/inventory/adjust`
- Request: `{ "warehouseId": "uuid", "locationId": "uuid", "catalogVariantId": "uuid", "delta": "-2", "reason": "damage" }`
- Response: `{ "ok": true, "movementId": "uuid" }`
- Errors: `409 insufficient_stock`, `422 invalid_location`, `422 inactive_location` when a positive `delta` targets a location with `isActive: false`, `422 lot_required` / `serial_required`

#### Move inventory
- `POST /api/wms/inventory/move`
- Request: `{ "warehouseId": "uuid", "fromLocationId": "uuid", "toLocationId": "uuid", "catalogVariantId": "uuid", "lotId": "uuid", "quantity": "5", "reason": "replenishment" }`
- Response: `{ "ok": true, "movementId": "uuid" }`
- Errors: `409 insufficient_stock`, `422 invalid_location`, `422 inactive_location` when `toLocationId` is inactive (an inactive source can still be drained)

#### Cycle count
- `POST /api/wms/inventory/cycle-count`
- Request: `{ "warehouseId": "uuid", "locationId": "uuid", "catalogVariantId": "uuid", "countedQuantity": "12", "reason": "cycle_count" }`
- Optional `expectedOnHand` accepts a quantity as a number or numeric string. It must match the on-hand in the tenant's warehouse, location, variant, lot, and serial bucket. The warehouse and location must belong to the requested organization. Legacy balances stamped with another organization in the same tenant remain addressable through their warehouse. The command checks this inside the transaction after acquiring the balance lock or the bucket creation lock and before making any writes. A missing bucket has an on-hand of zero.
- Response: `{ "ok": true, "adjustmentDelta": "1" }`
- Errors: `409 stale_balance` when `expectedOnHand` differs from the locked on-hand. The response supplies the locked quantity in `currentOnHand` for the next review. The balance and movement ledger stay unchanged. A retry of an already posted adjustment returns its existing movement without changing the balance.
- Errors: `409 insufficient_stock` (body adds `countedQuantity`, `committedQuantity`) when a negative variance would drop on-hand below the bucket's `quantity_reserved + quantity_allocated`; the same availability bound as a negative `adjust`. Release the affected reservations first, then recount. Positive variances are never blocked by availability; on an inactive location they are refused with `422 inactive_location`, because they add stock there like a positive `adjust`. `422 lot_required` / `serial_required` as for adjust.

### Inventory Strategy Rules

Reservation and allocation commands consume stock buckets according to the variant's `ProductInventoryProfile.default_strategy`:

| Strategy | Ordering Rule |
|----------|--------------|
| FIFO | Oldest `InventoryMovement.received_at` first |
| LIFO | Newest `InventoryMovement.received_at` first |
| FEFO | Earliest `InventoryLot.expires_at` first; fallback to FIFO when expiry is missing |

Respect `track_lot` / `track_serial` / `track_expiration` flags on the variant profile. If `track_expiration = true`, FEFO is mandatory regardless of `default_strategy`. `received_at` is the canonical stock-rotation timestamp for a bucket and is inherited from the original receipt-side movement even when later operational movements occur.

**Lot eligibility (ledger integrity):** Only lots with `status = available` and (`expires_at` null or `expires_at > now`) are eligible for reservation across all strategies. See [2026-06-13-wms-ledger-integrity.md](2026-06-13-wms-ledger-integrity.md).

### Ledger Integrity (follow-up spec)

See [2026-06-13-wms-ledger-integrity.md](2026-06-13-wms-ledger-integrity.md) for:
- Idempotency keys on movements and reservations
- Ledger↔balance reconciliation (`mercato wms verify-balances`)
- Auto-reserve per-variant isolation and `wms.inventory.reservation_shortfall`
- `GET /api/wms/inventory/movements?locationId=`

### Validation Rules

All validators live in `data/validators.ts`:

- `warehouseCreateSchema`: `name` required, `code` required and unique per organization, `isPrimary` optional with at-most-one enforcement per organization in commands (sibling primaries demoted org-wide via `enforcePrimaryWarehouse`; undo re-promotes a sibling from `demotedPrimariesBefore` only while it is live, active and no other warehouse is primary); rejects `isPrimary=true` when `isActive=false`; deactivating a primary warehouse auto-clears `isPrimary`
- `locationCreateSchema`: validate hierarchy (`parent_id` must belong to same warehouse), capacity constraints (`capacity_units` / `capacity_weight` non-negative when provided)
- `inventoryAdjustSchema`: `reason` required, `delta` must be non-zero
- `reservationCreateSchema`: `quantity` must be positive, must not exceed `quantity_available` in target buckets
- `lotCreateSchema`: `expires_at >= best_before_at >= manufactured_at` when dates are provided
- `wms.lots.update`: when any date is patched, checks the stored dates merged with the patched ones in the same order as create (`inventoryLotDateOrderingSchema`)
- `wms.inventoryProfiles.create` / `.update`: `catalogVariantId`, when set, must be a live variant of `catalogProductId` in the same tenant and organization (`422`, `catalogVariantId` field error); update re-checks only when the product or variant changes
- `movementCreateSchema`: enforce valid `type` and `reference_type` combinations
- `cycleCountCreateSchema`: `countedQuantity` and `reason` required; used by `POST /api/wms/inventory/cycle-count` / `cycleCountReconcile`

Command rules:

- `wms.warehouses.delete` (and the undo of `wms.warehouses.create`): refused with `409 warehouse_has_stock` while any live balance in the warehouse has non-zero on-hand, reserved or allocated quantity
- `wms.locations.create`, `wms.locations.update`, `wms.locations.delete` and their undos: run inside a transaction using deterministic warehouse-first (`PESSIMISTIC_WRITE` in ascending warehouse ID order) then location-row (`PESSIMISTIC_WRITE`, ascending location ID order) lock ordering so concurrent receipts, child creates, moves and archives serialize without deadlocking; return `409 location_moved` when a location changes warehouse before its lock is acquired
- `wms.locations.delete` (and the undo of `wms.locations.create`): refused with `409 location_has_children` while any non-deleted child location references it as `parent`
- `wms.locations.delete` (and the undo of `wms.locations.create`): refused with `409 location_has_stock` while any live balance in the location has non-zero on-hand, reserved or allocated quantity; checked after the child-location check, under the same locks
- `wms.locations.update`: refused with `409 location_has_children` or `409 location_has_stock` when moving a location with live children or live stock to another warehouse, with `422 location_parent_warehouse_mismatch` when `parentId` belongs to another warehouse, and with `422 location_parent_cycle` when `parentId` is the location itself or one of its descendants; undoing a location update or archive restores the location at the root instead of closing a loop
- `wms.inventory.receive`, `wms.inventory.move` (target), `wms.inventory.adjust` (`delta > 0`) and `wms.inventory.cycleCount` (positive variance): refused with `422 inactive_location` when the location has `isActive: false`; checked after the idempotent-replay lookup
- `wms.inventory.receive` (including ASN line and scan receipts), `wms.inventory.adjust` (`delta > 0`) and `wms.inventory.cycleCount` (positive variance): refused with `422 inactive_warehouse` when the warehouse has `isActive: false`; checked after the idempotent-replay lookup. Moves within the warehouse, negative adjustments and lowering counts still work so its stock can be drained

### Catalog Integration Contracts

WMS owns inventory behavior while `catalog` remains the system of record for product master data.

Phase-1 direct integrations:
- WMS injects inventory-profile fields into product or variant edit forms rather than modifying catalog ORM entities.
- `catalog` detail/list surfaces may receive `_wms.inventoryProfile`, `_wms.stockSummary`, and `_wms.reorderStatus` additive fields via enrichers.
- The incomplete catalog-side low-stock concept is replaced by WMS-owned event emission: `wms.inventory.low_stock`.

Proposed injected fields:
- `manageInventory`
- `defaultStrategy`
- `trackLot`
- `trackSerial`
- `trackExpiration`
- `reorderPoint`
- `safetyStock`

### Sales Integration Contracts

Phase 1 is the first direct `sales` integration and uses the patterns described in SPEC-047.

Direct contracts:
- `InventoryReservation.source_type = "order"` with `source_id = sales_order_id`
- sales detail pages opt into WMS enrichers exposing `_wms.stockSummary`, `_wms.reservationSummary`, `_wms.assignedWarehouseId` (falls back to org primary warehouse when no active reservations exist)
- sales items tables may receive an injected "Warehouse Stock" column using `data-table:sales.order.items:*`
- optional warehouse assignment on sales documents is WMS-owned via an additive extension entity or WMS-specific command route, not a `sales` schema change

Example enriched payload fragment:
```json
{
  "id": "sales-order-id",
  "_wms": {
    "assignedWarehouseId": "warehouse-id",
    "stockSummary": [
      { "catalogVariantId": "variant-id", "available": "14", "reserved": "5" }
    ],
    "reservationSummary": {
      "status": "fully_reserved",
      "reservationIds": ["reservation-id"]
    }
  }
}
```

Out of scope for phase 1:
- creating or updating `SalesShipment`
- carrier label purchase
- pick/pack execution

## Internationalization (i18n)

Required key families:
- `wms.warehouses.*`
- `wms.locations.*`
- `wms.inventoryProfiles.*`
- `wms.inventoryBalances.*`
- `wms.inventoryMovements.*`
- `wms.inventoryReservations.*`
- `wms.errors.insufficientStock`
- `wms.errors.invalidLot`
- `wms.errors.serialConflict`
- `wms.widgets.sales.stockSummary.*`
- `wms.widgets.catalog.inventoryProfile.*`

## UI/UX

Backend pages introduced in phase 1:
- `/backend/wms` operational dashboard
- `/backend/wms/warehouses`
- `/backend/wms/locations`
- `/backend/wms/inventory`
- `/backend/wms/movements`
- `/backend/wms/reservations`

UI patterns:
- `CrudForm` for warehouse, zone, location, and inventory-profile maintenance
- `DataTable` for balances, movements, and reservations
- `StatusBadge` for lot, reservation, and availability states
- The cycle count wizard holds the on-hand preview fixed during review and sends it as `expectedOnHand` when the operator commits. A stale refusal returns the operator to the counting step with the entered count intact. The operator must load and review the updated variance before committing again.
- injected sales and catalog widgets must use existing extension points rather than fork host pages

## Migration & Compatibility

- This phase adds new WMS tables and `/api/wms/**` routes only.
- No existing `catalog` or `sales` route is removed or renamed.
- Cycle-count callers that omit `expectedOnHand` continue to reconcile against the current on-hand. The optional precondition requires no data migration or client upgrade.
- Existing warehouse-assignment URLs and requests without `organizationId` continue to use the request organization. Explicit organization requests use the order organization for data and permissions. A scoped GET can return the optional `canManageAssignment` capability. Creating an assignment requires a live order that the `wms_sales` lookup can verify.
- Targeted reservations can replay matching legacy reservations. During rollout or rollback, route targeted reservation writes through a consistent application version until outstanding requests with targeted keys complete. Older instances cannot replay those keys.
- All foreign-module enrichments remain additive under `_wms`.
- `GET /api/wms/inventory/reservations` adds optional `allocation_state` values `reserved` and `allocated`. Interpret this field for active reservations. Use the existing `status` field for released and fulfilled reservations and for API sorting. Legacy records without allocation metadata resolve to `reserved`. When the scoped lookup cannot resolve a record, the response omits the field and the UI withholds Allocate. The internal metadata stays outside the response and public filter policy. This change requires no data migration or client upgrade.
- Event IDs introduced here become frozen contracts; naming must remain singular and stable.
- `DELETE /api/wms/warehouses` and the undo of a warehouse create can return `409 warehouse_has_stock` (added 2026-11-28); warehouses already archived with stock are not repaired.
- `DELETE /api/wms/locations` and the undo of a location create can return `409 location_has_children` or `409 location_moved`, and `PUT /api/wms/locations` can return `409 location_moved` (added 2026-12-12); existing orphaned child pointers are not repaired.
- `DELETE /api/wms/locations` and the undo of a location create can also return `409 location_has_stock`; `PUT /api/wms/locations` can return `409 location_has_children`, `409 location_has_stock`, `422 location_parent_warehouse_mismatch`, or `422 location_parent_cycle`; undo of a location update or archive re-roots the location instead of closing a loop (added 2026-12-16); pre-existing loops or archived stocked locations are not repaired.
- `POST /api/wms/inventory/receive`, `/move`, `/adjust` and `/cycle-count` return `422 inactive_location` when the write would add stock to an inactive location (added 2026-12-16); stock already in such a location can still be moved out or adjusted down.
- `POST /api/wms/inventory/receive`, `/adjust`, `/cycle-count`, `/api/wms/asns/{id}/receive` (QC pass) and `/api/wms/scan/receive` return `422 inactive_warehouse` when the write would add stock to a deactivated warehouse (added 2026-12-18); `POST /api/wms/inventory/import/validate` marks such rows as errors with `inactive_warehouse`, and `/import/apply` fails them with the same code.
- If current product forms already show placeholder inventory flags, WMS becomes the owner of the data behind those flags via injected UI and command-backed APIs rather than direct catalog schema mutation.

## Implementation Plan

### Story 1: Module foundation
1. Scaffold `wms` with `index.ts`, `acl.ts`, `setup.ts`, `events.ts`, `search.ts`, `translations.ts`, `notifications.ts`, `data/entities.ts`, `data/validators.ts`, `api/openapi.ts`.
2. Register default ACL features:
   - `wms.view` — read-only access to all WMS pages
   - `wms.manage_warehouses` — create/edit warehouses
   - `wms.manage_locations` — create/edit locations and zones
   - `wms.manage_zones` — create/edit warehouse zones
   - `wms.manage_inventory` — general inventory management
   - `wms.manage_reservations` — create/release/allocate reservations
   - `wms.adjust_inventory` — adjust inventory and execute moves
   - `wms.cycle_count` — perform cycle count reconciliation
   - `wms.import` — validate and apply CSV inventory imports
3. Seed WMS-specific default roles in `setup.ts` (`operator`, `supervisor`) with ACL grants via `defaultRoleFeatures`. Roles are created idempotently in `seedDefaults`; ACL rows are merged by `ensureCustomRoleAcls` after seeding and by `yarn mercato auth sync-role-acls` for existing tenants.
4. Add search and i18n generation hooks.

#### Default role matrix (Month 1)

| Role | Intended user | WMS features |
|------|---------------|--------------|
| `operator` | Floor staff — adjust stock, run simple cycle counts, read operational views | `wms.view`, `wms.adjust_inventory`, `wms.receive_inventory`, `wms.cycle_count` |
| `supervisor` | Warehouse lead — operator flows plus master-data maintenance and CSV import | operator features + `wms.import` + all `wms.manage_*` (`manage_warehouses`, `manage_zones`, `manage_locations`, `manage_inventory`, `manage_reservations`) |
| `employee` | General back-office user (built-in) | `wms.view` only |
| `admin` | Tenant administrator (built-in) | `wms.*` |

`wms.receive_inventory` (Phase 2 addition, see `.ai/specs/2026-04-15-wms-phase-2-inbound-putaway.md`) is an operator-level, day-to-day receiving task and is granted to `operator` alongside the Month-1 features above; `wms.manage_warehouses` and `wms.manage_locations` are master-data changes reserved for `supervisor` only (issue #4102).

**Existing tenants:** run `yarn mercato seed:defaults` (creates missing `operator`/`supervisor` roles) then `yarn mercato auth sync-role-acls` to merge new default grants without removing custom ACL edits. Because the sync is additive-only, a tenant whose `operator` role already drifted to include `wms.manage_warehouses`/`wms.manage_locations` (e.g. from before this fix) must have those boxes unchecked manually on the role edit page — the sync command will not revoke previously granted features.

#### Reserved role names

The tenant role slugs `operator` and `supervisor` are **reserved by the WMS module**. WMS seeds them idempotently in `setup.ts` (`seedDefaults` → `ensureRoles`) and maps ACL grants through `defaultRoleFeatures` in `packages/core/src/modules/wms/lib/roleFeatures.ts`. Display labels live under `auth.roles.operator` / `auth.roles.supervisor` in auth i18n.

Other modules MUST NOT create or depend on tenant roles named `operator` or `supervisor` without coordinating with WMS — reuse would collide with WMS seeding, ACL sync, and backoffice role labels. Prefer module-specific role slugs (for example `pos_cashier`) or document a shared convention before introducing overlapping names.

#### Inventory bootstrap import decision (2026-06-01)

**Decision:** Month 1 onboarding starts with a **thin CSV MVP** import path — **validate → report → apply** — wired to `wms.import` and the inventory console import UI. This is an **active deliverable**, not deferred or waived.

**Rationale:** The WMS roadmap treats CSV bootstrap as a hard blocker for large catalogs (10k+ SKUs) and a must-have for first merchants above ~2k SKUs. A thin MVP unblocks opening balances without waiting for ERP-grade integration.

**Scope (MVP):** CSV upload, column mapping, validation report, apply via adjustment ledger. Full ERP sync adapters remain out of scope for Phase 1. The `quantity` column supports two explicit, mutually exclusive modes selected via a Step 1 checkbox ("Reconcile to exact balance"), because merchants need both bootstrap paths (issue #4105):
- **Additive (default, unchecked):** `quantity` is the amount received into that warehouse/location bucket, added to whatever on-hand quantity already exists there (`delta = quantity`). Never reduces stock.
- **Reconcile (opt-in, checked):** `quantity` is the absolute target on-hand balance for that bucket (`delta = quantity - currentOnHand`); this can reduce stock and surfaces an explicit "will change existing stock levels" warning banner on the Step 3 preview, listing the current → new quantity per affected row, before the user commits. Intended for full stocktakes / initial opening-balance loads.

The apply endpoint recalculates the reconcile-mode delta against the live balance to guard against staleness between validate and apply. A revalidated retry must match the original absolute target. Apply checks for a committed movement within the scoped batch row lock before treating a zero delta as a new no-op.

The import dialog stays open on a partial apply, shows the result, and keeps the original batch ID on retry and revalidation. The movement records the submitted row's normalized fingerprint and import identity in the same transaction as the stock change. Command interceptor rewrites can change the posted adjustment while the retry still matches the submitted inventory row.

The import dialog, JSON CSV validation, and file upload accept comma and semicolon separators. The parser compares required inventory mappings and sampled row widths, with commas on a tie. Quoted cells retain separators and escaped quotes across line breaks.

Apply requests with a repeated row number receive HTTP 400 before any adjustments. The route checks both the incoming payload and mutation-guard rewrites. An additive retry reuses committed movements when the batch row, target bucket, and movement quantity match. It reports `import_row_replay_mismatch` when the target or amount changed. Rows that did not commit can still apply on retry, and a new batch can import the same file again. Older movements are matched through their scoped batch and row metadata. Reconcile requests continue to validate the delta against live stock.

**Alternative considered:** API-only bulk bootstrap — rejected for Month 1 because operations teams expect spreadsheet-based cutover for initial stock loads.

### Story 2: Core data model and write engine
1. Implement entities and migrations for phase-1 tables.
2. Add zod validators for create/update and action routes.
3. Implement inventory commands with `withAtomicFlush`.
4. Emit CRUD and inventory events after successful commits.

### Story 3: Backend UI
1. Build warehouse/location/profile forms and list pages.
2. Build balances, movements, and reservations tables with filters.
3. Add empty/loading/error states consistent with `@open-mercato/ui`.

### Story 4: Catalog and sales integration
1. Add response enrichers for `sales` and `catalog`.
2. Add injected widgets for catalog inventory profile fields and sales stock context.
3. Add reservation APIs and host-module opt-in wiring.

### Testing Strategy

### Integration Coverage

| ID | Type | Scenario | Primary assertions |
|----|------|----------|--------------------|
| WMS-P1-INT-01 | API | Create warehouse, zone, and location hierarchy | records persist with tenant/org scoping and parent-child hierarchy validation |
| WMS-P1-INT-02 | API | Create inventory profile for a tracked variant | profile stores FEFO/lot/serial configuration and rejects invalid combinations |
| WMS-P1-INT-03 | API | Reserve inventory successfully from available balance | reservation row created, balance buckets updated, `_wms.reservationSummary` eligible for enrichment |
| WMS-P1-INT-04 | API | Release reservation | reservation status becomes `released`, reserved quantity returns to availability |
| TC-WMS-019 | UI/API | Allocate a fixture from Reservations and confirm its state in Inventory | the row refreshes to Allocated and offers Release; the API retains `status: active`, exposes `allocation_state: allocated`, and omits internal metadata; reserved and allocated balances reconcile |
| WMS-P1-INT-05 | API | Adjust and cycle-count inventory | movement rows appended, balances updated, no historical movement mutation |
| WMS-P1-INT-06 | API | Reject reservation when stock is insufficient | route returns `409 insufficient_stock` and balances remain unchanged |
| WMS-P1-INT-07 | API | Enrich opted-in sales order response with `_wms.*` payload | additive namespace only, no sales-owned field mutation |
| WMS-P1-INT-08 | UI | Manage warehouses and locations from backend | CRUD flow works via `CrudForm`/`DataTable`, validation and success states visible |
| WMS-P1-INT-13 | UI | Adjust and cycle-count from inventory console (`/backend/wms/inventory`) | ACL-gated actions visible; adjust dialog posts `POST /api/wms/inventory/adjust`; 3-step cycle-count wizard posts `POST /api/wms/inventory/cycle-count`; balances/movements refresh after success |
| WMS-P1-INT-09 | API/Concurrency | Competing reservations on the same hot SKU | only one reservation succeeds, no negative availability or duplicate bucket consumption |
| WMS-P1-INT-10 | API/Auth | Deny inventory mutation without WMS feature grant | request is rejected and no side effects are persisted |
| WMS-P1-INT-11 | API | Primary warehouse create/update enforces at-most-one invariant | sibling primaries demoted org-wide; undo restores demoted siblings; enricher falls back to primary when unreserved |
| WMS-P1-INT-12 | API | Reject inactive warehouse as primary | create/update return `422` with `isPrimary` field error; deactivating primary auto-clears `isPrimary` |
| TC-WMS-025 | API | Validate and apply comma CSV, reject duplicate row numbers, and retry a batch | concurrent edited retries post one movement, a changed zero row conflicts, a fresh zero row skips, and a revalidated reconcile retry must match the original target |
| TC-WMS-IMPORT-SEP-001 | API/UI | Validate quoted semicolon CSV and apply a UTF-8 upload through the Polish import dialog | six columns map, one row posts, and the balance reflects the imported quantity |
| TC-WMS-IMPORT-RETRY-001 | UI/API | Download the import template, upload a comma file, and retry after a location moves during the batch | partial apply stays open, revalidation keeps the original batch ID, and each movement and balance change occurs once |
| TC-WMS-INACTIVE-LOC-001 | API/UI | Receive, move in, positive adjust and a raising cycle count into an inactive location | each returns `422 inactive_location` and on-hand is unchanged; moving out and a negative adjust still work; the Move dialog shows the translated message |
| TC-WMS-INACTIVE-WH-001 | API/UI | Receive, an ASN line receipt, positive adjust and a raising cycle count in a deactivated warehouse | each returns `422 inactive_warehouse` and on-hand is unchanged; a negative adjust still works; the Adjust dialog shows the translated message |

### Unit Coverage

- reservation strategy ordering (`fifo`, `lifo`, `fefo`)
- availability math and over-reservation prevention
- low-stock threshold evaluation from profile + balance state
- serial bucket uniqueness enforcement
- primary warehouse policy (`resolvePrimaryWarehouseId`, primary-first reservation ordering)
- warehouse primary demotion undo round-trip (`demotedPrimariesBefore`)
- inactive-primary validation and deactivation auto-clear behavior

### Integration Test Notes

- Fixtures should create catalog product/variant records through supported APIs, then create WMS-owned state on top.
- The sales enrichment test must use an opted-in `sales` route and assert that only `_wms.*` fields are added.
- The concurrency scenario should run with separate requests or transactions, not sequential stubbing.

### Coverage Status Notes

- Implemented targeted Playwright specs `TC-WMS-018` through `TC-WMS-021` to cover hierarchy/profile validation, cycle-count and allocation, ACL denial plus backend UI CRUD, and competing reservation concurrency.
- Implemented targeted Jest coverage for `fifo`/`lifo`/`fefo` ordering, low-stock threshold evaluation, and validator rules under `packages/core/src/modules/wms/lib/__tests__/inventoryPolicy.test.ts` and `packages/core/src/modules/wms/data/__tests__/validators.test.ts`.
- Targeted Jest verification passes locally for the WMS unit subset (`inventoryPolicy`, `validators`, `enrichers`, `primaryWarehousePolicy`, `configuration.primaryWarehouse`, `configuration.undo`).
- API verification confirmed the phase-1 gaps materially covered by the new specs, including the allocation regression fixed during this pass (`reserve` now persists reserved quantity before `allocate` transitions it to allocated state).
- Fresh-session Playwright verification now passes for the full WMS phase-1 subset: `TC-WMS-018`, `TC-WMS-019`, `TC-WMS-020`, and `TC-WMS-021` completed green in one run (`7 passed`, `35.6s`) after restarting the app runtime.
- The only rerun-only fix needed during verification was stabilizing the warehouse CRUD dialog locators in `TC-WMS-020` to target the rendered textbox controls inside the modal instead of inaccessible label bindings.
- **2026-05-27 — Inventory console mutation UI**: `WmsInventoryConsolePage` ships production adjust (dialog) and simple 3-step cycle-count (count → variance → post) flows gated by `wms.adjust_inventory` / `wms.cycle_count`. API paths remain covered by `TC-WMS-019` and adjust-related specs.
- **2026-06-01 — Playwright UI coverage**: `TC-WMS-INVENTORY-UI-001.spec.ts` covers `WMS-P1-INT-13` (inventory console adjust + cycle-count flows). `TC-WMS-DASHBOARD-UI-001.spec.ts` and `TC-WMS-IMPORT-UI-001.spec.ts` add operational dashboard and import UI smoke coverage respectively.

## Risks & Impact Review

#### Double Reservation Under Concurrency
- **Scenario**: Two requests reserve the same last available quantity before either transaction commits.
- **Severity**: Critical
- **Affected area**: Reservation APIs, sales availability UI, future picking
- **Mitigation**: Lock the candidate balance buckets in deterministic order and commit ledger + balance + reservation updates atomically.
- **Residual risk**: Contention retries may surface as transient 409 responses; acceptable for operational systems.

#### Catalog and WMS Drift
- **Scenario**: Product inventory settings are stored partially in catalog placeholders and partially in WMS profiles.
- **Severity**: High
- **Affected area**: Product forms, future receiving and picking behavior
- **Mitigation**: WMS becomes the sole owner of inventory behavior data; catalog only renders WMS-owned injected fields.
- **Residual risk**: Legacy UI labels may still reference "inventory controls" generically; acceptable if the source-of-truth stays singular.

#### Sales Promise Mismatch
- **Scenario**: Sales pages show stale availability because enrichers or cache invalidation are incomplete after inventory writes.
- **Severity**: High
- **Affected area**: Order planning, customer promise dates
- **Mitigation**: Every inventory mutation invalidates related WMS and enriched sales cache aliases; enrichers must batch-read balances to avoid N+1 lag.
- **Residual risk**: Short-lived read-after-write lag can still occur under cache failure; acceptable if the API falls back to live queries.

#### Ledger Growth
- **Scenario**: High-volume tenants create very large movement tables that slow operational reads.
- **Severity**: Medium
- **Affected area**: Movement history, analytics, reconciliation
- **Mitigation**: Derived balances serve operational reads; movement APIs use filtered pagination and supporting indexes.
- **Residual risk**: Long-range history queries may later need archival or partitioning; acceptable for phase 1.

## Final Compliance Report — 2026-04-15

### AGENTS.md Files Reviewed
- `AGENTS.md`
- `.ai/specs/AGENTS.md`
- `packages/core/AGENTS.md`
- `packages/core/src/modules/sales/AGENTS.md`

### Compliance Matrix

| Rule Source | Rule | Status | Notes |
|-------------|------|--------|-------|
| root AGENTS.md | No direct ORM relationships between modules | Compliant | Catalog and sales integrations use FK IDs, enrichers, and widgets only |
| root AGENTS.md | Validate all inputs with zod | Compliant | Validators are required for CRUD and action routes |
| root AGENTS.md | Use command pattern for writes | Compliant | Every mutation is command-backed |
| root AGENTS.md | Every dialog/form path must use shared UI patterns | Compliant | CrudForm/DataTable mandated for backend surfaces |
| packages/core/AGENTS.md | `makeCrudRoute` with `indexer: { entityType }` | Compliant | Required for CRUD resources |
| packages/core/AGENTS.md | Response enrichers must namespace fields | Compliant | All foreign projections use `_wms.*` |
| packages/core/src/modules/sales/AGENTS.md | Sales owns shipments and returns | Compliant | Phase 1 stops at reservations and availability projection |

### Internal Consistency Check

| Check | Status | Notes |
|-------|--------|-------|
| Data models match API contracts | Pass | Each action route maps to concrete phase-1 entities |
| API contracts match UI/UX section | Pass | Backend pages correspond to CRUD and action APIs |
| Risks cover all write operations | Pass | Reservation, balance, cache, and growth risks covered |
| Commands defined for all mutations | Pass | Configuration and stock mutations all have commands |
| Cache strategy covers all read APIs | Pass | Enrichment invalidation rules are explicit |

### Non-Compliant Items

None.

### Verdict

- **Fully compliant**: Approved — ready for implementation

## Changelog

### 2026-12-26

- #14395 protects stocked lots on reassignment and undo, serializes receipts by lot number, checks lot eligibility at allocation, suppresses replayed allocation events and uses receipt age to break FEFO ties. Quantity releases accept a retry key.

### 2026-12-18
- Deactivating a warehouse did not stop new stock from entering it. `wms.inventory.receive` (and ASN line receipts), positive `wms.inventory.adjust` and positive-variance `wms.inventory.cycleCount` now refuse with `422 inactive_warehouse` after the idempotent-replay lookup, and CSV import preview flags such rows. Coverage: `inventory-actions.inactive-location.test.ts`, `inventoryImportService.test.ts`, `TC-WMS-INACTIVE-WH-001`.
- Show active allocated reservations as Allocated and refresh the WMS lists after allocation. Read the derived state through a scoped batch lookup and preserve the existing public filter and sort contracts. The Status column displays the derived label without offering a sort on the stored value.

### 2026-12-16
- The cycle count wizard requires confirmation against the reviewed on-hand. `TC-WMS-INVENTORY-UI-001` covers the stale refusal, ledger and balance checks, explicit re-review, and idempotent retry.
- Product-level inventory profiles require a non-deleted catalog product in the profile's tenant and organization when a reference is first assigned or restored. `TC-WMS-11605` covers creation and update under a selected organization other than the actor's home organization.
- Consolidated WMS location and stock-protection integrity guards (#12703, #12509, #11631, #11624, #11617, #11681, #11811):
  - `wms.locations.create` and `wms.locations.update` return a translated `422 location_parent_warehouse_mismatch` when `parentId` belongs to a different warehouse; `wms.locations.update` refuses self/descendant cycles with `422 location_parent_cycle` and undo re-roots instead of closing a loop.
  - `wms.locations.delete` and `wms.locations.create.undo` refuse archiving stocked locations with `409 location_has_stock`; `wms.locations.update` and its undo refuse moving a location to another warehouse while it holds child locations (`409 location_has_children`) or stock (`409 location_has_stock`).
  - `wms.inventory.receive`, `wms.inventory.move` (target), positive `wms.inventory.adjust`, and positive-variance `wms.inventory.cycleCount` refuse inactive locations with `422 inactive_location` after the idempotent-replay lookup; draining inactive locations remains allowed.
  - Command interceptors on `catalog.variants.delete` and `catalog.products.delete` refuse deleting stocked/reserved variants or products with `409 variant_has_stock` / `409 product_has_stock`.
  - Coverage: `configuration.locationParentWarehouse.test.ts`, `configuration.locationParentCycle.test.ts`, `configuration.locationDeleteStock.test.ts`, `configuration.locationMoveStock.test.ts`, `configuration.warehouseMove.test.ts`, `inventory-actions.inactive-location.test.ts`, `interceptors.catalogDeleteStock.test.ts`, `TC-WMS-LOCATION-PARENT-WAREHOUSE-001`, `TC-WMS-LOCATION-PARENT-001`, `TC-WMS-LOCATION-DELETE-001`, `TC-WMS-LOCATION-MOVE-001`, `TC-WMS-LOCATION-MOVE-002`, `TC-WMS-INACTIVE-LOC-001`, `TC-WMS-CATALOG-DELETE-001`.

### 2026-12-13
- Inventory CSV imports reject repeated row numbers before writing stock and accept semicolon-delimited files with quoted values. Partial retries retain their batch identity across revalidation. Replay compares the submitted row, including its reconcile target, even when a command interceptor rewrites the adjustment. Coverage includes legacy movements, concurrent applies, the English partial-retry flow, and the Polish import dialog.
- The inventory import dialog queues batches of 100 or more rows and displays their durable progress and final per-row results. `POST /api/wms/inventory/import/apply?async=1` returns `202` with `progressJobId` for staff in the selected organization. The synchronous `200` contract stays available and is used by installations without the optional Progress module. `GET /api/wms/inventory/import/apply?progressJobId=...` returns the requesting actor's status and results. Identical active jobs and recent successful jobs can be reused. Per-row movement identities protect stock when the original job falls out of the progress listing or a partial import is retried. An edited payload cannot replace a running job.

### 2026-12-12
- Hardened WMS location integrity across configuration commands, CSV import preview, and inventory dialogs (#11902, #11903, #11985, #11989, #12066, #12067):
  - `wms.locations.create`, `wms.locations.update`, `wms.locations.delete`, and their undos now run inside transactions taking `PESSIMISTIC_WRITE` locks in deterministic warehouse-first (ascending warehouse ID) then location-row (ascending location ID) order, serializing with inventory writes (`requireWarehouse`) and returning `409 location_moved` on concurrent warehouse relocation.
  - `wms.locations.delete` and `wms.locations.create.undo` refuse archiving with `409 location_has_children` while non-deleted child locations reference the location.
  - Inventory CSV import validation flags rows that would add stock (`delta > 0`) to an inactive location with `inactive_location`, rendered with a translated message in `ImportInventoryDialog`; zero-delta and reconcile reductions into inactive locations remain allowed.
  - Incoming destination location pickers (Receive, Move destination, putaway target, staging/dock) filter to active locations (`isActive=true`), while source/bidirectional pickers (Move source, Adjust, Cycle count) continue listing inactive locations marked with `(Inactive)` so stock can still be drained.
  - Coverage: `configuration.locationIntegrity.test.ts`, `inventoryImportService.test.ts`, `ImportInventoryDialog.skipDuplicates.test.tsx`, `inventoryMutationLoaders.test.ts`, `ReceiveInventoryDialog.test.tsx`, `MoveInventoryDialog.test.tsx`, `TC-WMS-LOCATION-INTEGRITY-001`, `TC-WMS-INACTIVE-LOCATION-UI-001`.

### 2026-11-29
- An inventory profile's `catalogVariantId` must be a live variant of its `catalogProductId` in the same tenant and organization. `wms.inventoryProfiles.create` and `.update` now answer `422` with a `catalogVariantId` field error instead of saving a variant of another product. Update only re-checks when the product or variant changes, so existing mismatched profiles stay editable and are not repaired; undo restores the stored pair as before. Coverage: `configuration.inventoryProfileVariantScope.test.ts`, `TC-WMS-PROFILE-SCOPE-001`.

### 2026-11-28
- Archiving a warehouse that still had stock left its balances live, so the stock kept counting as available while the warehouse disappeared from the configuration page and pickers. `wms.warehouses.delete` and the undo of `wms.warehouses.create` now refuse with `409 warehouse_has_stock` while any live balance in the warehouse has non-zero on-hand, reserved or allocated quantity. Warehouses already archived with stock are not repaired. Coverage: `configuration.warehouseDeleteStock.test.ts`, `TC-WMS-WAREHOUSE-DELETE-001`.
- Adjust and cycle count did not apply the variant's `track_lot` / `track_serial`, so a call without a lot or serial created an untracked balance row next to the tracked rows, and a later positive adjustment or upward count could still top up that row. They now return `422 lot_required` / `serial_required` when they would create such a row or increase one that already exists; a corrective decrease or no-op count is still allowed. The CSV import preview reports these rows with the same codes. Coverage: `inventory-actions.trackingEnforcement.test.ts`, `inventoryImportService.test.ts`, `TC-WMS-TRACK-001`.

### 2026-11-27
- Lowering or deleting a line on a confirmed sales order left the reservation made at confirmation in place, so the excess stayed locked until the order was cancelled. WMS now subscribes to `sales.document.totals.calculated` (emitted after committed line, adjustment and totals-changing order writes): for a confirmed order it trims each reservation that holds more than its variant's lines need down to the required quantity, releasing only the excess from the reservation's own bucket(s) in one transaction so the still-needed stock stays reserved in the same warehouse/lot throughout. Variants with an allocated reservation are left as they are. Coverage: `salesOrderInventoryAutomation.test.ts`, `TC-WMS-017`.

### 2026-11-26
- Balance buckets emptied by a move, issue or putaway (on hand, reserved and allocated all 0) stayed in the inventory console balances table and the SKU stock distribution. `GET /api/wms/inventory/balances` now accepts an optional `hideEmpty=true` that drops those buckets; without it the list is unchanged. Both views send it by default and offer a Show empty toggle. Coverage: `balances.route.test.ts`, `TC-WMS-037`.

### 2026-11-22
- A lot update that sent only one or two dates compared them with each other but not with the lot's stored dates, so `PUT /api/wms/lots` with just `expiresAt` could save an expiry earlier than the stored manufactured or best-before date. `wms.lots.update` now checks the stored dates merged with the patched ones before writing and answers with the same 400 validation error as create. Updates that don't touch a date are not re-checked, and existing lots are not repaired. Coverage: `configuration.lotDateOrdering.test.ts`, `TC-WMS-036`.

### 2026-11-21
- `409 release_blocked_by_wave` is only for a reservation that has a non-cancelled pick task. Allocate then release with no pick task still decrements `quantity_allocated` and restores availability. `InventoryReservation.order_cancelled_at` is the phase 3 cancellation stamp. The order-cancel row above matches that rule.

### 2026-11-19
- `POST /api/wms/inventory/release` returns `409 release_blocked_by_wave` when the reservation has a non-cancelled pick task or an allocated bucket. Fully reserved reservations with no pick task still release. Order cancel of in-flight phase 3 work is specified in `2026-04-15-wms-phase-3-picking-packing.md`.

### 2026-11-15
- The CSV inventory import read a `quantity` that isn't a number (for example `1,000` with a comma thousands separator, a decimal comma like `1,5`, or other text) as 0, so the row was skipped in additive mode or set the bucket to 0 in reconcile mode. Validation now rejects it with the existing `quantity_invalid` row error, whose message now asks for a plain number with a dot for decimals. Coverage: `inventoryImportService.test.ts`, `TC-WMS-035`.

### 2026-11-11
- Documented an additive optional `buckets` filter on `POST /api/wms/inventory/allocate`, and reservation metadata `allocationState = partial`. Phase 3 wave release is the caller. Omitting `buckets` preserves full-reservation allocate.

### 2026-10-29
- Warehouse create and update undo no longer fail on `wms_warehouses_org_primary_unique_idx` when another warehouse became primary after the undone command. Update undo restores the warehouse's own `isPrimary` only when the undone update changed it, and then demotes the current primary first, as `execute()` does. Both undos re-promote a demoted sibling only while it is live, active and no other warehouse is primary, run in one `withAtomicFlush({ transaction: true })`, and map a lost race to the existing `409` (`wms.validation.warehouse.primaryConflict`). Delete undo is unchanged. Coverage: `configuration.primaryWarehouse.test.ts`, `TC-WMS-033`.

### 2026-10-09
- Balance buckets without a serial number had no unique index, and `upsertBalanceBucket` read the bucket `FOR UPDATE` (locking nothing when no row exists) before inserting it, so concurrent receipts, adjustments, cycle counts or moves into an empty bucket each inserted their own row. Cycle counts and moves then read one of those rows, and `verify-balances --repair` set every row to the bucket total. Creating a bucket now takes a transaction-scoped advisory lock on the bucket identity (warehouse, location, variant, lot, serial) and re-reads it before inserting; writes to existing buckets are unchanged. `move` no longer creates an empty source bucket before answering `409 insufficient_stock`. Existing duplicate rows are not merged. Coverage: `inventory-actions.balanceBucket.test.ts`, `TC-WMS-030`.

### 2026-09-29
- Cycle count now applies the same non-negative availability bound as `adjust` and `move`: a negative variance that would drop on-hand below the bucket's reserved + allocated quantity is rejected with `409 insufficient_stock` instead of committing and leaving availability negative with the reservation still active. Roadmap invariant 4 defines availability and invariant 7 forbids negative availability until an explicit over-commit policy exists, so the count is rejected rather than silently shorting reservations; operators release the affected reservations, then recount. The cycle-count wizard shows a translated message naming the committed quantity. Coverage: `inventory-actions.cycleCount.test.ts`, `TC-WMS-029`.

### 2026-07-11
- Follow-up to #4105: reintroduced the opening-balance reconciliation import path as an explicit, opt-in mode instead of removing it outright. The import wizard's Step 1 now has a "Reconcile to exact balance" checkbox (default off = additive, matching the #4105 fix); checking it restores the pre-#4105 `delta = quantity - currentOnHand` semantics for that import, including the `overwriting_existing_balance`/`insufficient_available_for_negative_delta` warnings and a dedicated Step 3 banner listing each affected row's current → new quantity before the user commits. `inventoryImportValidateSchema`/`inventoryImportApplySchema` gained a `mode: 'additive' | 'reconcile'` field (default `additive`); the apply endpoint recalculates the reconcile-mode delta against the live balance to guard against staleness.
- Fixed issue #4105: the CSV inventory import computed `delta = quantity - currentOnHand`, so importing a `quantity` smaller than what was already on hand silently reduced stock and posted it as a plain `adjust` (Korekta) movement — indistinguishable from a manual correction, with no warning anywhere in the 3-step wizard. `quantity` is now additive by default (`delta = quantity`, independent of the current balance); the default reason and CSV template/column docs were reworded from "opening balance" to "inventory receipt", and the Step 1 upload screen now states explicitly that quantity adds to existing stock rather than replacing it. (The reconciliation semantics were restored as an opt-in mode in the follow-up above.)
- Fixed issue #4102: `WMS_OPERATOR_FEATURES` in `packages/core/src/modules/wms/lib/roleFeatures.ts` incorrectly included `wms.manage_warehouses`/`wms.manage_locations`, letting the floor-staff `operator` role create/edit warehouses and locations — a supervisor-only privilege per the Default role matrix. Removed both from `operator`'s defaults (still granted to `supervisor` via `WMS_MANAGE_FEATURES`); clarified that `wms.receive_inventory` staying on `operator` is intentional (Phase 2 receiving task) and updated the role matrix table accordingly. Existing tenants whose `operator` role already drifted must have the boxes unchecked manually, since `sync-role-acls` only merges additive grants.
- Fixed issue #4096: `wms.warehouses.create` inserted the new row with `isPrimary=true` before demoting the sibling primary, racing the `wms_warehouses_org_primary_unique_idx` partial unique index and failing with a raw 500 instead of demoting the sibling (WMS-P1-INT-11). Create now inserts as non-primary, demotes siblings, then promotes inside a single `withAtomicFlush({ transaction: true })` sequence; update was hardened the same way as defense against the identity-map query-before-flush footgun. A residual concurrent-race unique-violation is now translated to a `409` (`wms.validation.warehouse.primaryConflict`) instead of a generic 500.

### 2026-06-01
- Added **Expiry watch** section on the operational dashboard: compact expiring-soon and past-due lot lists sourced from `GET /api/wms/dashboard/operational` (`expiryLots` payload field)
- Documented **CSV MVP import** as the Month 1 inventory bootstrap decision (validate → report → apply; active deliverable, not waived)
- Synced Polish i18n for cycle-count scope estimate and dashboard expiry card keys

### 2026-06-01 (earlier)
- Added WMS default roles `operator` and `supervisor` in `setup.ts` with `defaultRoleFeatures` matrix; roles seed idempotently via `seedDefaults`, ACL grants sync via `ensureCustomRoleAcls` / `yarn mercato auth sync-role-acls`
- Documented role vs feature matrix in Story 1; auth i18n labels for `auth.roles.operator` / `auth.roles.supervisor`
- Playwright UI integration tests: `TC-WMS-INVENTORY-UI-001` (`WMS-P1-INT-13` adjust + cycle count), `TC-WMS-DASHBOARD-UI-001` (operational dashboard KPIs/filter), `TC-WMS-IMPORT-UI-001` (import UI smoke)

### 2026-05-27
- Inventory console (`/backend/wms/inventory`): production **Adjust** dialog and 3-step **cycle count** wizard (count → variance → post), ACL-gated via `wms.adjust_inventory` / `wms.cycle_count`; unit helpers in `inventoryMutationUi.ts`
- Added `Warehouse.is_primary` with org-scoped partial unique index, warehouse CRUD/UI support, and primary-first reservation automation for sales order inventory subscribers
- Warehouse create/update undo payloads now capture `demotedPrimariesBefore` so undo restores sibling primary flags after reassignment
- Sales order enricher falls back `_wms.assignedWarehouseId` to the org primary warehouse when no active reservations exist
- Aligned `enforcePrimaryWarehouse` and `resolvePrimaryWarehouseId` with org-scoped primary uniqueness (demotion/resolution no longer tenant-filtered)
- Reject `isPrimary=true` on inactive warehouses; deactivating a primary warehouse auto-clears `isPrimary`

### 2026-04-15 (rev 5)
- Aligned stock-rotation semantics with issue #388: FIFO/LIFO now use `received_at` as the canonical receipt timestamp; `InventoryMovement` documents `received_at` explicitly
- Expanded CRUD API section into explicit `collection` vs `member` routes to remove shorthand ambiguity

### 2026-04-15 (rev 4)
- `GET /api/wms/inventory-movements` → `GET /api/wms/inventory/movements`; `GET /api/wms/inventory-reservations` → `GET /api/wms/inventory/reservations` (nested `inventory/` segments)

### 2026-04-15 (rev 3)
- `GET /api/wms/inventory-balances` → `GET /api/wms/inventory/balances` (nested `inventory/` resource)
- `POST /api/wms/inventory/reconcile` → `POST /api/wms/inventory/cycle-count`; validation: `cycleCountCreateSchema`

### 2026-04-15 (rev 2)
- Added consumed events (subscribers): `sales.order.confirmed`, `sales.order.cancelled`
- Added explicit inventory strategy rules with `performed_at`/`expires_at` sorting keys
- Added named validation schemas with specific rules (lot date ordering, capacity constraints)
- Expanded ACL features to match #388 granularity (8 features)
- Added `POST /api/wms/inventory/move` endpoint
- Added global `metadata (jsonb)` column note to data models

### 2026-04-15
- Initial phase-1 specification for WMS core inventory

### Review — 2026-04-15
- **Reviewer**: Agent
- **Security**: Passed
- **Performance**: Passed
- **Cache**: Passed
- **Commands**: Passed
- **Risks**: Passed
- **Verdict**: Approved
