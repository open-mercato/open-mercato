# Availability Contract

| Field | Value |
|-------|-------|
| **Status** | Specification (Phase 1 + Phase 2 implemented 2026-09-22; Phase 3 — reservations — still pending) |
| **Created** | 2026-08-14 |
| **Suite** | [Ecommerce Suite Roadmap](./2026-08-14-ecommerce-suite-roadmap.md) — spec 2, Phase 0 |
| **Modules** | `availability` (new), `wms` (extended), `catalog` (unchanged) |
| **Related** | [ADR-4](./2026-08-14-ecommerce-suite-roadmap.md#adr-4--availability-is-a-contract-wms-is-one-implementation), [WMS Phase 1 — Core Inventory](./2026-04-15-wms-phase-1-core-inventory.md), [WMS Ledger Integrity](./2026-06-13-wms-ledger-integrity.md) |

---

## Reconciliation note (2026-08-17)

The parallel `open-mercato` upstream repo independently designed the same contract as a Phase 0 addition to its own `.ai/specs/2026-04-15-wms-roadmap.md` (rev 10), approved and reviewed there before this document's design was known to it. A joint `/om-pre-implement-spec` audit on both documents flagged the collision as a Critical backward-compatibility risk (a DI/type contract can only be frozen once — see `BACKWARD_COMPATIBILITY.md` categories 2 and 9). The two designs are reconciled as of rev 10 of that document and this revision of this one. What changed here, relative to the original 2026-08-14 design below:

- The base `AvailabilityQuery` / `AvailabilityResult` / `AvailabilityProvider` types, the provider registry, and the built-in `catalog-only` fallback move to `packages/shared/src/lib/availability/` — they are **not** owned by this `availability` module. This keeps every consumer (`ecommerce`, `cart`, `checkout`, `catalog`) dependency-free the way `packages/shared` already is for every module, instead of requiring a new core module install.
- Provider registration is an explicit `availabilityProviderRegistry.register({ id, getAvailability })` call (mirrors `packages/shared/src/lib/ai/llm-provider-registry.ts`), not "same DI key, registration order is module load order." `wms` registers as provider id `'wms'`.
- Provider **selection** is per-tenant via `ModuleConfigService('availability', 'selectedProvider')` (`auto`/`wms`/`catalog-only`, safe fallback to `catalog-only` if the selected id is not currently registered) — not implicit "whichever registered last wins for the whole process."
- This `availability` module is re-scoped, not removed: it keeps everything that is genuine net-new business capability and has no equivalent in the shared contract — `AvailabilityPolicy`, its resolution chain, the admin CRUD, and the reservation/checkout-hold lifecycle (§4.1, §10). It stops being the module that *defines* the base contract; it becomes one of several things (alongside `wms`) that can be consulted when a provider computes a result.
- `AvailabilityItemRef.productId`/`.variantId` are renamed `catalogProductId`/`catalogVariantId` to match this repo's existing `catalog_product_id`/`catalog_variant_id` convention (used throughout `wms`'s own entities) and the shared contract's field names.
- The fallback's `not_tracked` state and `canFulfil: true` default (§3.2 below) is unchanged and was in fact adopted upstream into `wms-roadmap.md` rev 11 as the more correct choice over an earlier draft that defaulted to `in_stock` — no change needed here.
- `reserve`/`release`/`commit` (§4.1) MUST be implemented as this module's own undoable commands per root `AGENTS.md` — registered with `registerCommand(...)` and an `extractUndoPayload()` that records what each command's undo needs (see below). They **compose** `wms`'s existing `wms.inventory.reserve`/`wms.inventory.release` commands, which are themselves deliberately `isUndoable: false` (`wms/commands/inventory-actions.ts`): `wms` inventory is an append-only ledger whose reversal is an explicit counter-action (`reserve` ↔ `release`), not a generic undo verb. Undo is per command: `availability.reserve` delegates to `wms.inventory.release`; `release` re-reserves via `availability.reserve`, rebuilt from the original reserve input it records in its undo payload (`items`, `sourceId`, `ttlSeconds`, scope), under a fresh idempotency key (the released row is no longer `active`, and `wms`'s idempotent replay matches only active holds), and fails with `shortfall` when the stock is gone by then; `commit` restores the reservation's previous `source_type`, `source_id` and `idempotency_key`, except on the already-confirmed path (§4.4), where it released the remainder of the checkout hold instead, so undo re-reserves that remainder via `availability.reserve` and can fail with `shortfall`. The original draft specified them as plain async interface methods with no stated command binding; this is fixed in §4.1 below.

### Status of the deferral (2026-09-06) — read this before implementing

**The section this note defers to is not present in this repository.** `.ai/specs/2026-04-15-wms-roadmap.md` exists here and contains no "Cross-Module Availability Contract" section; neither "rev 10" nor "rev 11" appears in it. `packages/shared/src/lib/availability/` does not exist either. So as written, the deferral pointed at nothing an implementer could open, and §4.1's `AvailabilityItemQuery` / `AvailabilityItemResult` were named but defined nowhere.

Deferring a contract to an unreachable document is worse than either alternative, because two teams starting Phase 1 and Phase 2 in parallel each re-derive the shape and land two incompatible interfaces — the exact collision this reconciliation exists to prevent, since a DI/type contract can only be frozen once (`BACKWARD_COMPATIBILITY.md` categories 2 and 9).

**Resolution, stated as an assumption rather than a new decision.** §4.1a below now carries the complete base contract, written down from what this document already specifies piecemeal across §3.2 (the state union), §4.1 (the query/result outline), §4.2 (the sellable computation), §6 (`isAuthoritative`) and the roadmap's ADR-4 — plus the four changes this reconciliation already agreed (shared location, explicit registry, per-tenant provider selection, `catalogProductId`/`catalogVariantId` naming). It is a transcription of the agreed design, not a competing one.

**If the upstream `wms-roadmap.md` § "Cross-Module Availability Contract" lands in this repository, it wins** and §4.1a is superseded — that priority is unchanged from the original reconciliation. Until it does, §4.1a is what Phase 1 builds against, so the phase is not blocked on a document that may never arrive. Whoever lands that section MUST diff it against §4.1a and reconcile in one direction explicitly.

---

## TLDR

**Key Points:**
- A thin `availability` module owns `AvailabilityPolicy` — the sell-policy layer (stock-managed, backorder, preorder, thresholds) — and the reservation/checkout-hold lifecycle. The base `AvailabilityQuery`/`AvailabilityResult` contract, provider registry, and catalog-only fallback live in `packages/shared` (see Reconciliation note above); `wms` registers there as the authoritative provider.
- `catalog` has **no stock fields whatsoever** — no `manage_stock`, no `allow_backorder`, no `is_in_stock`. Sell policy therefore has no home today, so this module owns it as `AvailabilityPolicy`, resolved variant → product → store default.
- `InventoryBalance.quantity_available` is a **stored generated column** (`on_hand − reserved − allocated`) that does **not** subtract safety stock. Sellable quantity is a different number from available quantity, and conflating them oversells the safety buffer.
- `InventoryReservation` already carries `expires_at`, `idempotency_key`, `status` and `source_type` — everything a time-boxed checkout hold needs. The only gap is that `InventoryReservationSourceType` is `'order' | 'transfer' | 'manual'`; `'checkout'` is added additively.

**Scope:**
- `resolveAvailability()` read contract (in `packages/shared`) plus the `availability.reserve` / `.release` / `.commit` commands
- `AvailabilityPolicy` entity and its resolution chain
- The `wms`-backed implementation and the catalog-only fallback
- Caching, staleness budget, and an explicitly documented oversell window
- Events and the reservation-expiry job

**Concerns:**
- Browse-time availability is advisory by design; the authoritative check happens at checkout submit. The window between them is a real oversell risk that this spec bounds and documents rather than pretends to eliminate.
- `InventoryBalance` is keyed on `catalog_variant_id` with no product column, so product-level availability is a rollup over variants — expensive on a listing page without careful batching
- Safety stock lives on `ProductInventoryProfile`, one row per product/variant, while balances are per warehouse+location+lot+serial; subtracting safety stock per balance row instead of once per variant would under-report stock by a factor of the location count

---

## 1) Overview

Every payload in the storefront suite carries an availability state, and nothing in the platform produces one. `wms` owns the numbers; `catalog` owns the products; no contract connects them, and neither should be queried directly by a storefront.

This module is the seam. It is intentionally small: one shared read contract (`resolveAvailability()` in `packages/shared`), the `availability.reserve`/`.release`/`.commit` commands, and one policy entity. Its value is that `ecommerce`, `cart` and `checkout` depend on a stable contract rather than on `wms`, which many tenants do not run.

---

## 2) Problem Statement

### 2.1 Availability is asserted, never sourced

SPEC-029 uses `availability: 'in_stock' | 'out_of_stock' | 'backorder'` in three payload types (§8.4 list item, §8.5 variant detail, §9.1 filter) without naming a source. The suite cannot be built on a field nobody computes.

### 2.2 There is no sell policy anywhere

`catalog` entities carry no stock-related field at all. The questions a storefront must answer have no data behind them:

- Is this product stock-managed, or is it a service that is always purchasable?
- May a buyer order beyond available stock (backorder), and with what stated lead time?
- Is this a pre-order with a release date?
- Below what quantity do we show "only 2 left"?
- Do we hide out-of-stock products or show them greyed out?

SPEC-029 puts two of these on the store settings blob (`features.showOutOfStock`, `features.allowBackorder`) as tenant-wide booleans. Real assortments need per-product overrides: a distributor backorders commodity parts but never backorders clearance stock.

### 2.3 Direct `wms` querying would be the wrong fix

A storefront reading `InventoryBalance` directly would create a cross-module ORM dependency (forbidden by root `AGENTS.md`), a hard dependency on an optional module, and a coupling to WMS internals — lots, serials, locations, zones — that commerce has no business knowing.

### 2.4 Available ≠ sellable

`InventoryBalance.quantity_available` is a stored generated column:

```
quantity_available = quantity_on_hand − quantity_reserved − quantity_allocated
```

`ProductInventoryProfile.safety_stock` is a separate buffer the warehouse holds back, and `reorder_point` signals replenishment. Selling down to `quantity_available` sells the safety buffer. Sellable quantity must be defined as a distinct number, computed once per variant after aggregating locations.

---

## 3) Proposed Solution

### 3.1 Module shape

```
packages/core/src/modules/availability/
├── index.ts                    # ejectable: true — this module is optional
├── acl.ts
├── di.ts                       # registers policyResolutionService; does NOT own the base contract
├── events.ts
├── data/
│   ├── entities.ts             # AvailabilityPolicy
│   └── validators.ts
├── lib/
│   ├── policyResolution.ts     # variant → product → store default
│   └── reservationCommands.ts  # reserve/release/commit — wraps wms's InventoryReservation commands
├── api/                        # admin CRUD for policies
├── backend/                    # policy admin UI
└── i18n/
```

The base contract types (`AvailabilityQuery`, `AvailabilityResult`, `AvailabilityProvider`) and the `availabilityProviderRegistry` live in `packages/shared/src/lib/availability/` — this module does not define or own them (see Reconciliation note).

`wms/di.ts` registers its implementation into the shared registry: `availabilityProviderRegistry.register({ id: 'wms', getAvailability })`. Registration is explicit and idempotent (replace-by-id), not order-dependent. Inside its `getAvailability`, the `wms` provider soft-resolves `availability`'s `policyResolutionService` via the local `tryResolve()` pattern (`packages/core/AGENTS.md` § Cross-Module Coupling) to layer sell-policy (backorder, preorder, thresholds, `maxOrderQuantity`) on top of the raw sellable-quantity computation (§4.2); when `availability` is ejected, policy fields default open (`allow_backorder: false`, no thresholds, no caps) exactly as if a store-level default row existed. `wms` never hard-`requires` `availability`.

### 3.2 States

```typescript
type AvailabilityState =
  | 'in_stock'      // sellable ≥ requested quantity
  | 'low_stock'     // sellable ≥ requested, but ≤ lowStockThreshold
  | 'out_of_stock'  // sellable < requested and no backorder/preorder path
  | 'backorder'     // sellable insufficient, but backorder permitted
  | 'preorder'      // not yet released; releaseAt in the future
  | 'not_tracked'   // no stock management for this item — always purchasable
```

`not_tracked` is what the fallback returns, and what a service or digital product returns even with `wms` installed. It is distinct from `in_stock`: the storefront must not render "in stock" for something whose stock nobody counts.

---

## 4) Architecture

### 4.1 Contract

The base query/result shape and the `AvailabilityProvider` interface live in `packages/shared/src/lib/availability/types.ts` per the Reconciliation note — **§4.1a writes them out**, because the document they were deferred to does not exist in this repository (see "Status of the deferral" above). This module's own surface is the **reservation lifecycle**, which the shared contract deliberately excludes (availability there is read-only):

```typescript
// packages/core/src/modules/availability/lib/reservationCommands.ts
export type AvailabilityShortfallLine = {
  catalogProductId: string
  catalogVariantId: string | null
  requested: number
  available: number
}

/**
 * Time-boxed hold. Authoritative and transactional — this is the call that
 * decides whether an order may be placed. MUST NOT be called at browse time;
 * `resolveAvailability()` (packages/shared) is advisory only, this is not.
 *
 * Implemented as an undoable command (`registerCommand('availability.reserve', ...)`,
 * `extractUndoPayload()` recording the reservation ids; undo delegates to
 * `wms.inventory.release`) that wraps `wms`'s existing `wms.inventory.reserve`
 * command per item — this module does not bypass wms's command layer, it composes
 * it. When `wms` is absent, reservation is unavailable and this command returns
 * `reserved: false` for every line with reason `'not_tracked'`.
 *
 * Before it calls `wms` for any line it re-derives that line's sellable quantity
 * from the §4.2 aggregation — safety stock and lot eligibility included — under
 * locks held in the same transaction as the wms reserve calls, and returns
 * `reserved: false` with `shortfall` when `requested > sellable`. For a product
 * with a product-level safety-stock pool it also checks that the sum of this call's
 * requested quantities for the product's variants does not exceed the product-level
 * sellable (the per-variant sellable summed, minus the pool) under the same locks,
 * so the pool is not oversold by variant reservations on the checkout path. Active
 * holds are already inside `quantity_available`, so the gate does not count them
 * again.
 * `wms.inventory.reserve` allocates against raw `on_hand − reserved − allocated`, so
 * this gate, not `wms`, is what keeps the safety buffer from being sold on the checkout path.
 */
export async function reserveAvailability(input: {
  items: Array<{ catalogProductId: string; catalogVariantId?: string | null; quantity: number }>
  tenantId: string
  organizationId: string
  sourceType: 'checkout'
  sourceId: string
  idempotencyKey: string
  ttlSeconds: number
}): Promise<{
  reserved: boolean
  reservationIds: string[]
  expiresAt: string | null
  shortfall: AvailabilityShortfallLine[]
}>

/**
 * Undoable command wrapping wms's `wms.inventory.release`. Its undo payload records
 * the original reserve input (`items`, `sourceId`, `ttlSeconds`, scope), so undo
 * re-reserves the released quantity through `availability.reserve` under a fresh
 * idempotency key — `wms`'s idempotent replay matches only active holds, so the
 * released row is never matched; when the stock is gone by then the undo fails with
 * `shortfall`.
 */
export async function releaseAvailability(input: { idempotencyKey: string; reason: string }): Promise<void>

/**
 * Converts a checkout hold into an order reservation. Idempotent. Implemented as
 * an undoable command that mutates the existing wms InventoryReservation's
 * source_type/source_id in place inside one transaction — never release-then-reserve —
 * and rebuilds that reservation's wms idempotency key for the new source (§4.4).
 * Undo restores the previous `source_type`, `source_id` and `idempotency_key`; when
 * commit took the already-confirmed path (§4.4) it released the remainder of the
 * checkout hold instead, so undo re-reserves that remainder through
 * `availability.reserve` and fails with `shortfall` if the stock is gone by then.
 */
export async function commitAvailability(input: { idempotencyKey: string; orderId: string }): Promise<void>
```

**`resolveAvailability()` (shared) is advisory. `reserveAvailability()` (this module) is authoritative.** No caller may treat a `resolveAvailability()` result as a guarantee. This is stated here because it is the single most likely misuse.

### 4.1a The base contract (`packages/shared/src/lib/availability/`)

Zero module dependencies, so `ecommerce`, `cart`, `checkout` and `catalog` consume it without a `requires` edge on either `availability` or `wms`.

```typescript
// packages/shared/src/lib/availability/types.ts

export type AvailabilityState =
  | 'in_stock' | 'low_stock' | 'out_of_stock' | 'backorder' | 'preorder' | 'not_tracked'

export type AvailabilityItemQuery = {
  catalogProductId: string
  catalogVariantId?: string | null   // null → product-level rollup over active variants (§4.2)
  quantity: number                   // the quantity being asked about; state is relative to it
}

export type AvailabilityQuery = {
  tenantId: string
  organizationId: string
  items: AvailabilityItemQuery[]
  storeId?: string | null            // selects the policy chain (§5.2)
  channelId?: string | null
  locationIds?: string[] | null      // null → every in-scope location (Open Question 2)
}

export type AvailabilityItemResult = {
  state: AvailabilityState
  availableQuantity: number | null   // sellable, per §4.2; null = not tracked
  canFulfil: boolean                 // the requested quantity can be met, incl. a backorder/preorder path
  leadTimeDays: number | null        // set for 'backorder'
  releaseAt: string | null           // ISO-8601; set for 'preorder'
  isAuthoritative: boolean           // false for a cached browse-time read (§6) — never a guarantee
  policySourceId: string | null      // the AvailabilityPolicy row that decided, or null for a module default
}

export type AvailabilityResult = {
  byItem: Record<string, AvailabilityItemResult>   // key: `${catalogProductId}:${catalogVariantId ?? ''}`
}

export interface AvailabilityProvider {
  id: string
  getAvailability(query: AvailabilityQuery): Promise<AvailabilityResult>
}
```

```typescript
// packages/shared/src/lib/availability/registry.ts
// Mirrors packages/shared/src/lib/ai/llm-provider-registry.ts.

export const availabilityProviderRegistry: {
  register(provider: AvailabilityProvider): void   // idempotent, replace-by-id — never order-dependent
  get(id: string): AvailabilityProvider | null
  list(): AvailabilityProvider[]
}

/** The entry point every read-side consumer calls. Advisory — see §4.1. */
export function resolveAvailability(query: AvailabilityQuery): Promise<AvailabilityResult>
```

`resolveAvailability()` picks the provider from `ModuleConfigService('availability', 'selectedProvider')` — `auto` | `wms` | `catalog-only`, per tenant, falling back safely to `catalog-only` when the selected id is not currently registered. `auto` means "the highest-precedence registered provider", which is `wms` when installed. The built-in `catalog-only` provider is always registered and returns `not_tracked` with `canFulfil: true` and `isAuthoritative: true` (nothing to be stale about) for every item, unless `availability` is installed and a policy says otherwise (§4.3).

The result key is stable and derivable by the caller, so a batched response maps back onto the request without positional matching.

**Not in the shared contract, deliberately:** reservations. `reserve`/`release`/`commit` are transactional writes owned by this module (§4.1), not read-side helpers, and putting them in `packages/shared` would give a dependency-free package a transaction boundary.

### 4.2 The `wms` implementation

Sellable quantity, per variant, in one aggregation:

```sql
-- Aggregate across every in-scope location, THEN subtract the per-variant buffer.
-- Ineligible lots (quarantined or expired) are excluded, matching wms.inventory.reserve.
SELECT b.catalog_variant_id,
       SUM(b.quantity_available) AS aggregate_available
FROM   wms_inventory_balances b
LEFT JOIN wms_inventory_lots l ON l.id = b.lot_id AND l.deleted_at IS NULL
WHERE  b.tenant_id = $1 AND b.organization_id = $2
  AND  b.catalog_variant_id = ANY($3)
  AND  (b.warehouse_id = ANY($4) OR $4 IS NULL)
  AND  b.deleted_at IS NULL
  AND  (b.lot_id IS NULL OR (l.status = 'available' AND (l.expires_at IS NULL OR l.expires_at > now())))
GROUP BY b.catalog_variant_id
```

```
sellable(variant) = max(0, aggregate_available(variant) − safety_stock(variant))
```

`safety_stock` comes from `ProductInventoryProfile`, matched on `catalog_variant_id`. A variant-level row is subtracted **once per variant, after aggregation** — subtracting per balance row would multiply the buffer by the number of locations holding the item. A row with `catalog_variant_id IS NULL` is a **product-level pool**: it is subtracted once, from the product rollup total, not once per variant, and a variant query MUST NOT fall back to it (falling back multiplies the buffer by the variant count — four variants with `safety_stock = 5` and 3 units each would report nothing sellable with 12 units on hand). The §4.1 reserve gate applies the same pool on the checkout path: it checks the sum of the call's requested quantities for the product's variants against the product-level sellable (the per-variant sellable summed, minus the pool), not only the line's own variant sellable; active holds are already inside `quantity_available` and are not counted again.

Only eligible lots count toward sellable: a balance whose lot status is not `available`, or whose `expires_at` has passed, is excluded, matching the eligibility `wms.inventory.reserve` applies. Without this, a quarantined or expired lot reads as permanently in stock while every `reserve` against it returns `shortfall`.

`low_stock` triggers when `sellable ≤ lowStockThreshold`, where the threshold is the policy override if set, otherwise `ProductInventoryProfile.reorder_point`, otherwise no low-stock state.

Product-level rollup (`variantId: null`) is `max(0, SUM of per-variant sellable across the product's active variants − the product-level safety-stock pool once)`, with state derived from the total.

**Batching.** A 24-item listing page with configurable products can span several hundred variants. `check` MUST issue exactly one balance aggregation, one profile lookup and one policy lookup per call regardless of item count. Per-item queries are a defect, not a performance nuance.

### 4.3 The fallback implementation

Ships as the built-in `catalog-only` provider in `packages/shared` (Reconciliation note) — not in this module, so it works even when `availability` itself is ejected. Returns `not_tracked` with `canFulfil: true` for every item, unless `availability` is installed and an `AvailabilityPolicy` explicitly marks the item unavailable or sets a preorder release date (soft-resolved via `tryResolve`, same as the `wms` provider does — §3.1). This keeps a `wms`-less *and* `availability`-less storefront fully functional, and makes the policy entity useful on its own once installed.

### 4.4 Reservation source type

`InventoryReservationSourceType` becomes `'order' | 'transfer' | 'manual' | 'checkout'`. Additive union extension — per `BACKWARD_COMPATIBILITY.md` this is permitted on an ADDITIVE-ONLY surface. Existing consumers narrowing on the three current values are unaffected; any exhaustive `switch` in `wms` gains a branch.

`commit` transitions the reservation's `source_type` from `'checkout'` to `'order'` and rewrites `source_id` to the order id, rather than releasing and re-reserving — releasing first opens a window in which another buyer takes the stock out from under a paid order.

It MUST also rebuild the reservation's wms `idempotency_key`, because `wms` derives that key from `source_type` and `source_id` alongside the variant, warehouse and quantity (`wms/lib/inventoryIdempotency.ts`); rewriting the first two while leaving the key stale produces a row that `wms`'s own idempotent replay can never match again, so a later `reserve` for the same order and bucket would take the quantity a second time.

The same ordering decides the interaction with `wms`'s existing `sales.order.confirmed` auto-reservation: that subscriber tops up only reservations whose `source_type` is `order` and `source_id` is the order id, subtracting the quantity they already hold (`wms/lib/salesOrderInventoryAutomation.ts`), so a hold still on `'checkout'` is invisible to it. `commit` MUST therefore run before the order reaches a status that emits `sales.order.confirmed`. If the order is confirmed first, `commit` reads the order's per-variant quantities from the sales order lines through the query engine (`E.sales.sales_order_line`, exactly as that subscriber loads them — never a `sales` ORM import), looks up the order's active reservations for the variant (`source_type = 'order'`, `source_id` = the order id, summed across warehouses — not by idempotency key, because the subscriber splits a variant's order across warehouse buckets, `wms/lib/salesOrderInventoryAutomation.ts`), keeps exactly the ordered quantity held by converting only the shortfall between the order's quantity and the quantity the order already holds, and releases the part of the checkout hold the order already covers. A partly-covered checkout hold cannot be released wholesale, so `wms.inventory.release` gains an optional additive `quantity` input (today it takes only `reservationId` and `reason`, `wms/data/validators.ts`) that reduces the reservation row and the balance's reserved quantity under the same locks; `commit` passes it that covered part and everything happens in the same transaction, so the order is never reserved twice.

---

## 5) Data Models

### 5.1 `AvailabilityPolicy` (`availability_policies`)

Standard scoped columns. Exactly one of `variant_id` / `product_id` / neither (store-level default) is set.

| Column | Type | Notes |
|---|---|---|
| `store_id` | uuid, nullable | null = applies to all stores in the organization |
| `product_id` | uuid, nullable | `catalog.CatalogProduct.id` |
| `variant_id` | uuid, nullable | `catalog.CatalogProductVariant.id` |
| `is_stock_managed` | boolean, nullable | `false` → always `not_tracked`; `null` = inherit from the next row in §5.2 |
| `allow_backorder` | boolean | Default `false` |
| `backorder_lead_time_days` | integer, nullable | Displayed to the buyer; required when `allow_backorder` |
| `preorder_release_at` | timestamptz, nullable | Before this instant the state is `preorder` |
| `low_stock_threshold` | integer, nullable | Overrides `ProductInventoryProfile.reorder_point` |
| `min_order_quantity` | integer, nullable | |
| `max_order_quantity` | integer, nullable | Cap independent of stock — B2B allocation of scarce goods |
| `quantity_increment` | integer, nullable | Pack size; quantities must be a multiple |
| `hide_when_out_of_stock` | boolean | Overrides the store's `showOutOfStock` for this item |
| `is_active` | boolean | |

Constraints: unique `(tenant_id, organization_id, store_id, product_id, variant_id)` among non-deleted rows; `variant_id` non-null requires `product_id` non-null.

### 5.2 Resolution chain

Per field, most specific wins:

```
variant + store  →  variant (all stores)  →  product + store  →  product (all stores)
                 →  store default row     →  module default
```

Module defaults: `is_stock_managed: true` when `wms` is enabled and a `ProductInventoryProfile` exists for the item, otherwise `false`; `allow_backorder: false`; no thresholds or caps.

`policySourceId` in the result names the row that decided, so the admin can explain an unexpected state — the same explainability principle as `ResolvedTerms.sourceGroupId` in spec 1.

**Note on SPEC-029 store settings.** `EcommerceStoreSettings.features.showOutOfStock` and `.allowBackorder` become the store-level defaults in this chain rather than independent switches. The rewritten SPEC-029 states this.

---

## 6) Caching & Staleness

| Call | Cached | TTL | Invalidation |
|---|---|---|---|
| `check` (browse) | Yes | 60s | Tag `availability:{tenantId}:{variantId}` on any `wms` movement, reservation or balance change |
| `check` (cart re-validation) | No | — | Always live |
| `reserve` / `release` / `commit` | Never | — | Transactional |
| Policy resolution | Yes | 300s | Tag `availability-policy:{tenantId}` on policy write |

Cached results set `isAuthoritative: false`. A caller that needs certainty calls `reserve`.

**Staleness budget: 60 seconds.** A storefront may display availability up to 60s stale. This is a deliberate trade against issuing a live aggregation per listing render. Cart re-validation and checkout bypass the cache.

<<<<<<< HEAD
`wms` emits balance-change events already; this module subscribes and invalidates by tag. If `wms` is absent, nothing changes and nothing needs invalidating.
=======
WMS only includes balances whose warehouse is live and belongs to the balance's tenant and organization. This also excludes balances left by warehouses archived before stocked-warehouse deletion was guarded (#11336).

`wms` emits balance-change events already; this module subscribes and invalidates by tag. If `wms` is absent, nothing changes and nothing needs invalidating. The invalidation rides on the balance CRUD side effect: every balance row a reservation write touches goes through `emitCrudSideEffects` with `inventoryBalanceCrudEvents`, which emits `wms.inventory_balance.updated`, and the `wms:invalidate-availability-cache` subscriber listens to `wms.inventory_balance.*`. Reservation writes made through `wmsReservationService` return their touched balances in `sideEffects`, and `emitSideEffects` runs them after the owning transaction commits (§4.1b, A19), so a hold, release, commit, recovery or expiry invalidates browse reads like any other `wms` movement. The `wms.inventory.reserved` / `.released` domain events (D-R5-AV8) are emitted by the same call for their own consumers; the cache does not depend on them.
>>>>>>> 40ea67d936 (fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes (#12772))

---

## 7) The Oversell Window

This is stated plainly because hiding it is how oversell bugs get shipped.

```
t0  buyer loads PDP            resolveAvailability() → in_stock, possibly up to 60s stale
t1  buyer adds to cart         resolveAvailability() → live, still advisory, no hold taken
t2  buyer fills checkout       (minutes; no hold)
t3  buyer submits              reserveAvailability() → authoritative, transactional, may fail
t4  payment confirmed          commitAvailability() → reservation becomes an order reservation
```

Stock is held only from **t3**. Between t0 and t3 another buyer may take it. At t3 the reservation either succeeds or returns `shortfall`, and checkout surfaces a line-level "no longer available" error rather than creating an unfulfillable order.

**Rejected alternative: reserve at add-to-cart.** It converts every abandoned cart into held stock, and with a typical abandonment rate it makes a popular item permanently unavailable. Every major platform (Shopify, Commercetools, Medusa) reserves at checkout, not at cart. Some retailers hold at cart for scarce goods; a per-policy `reserve_at_cart` flag is noted in Open Questions rather than built speculatively.

**Between t3 and t4** the reservation is held for `ttlSeconds` (default 900). If payment does not confirm, expiry releases it.

---

## 8) API Contracts

This module exposes **no public storefront endpoints**. Availability reaches the storefront embedded in `ecommerce` product payloads (spec 4). Admin routes only:

| Method | Path | Feature |
|---|---|---|
| GET/POST | `/api/availability/policies` | `availability.policies.view` / `.manage` |
| GET/PUT/DELETE | `/api/availability/policies/:id` | idem |
| POST | `/api/availability/check` | `availability.check` — admin/debug, mirrors the service |

`/api/availability/check` exists so support can reproduce what a buyer saw, including `policySourceId`.

### 8.1 ACL features

```typescript
export const features = [
  { id: 'availability.policies.view',   title: 'View availability policies' },
  { id: 'availability.policies.manage', title: 'Manage availability policies' },
  { id: 'availability.check',           title: 'Run availability checks' },
]
```

---

## 9) Events

```typescript
'availability.policy.created' | '.updated' | '.deleted'
'availability.reservation.created' | '.released' | '.committed' | '.expired'
'availability.state.changed'      // variant crossed a state boundary — drives back-in-stock notifications
'availability.shortfall.detected' // reserve() failed at submit; feeds an ops alert
```

`availability.state.changed` is emitted by the invalidation subscriber when a recomputed state differs from the cached one. It is the hook for back-in-stock subscriptions (spec 9) and MUST NOT be emitted per balance row — it is per variant, debounced to at most one event per variant per minute.

`availability.shortfall.detected` matters operationally: a rising rate means the staleness budget or the reservation model needs revisiting, and without the event nobody would know.

---

## 10) Background Jobs

| Job | Cadence | Purpose |
|---|---|---|
| `expire-checkout-reservations` | every minute | Release `source_type = 'checkout'` reservations past `expires_at`; emit `.expired` |
| `reconcile-orphan-reservations` | hourly | Find `active` checkout reservations whose checkout session no longer exists; release and report |

The one-minute cadence on expiry is deliberate: held stock that nobody is buying is lost revenue, and a 15-minute TTL plus a sweep of at most one minute means a worst case of about 16 minutes.

---

## 11) Risks & Impact Review

| # | Risk | Severity | Area | Failure scenario | Mitigation | Residual |
|---|---|---|---|---|---|---|
| R1 | Safety stock subtracted per location | **High** | `availability`, `wms` | An item stocked in 4 locations with `safety_stock = 5` reports 20 units held back instead of 5, so 15 sellable units are invisible. Silent revenue loss — nothing errors. | Subtract once per variant after aggregation (§4.2); explicit multi-location test with asymmetric balances | Low |
| R2 | Oversell between browse and submit | Medium | `availability`, `cart` | Two buyers see the last unit; both check out; one `reserve()` fails at submit. | Bounded and documented (§7); submit surfaces a line-level shortfall rather than creating an unfulfillable order; `shortfall.detected` monitors the rate | Medium — inherent to reserve-at-checkout; accepted deliberately, not by omission |
| R3 | Stale cache after a stock movement | Medium | `availability` | A large goods-receipt lands; the storefront shows out-of-stock for up to 60s. | Tag invalidation on `wms` movement events makes this near-instant in practice; the 60s TTL is the ceiling only when events are lost | Low |
| R4 | N+1 on listing pages | **High** | `availability` | 24 configurable products × 8 variants issues 192 balance queries per render; the listing page becomes the slowest route in the app. | Contract mandates one aggregation per `check` call regardless of item count; a test asserts the query count for a 200-variant batch | Low |
| R5 | `wms` absent, storefront claims stock | Medium | `availability` | The fallback returns `not_tracked` and a naive storefront renders "In stock" for an item nobody counts. | `not_tracked` is a distinct state and the spec forbids rendering it as in-stock; spec 10 defines its presentation (no badge at all) | Low |
| R6 | Reservation leak on checkout abandonment | Medium | `availability` | Sessions abandoned after `reserve()` hold stock until TTL; at scale a meaningful slice of inventory is invisible. | One-minute expiry sweep; hourly orphan reconciliation; TTL default 900s | Low |
| R7 | Release-then-reserve race at commit | **High** | `availability`, `checkout` | A naive `commit` releasing the checkout hold before creating the order reservation lets a concurrent buyer take stock from a paid order. | `commit` mutates the existing reservation in place (`source_type`, `source_id`) inside one transaction; never release-then-reserve | Low |
| R8 | Union extension breaks exhaustive switches | Low | `wms` | Adding `'checkout'` to `InventoryReservationSourceType` makes any exhaustive `switch` non-exhaustive at compile time. | Compile-time failure, not runtime — surfaced by `yarn typecheck` and fixed in the same change; documented in `UPGRADE_NOTES.md` for third-party modules | Low |
| R9 | Safety stock or lot eligibility bypassed at reserve time | **High** | `availability`, `wms` | `wms.inventory.reserve` allocates against raw `on_hand − reserved − allocated`; a gate that skips the §4.2 sellable re-derivation lets a checkout hold sell the safety buffer or a quarantined/expired lot, with no error. | §4.1's reserve gate re-derives sellable (safety stock and lot eligibility included) under locks held in the same transaction as the wms reserve calls before calling `wms`; §12 asserts both the buffer case and the ineligible-lot case | Low |

---

## 12) Integration Coverage

**Service behaviour:**
- Sellable = aggregate available − safety stock, with the item stocked in 4 locations and asymmetric balances (R1)
- `not_tracked` from the fallback with `wms` disabled; authoritative state with it enabled
- State boundaries: exact-quantity request is `in_stock`; one over is `out_of_stock` or `backorder` per policy
- `low_stock` from the policy override, and from `reorder_point` when there is no override
- `preorder` before `preorder_release_at`, `in_stock` after
- Product-level rollup equals the sum over active variants minus the product-level safety-stock pool, subtracted once; inactive variants excluded; 4 variants with 3 units each and a pool of 5 report 7 sellable
- A quarantined or expired lot is excluded from sellable, not counted as `in_stock`
- Policy resolution across all six chain levels with `policySourceId` correct at each
- Query count for a 200-variant `check` is constant (R4)

**Reservation behaviour:**
- `reserve` succeeds, holds stock, and a subsequent `check` reflects the hold
- `reserve` with insufficient stock returns `shortfall` and holds nothing (all-or-nothing per call)
- `reserve` refuses a quantity that fits raw available but exceeds sellable — 10 on hand with a buffer of 8 gives sellable 2, so a reserve of 5 is refused and no pair of 5s can both succeed
- `reserve` refuses a quantity held only in a quarantined or expired lot
- Repeated `idempotencyKey` returns the original reservation without double-holding
- N parallel `reserve` calls for the last unit succeed exactly once
- `commit` mutates in place; no window in which the stock is unheld (R7)
- `commit` followed by `sales.order.confirmed` for the same order holds exactly the ordered quantity, with no second reservation (R7, §4.4)
- `sales.order.confirmed` before `commit`: exactly the ordered quantity stays held — `commit` matches the order's active reservations for the variant summed across warehouses, converts only the shortfall the order does not already hold and releases the rest of the checkout hold (R7, §4.4)
- Expiry releases and emits `.expired`; orphan reconciliation catches sessionless holds

**API paths:** every route in §8, with tenant isolation asserted against a second-tenant fixture.

**UI paths:** policy list, policy edit with the resolution-chain preview, admin check tool showing `policySourceId`.

---

## 13) Implementation Phases

### Phase 1 — Base contract, fallback and policy

Two deliverables with different homes, per the Reconciliation note — an earlier revision of this list still named a `contract.ts` inside this module and a fallback owned by it, both of which that note had already relocated:

- **`packages/shared/src/lib/availability/`** — `AvailabilityQuery` / `AvailabilityResult` / `AvailabilityProvider` types, the `availabilityProviderRegistry`, and the built-in `catalog-only` fallback provider. Dependency-free, so it works even when this module is ejected.
- **`packages/core/src/modules/availability/`** — `AvailabilityPolicy`, `lib/policyResolution.ts`, admin CRUD, `acl.ts`, `events.ts`. No `contract.ts`; this module consumes the shared types rather than defining them (§3.1).

**Gate:** a storefront-shaped consumer gets coherent states with `wms` disabled; policy resolution correct at all six levels.

### Phase 2 — `wms` implementation
Batched aggregation, safety-stock handling, low-stock thresholds, product rollup, cache and event-driven invalidation.

The provider shipped for Phase 2 (`wms/lib/availabilityCalculation.ts`) predates this amendment and must be brought in line with §4.2: `findProfile` falls back to the product-level row on a variant lookup, `sellableFor` subtracts safety stock per variant, the product rollup simply sums the per-variant sellable with no product-pool subtraction, and no lot-eligibility filter is applied. The R1 multi-location test, the product-level-pool rollup test and the ineligible-lot test in §12 cover the alignment.

**Gate:** R1 and R4 tests pass, plus the product-level-pool rollup and ineligible-lot tests (§12); states match hand-computed expectations on a seeded multi-location warehouse.

### Phase 3 — Reservations
`'checkout'` source type, `reserve` / `release` / `commit`, expiry and reconciliation jobs, shortfall events.

**Gate:** the parallel last-unit test admits exactly one; `commit` has no unheld window; expiry sweep verified.

Phases 1 and 2 unblock spec 4 (public API). Phase 3 is required only by spec 7 (checkout) and may run in parallel with specs 3–5.

---

## 14) Open Questions

1. **Reserve at cart for scarce goods** — a per-policy `reserve_at_cart` flag with a short TTL would serve ticketing and limited drops. *Deferred; §7 records why it is not the default.*
2. **Location selection for multi-warehouse stores** — `scope.locationIds` is in the contract but nothing populates it. Which warehouses serve which store is a fulfilment-rules question that belongs with shipping. *Assumed all in-scope locations for v1.*
3. **Backorder capacity** — `allow_backorder` is unbounded; a tenant may want "backorder up to 100 units". *Deferred; `max_order_quantity` gives a blunt cap in the meantime.*
4. **Channel-specific stock allocation** — reserving a slice of inventory for a channel (marketplace vs. own store) is a real B2B requirement with no model here. *Out of scope; would extend `AvailabilityPolicy` with channel allocations.*

---

## 15) Migration & Backward Compatibility

- This spec introduces a brand-new DI/type contract, written out in §4.1a. The Reconciliation note originally deferred its canonical shape to `wms-roadmap.md` rev 11; that section is not present in this repository (see "Status of the deferral"), so §4.1a stands as the shape Phase 1 builds against. If that upstream section lands here it supersedes §4.1a, and whoever lands it MUST diff the two and reconcile explicitly in one direction — a DI/type contract can only be frozen once (`BACKWARD_COMPATIBILITY.md` categories 2 and 9). Implementers MUST NOT re-derive the shape from this file's original 2026-08-14 draft either way.
- `InventoryReservationSourceType` gains `'checkout'` — additive per `BACKWARD_COMPATIBILITY.md` category 8 (Database Schema, additive-only); any exhaustive `switch` over the union needs a new branch, a compile-time failure caught by `yarn typecheck`, documented in `UPGRADE_NOTES.md`.
- New ACL features (`availability.policies.view/.manage`, `availability.check`) are additive; `setup.ts` MUST declare `defaultRoleFeatures` for `admin`/`employee` so existing tenants receive them via `yarn mercato auth sync-role-acls`, not only new tenants via `onTenantCreated`.
- No consumer (`catalog`, `sales`, `wms`) gets a hard `requires: ['availability']` — `availability` remains fully ejectable, matching `wms`'s own `ejectable: true` precedent. `wms`'s optional dependency on `availability`'s policy resolution is soft (`tryResolve`), never a hard `requires`.
- `reserve`/`release`/`commit` ship as new commands (`availability.reserve`/`.release`/`.commit`); no existing command is renamed or removed.
- `wms.inventory.release` gains an optional additive `quantity` input — today it takes only `reservationId` and `reason` (`wms/data/validators.ts`) — that reduces the reservation row and the balance's reserved quantity under the same locks. `commit` needs it to release part of a checkout hold when the order is confirmed first (§4.4), so it is a `wms` prerequisite of phase 3; making `quantity` optional leaves every existing caller unchanged.

---

## 16) Final Compliance Report

| Requirement | Status |
|---|---|
| No cross-module ORM relations | `wms`'s provider reads its own entities; `availability`'s policy resolution is soft-resolved by `wms` via `tryResolve`, never an ORM relation; `catalog_product_id` / `catalog_variant_id` are FK ids throughout |
| Tenant/organization scoping | Every query and every policy row scoped; asserted per test |
| No direct `wms` dependency from commerce | `ecommerce`, `cart` and `checkout` depend only on `packages/shared`'s `resolveAvailability()` (no module `requires` edge at all) for reads, and on `availability`'s `reserveAvailability()`/`releaseAvailability()`/`commitAvailability()` commands for holds |
| Optional-module tolerance | Base contract + `catalog-only` fallback ship in `packages/shared` (zero footprint); `availability` module itself is `ejectable: true`; no consumer requires either `wms` or `availability` to boot |
| Backward compatibility | `InventoryReservationSourceType` extended additively; no field removed or retyped; noted in `UPGRADE_NOTES.md` — see §15 |
| Zod validation | Policy routes; command inputs validated at the boundary |
| No `any` | Contract fully typed |
| Optimistic locking | `AvailabilityPolicy` exposes `updatedAt` for `CrudForm` |
| Command pattern | `reserve`/`release`/`commit` are this module's own undoable commands, with undo per command: `reserve` → `wms.inventory.release`; `release` → re-reserve via `availability.reserve` from the original reserve input in its undo payload (`items`, `sourceId`, `ttlSeconds`, scope), failing with `shortfall` when the stock is gone by then; `commit` → restore `source_type`/`source_id`/`idempotency_key`, or, on the already-confirmed path, re-reserve the released remainder via `availability.reserve` (failing with `shortfall` if the stock is gone). They compose `wms`'s existing `wms.inventory.reserve`/`wms.inventory.release`, which are `isUndoable: false` counter-action commands — the command layer is composed, not bypassed (Reconciliation note, §4.1) |
| Cache safety | Tag-based invalidation via the `cache` module; no raw Redis |
| i18n | State labels and lead-time strings in `en.json` / `pl.json`; nothing hard-coded |
| Integration coverage | §12, shipping in the same change |

---

## 17) User Story Map (Prototype Input)

*Added 2026-08-31 to support the `om-mockup-prototype` backend click-through. Derived from §5, §8, §9, §12's data/API/event contracts; no new scope. Epics A–B are backoffice UI journeys; Epics C–D are internal service-contract journeys (storefront/checkout developers and ops/support) with no dedicated end-user screen — a prototype built from them should treat their screens as illustrative debug/ops tooling, not the contract itself.*

### Epic A — Sell Policy Configuration
Merchandiser authors per-variant/product/store sell policy.

- **US-A1** — As a merchandiser, I want to set sell-policy fields (stock-managed toggle, backorder + lead time, preorder release date, low-stock threshold, min/max/increment quantity, hide-when-out-of-stock) on a policy row scoped to a variant, product, or store default, so that buyers see accurate purchasability without engineering involvement.
  - AC: a variant/product with no policy row yet shows "No policy set — inheriting from parent/tenant defaults" (§5.2's module default), never a form pre-filled with blanks that look like explicit zeros.
  - AC: policy list/edit requires `availability.policies.view`/`.manage`; a view-only role sees read-only fields and no Save action, not a 403 after submit.
  - AC: enabling `allow_backorder` makes `backorder_lead_time_days` required inline, validated before submit.
  - AC: `min_order_quantity`/`max_order_quantity`/`quantity_increment`/`low_stock_threshold` reject negative input and `max < min` inline.
  - AC: saving over a stale version shows the platform conflict bar (`surfaceRecordConflict`) naming the concurrent editor's change, per root `AGENTS.md` optimistic locking.
  - AC: Cmd/Ctrl+Enter submits the policy form, Escape cancels.
  - AC: `is_stock_managed` defaults per §5.2's module default (checked when `wms` is enabled and a `ProductInventoryProfile` exists, else unchecked) — shown as a real toggle state, not blank.

- **US-A2** — As a merchandiser, I want to see which level of the resolution chain (variant+store → variant → product+store → product → store default → module default) currently decides each field before I save an override, so that I don't create a redundant or conflicting one.
  - AC: a brand-new product with no policy rows anywhere shows every field resolving to "module default", clearly labeled.
  - AC: the resolution preview updates live as the admin edits the form, before save.

### Epic B — Diagnosing Availability States
Support explains why a buyer saw a given state.

- **US-B1** — As a support agent, I want an admin check tool that reproduces exactly what a buyer saw (state, sellable quantity, `policySourceId`) for a given item/tenant/store, so that I can answer "why is this out of stock" without re-deriving the resolution chain by hand.
  - AC: gated by `availability.check`; a user without it gets an explicit no-access state, not a silent empty result.
  - AC: querying an item with no balance data and no policy (fallback path) returns `not_tracked` with a plain explanation, not an error.
  - AC: an unknown item id shows an inline "no such product/variant" error, never a stack trace or blank panel.
  - AC: quantity defaults to 1, store defaults to the tenant's default store.
  - AC: Cmd/Ctrl+Enter runs the check.

- **US-B2** — As a support agent, I want the check result to name the exact `policySourceId` (or "module default") for every resolved field, so that I can explain an unexpected state without guessing across store/product/variant overrides.
  - AC: each resolved field shows its source as a visible child(variant) → parent(product) → store → module-default trace, not a tooltip that must be discovered (mirrors the customer-groups Epic C "explain terms" pattern).
  - AC: `not_tracked` is visually and textually distinct from `in_stock` in the tool's own output — it must never render as "in stock" (R5, §3.2).

### Epic C — Advisory vs. Authoritative Availability (internal consumer contract)
Storefront/checkout developers rely on the read/hold distinction from §7.

- **US-C1** — As a storefront developer building a listing or PDP, I want `resolveAvailability()`'s result to unambiguously mark itself advisory (`isAuthoritative: false`, up to 60s stale), so that I never treat a browse-time state as a stock guarantee.
  - AC: the response shape makes advisory-vs-live unambiguous for every call site (browse-cached vs. cart-live, §6) — acceptance here is contract clarity, not a UI state.
  - AC: `not_tracked` cannot be collapsed into `in_stock` by a naive consumer reading the response (R5).

- **US-C2** — As a checkout developer, I want `reserveAvailability()` to be the single authoritative gate before an order is placed, returning a per-line shortfall instead of an opaque failure, so that checkout shows one "no longer available" error per line rather than failing the whole cart blindly.
  - AC: a shortfall response names each affected `catalogProductId`/`catalogVariantId` with requested vs. available quantity (§4.1's `AvailabilityShortfallLine`).
  - AC: a failed/partial reserve holds nothing — all-or-nothing per call (§12); there is no partial state to roll back.
  - AC: N parallel reserve calls for the last unit succeed exactly once; the loser gets a shortfall response, never a silent double-sell (§12).

### Epic D — Shortfall & Reservation Lifecycle (Ops/Support)
Ops/support keep abandoned holds from locking up stock.

- **US-D1** — As an ops/support user, I want to be alerted when the checkout shortfall rate rises, so that I know when the staleness budget or reservation model needs revisiting rather than hearing it from angry buyers.
  - AC: `availability.shortfall.detected` fires on every failed `reserve()` (§9) — this story is observability-only; no dashboard is in this spec's scope (§8 defines no public storefront endpoints).

- **US-D2** — As an ops/support user, I want abandoned checkout holds to release automatically and orphaned holds (dead sessions) to be caught by reconciliation, so abandoned carts don't quietly lock up sellable stock (R6).
  - AC: default `ttlSeconds` is 900; the one-minute expiry sweep gives a documented worst case of about 16 minutes (§10).
  - AC: an orphan reservation (session gone) is released and reported, never silently left held.
  - AC: release is idempotent against the same `idempotencyKey` — safe to run more than once, so no separate "undo" action is needed.

### Cross-cutting rules (apply to every screen/consumer above)

- `resolveAvailability()` (advisory) and `reserveAvailability()`/`commitAvailability()` (authoritative) must never be conflated by any caller or screen — the single most likely misuse (§4.1).
- `not_tracked` is never rendered as `in_stock`, anywhere a state renders (§3.2, R5).
- `check()` issues exactly one balance aggregation, one profile lookup, one policy lookup per call regardless of item count (§4.2) — no screen or prototype may assume per-item calls.
- Every policy edit dialog: Cmd/Ctrl+Enter submits, Escape cancels (root `AGENTS.md`).
- The optimistic-lock conflict bar is the platform's shared component, reused here for `AvailabilityPolicy` edits — not redrawn.
- No hardcoded status colors — the six availability states use DS status tokens.

---

## 18) Changelog

<<<<<<< HEAD
=======
### 2026-12-16 (WS1 implemented, #12775)
- `wms_sales/lib/salesOrderInventoryAutomation.ts`: `releaseInventoryForDeletedOrder` and `reholdInventoryForRevivedOrder` behind the persistent subscribers `wms:sales-order-deleted-release` and `wms:sales-order-revived-rehold`; the lock-free bodies `reserveMissingOrderHolds` and `releaseActiveOrderHolds`; `reserveInventoryForConfirmedOrder` and `releaseInventoryForCancelledOrder` keep their signatures and gates and now run under the order-hold lock.
- The lock transaction is opened with an explicit `begin()` on a dedicated fork, not with `em.transactional(cb)`: in MikroORM 7, `transactional()` publishes its fork through the async transaction context, so a command that resolves the global `em` inside the callback would run as a savepoint of the lock transaction, with its writes and post-commit events held until the lock commits. The real-Postgres suite shows the command's row visible from another connection while the lock is held.
- The new entry points read tenant and organization from the trusted event context first and fall back to the payload only when the context carries none.
- `wms/lib/inventoryRead.ts`: `WarehouseInventoryReservation` also exposes `metadata`, so the RL-24 gate reads `releasedReason` through `loadInventoryReservations`.
- §12 real-Postgres cases: `wms_sales/lib/__tests__/salesOrderHoldLifecycle.integration.test.ts`, selected by core's `test:pg-integration` (`wms_sales` added to its pattern). API case: Playwright `TC-WMS-045`. The reservation list does not return `metadata`, so the release reason `sales.order.deleted` is asserted by the unit and real-Postgres suites, not by TC-WMS-045.

### 2026-12-16 (WS1: order lifecycle inverses for stock, D-R5-RM3, owner decisions RL-24 and RL-25)
- TLDR: `wms` releases `order` holds on `sales.order.deleted` too, and holds them again when the order is revived or its delete is undone.
- §4.4: new paragraphs "Order lifecycle inverses (D-R5-RM3, step WS1)", "Short stock on a re-hold" and "Serialization" (the per-order advisory lock on every entry point that writes an order's holds).
- §7: the t5 line of the timeline names the delete release and the revival re-hold.
- §12: new block "Order lifecycle inverses (step WS1, D-R5-RM3)".
- §13 Phase 3: eight steps; new step WS1 with its gate.
- §15: the two new persistent subscribers and the behaviour change for tenants with the toggle on; the WS1 upgrade line.
- Owner decision RL-24 (2026-12-16): only an order whose holds the lifecycle automation released (`order` rows with `releasedReason` `sales.order.cancelled` or `sales.order.deleted`) is held again; a draft that never held stock, or holds released by hand, get nothing.
- Owner decision RL-25 (2026-12-16): a re-hold with short stock holds what is free, emits `wms.inventory.reservation_shortfall`, and the order stays live; later stock tops up only `confirmed` orders.
- The `sales` emission of `sales.order.revived` for an order restored by the undo of a delete (`restoredFromDeletion`, `previousStatus: null`) is carried by open PR #12644 (item 21), not by WS1. Until it merges, a delete undone to a live status other than `confirmed` is not held again.

### 2026-12-16 (AV1: hold table and system-only 'checkout' source)
- §5.3 is implemented as written: `availability_reservations` with the `stock_lost` status, `expires_at` NOT NULL, `warehouse_ids` and `shortfall` nullable, no `deleted_at`, and exactly three indexes (the idempotency key unique over every status, declared with `@Unique`; the partial `expires_at` index on active holds; the source lookup). The migration has a `down()` that drops the table, and its real-Postgres suite (`availability/migrations/__tests__/`, selected by `test:pg-integration`) proves the columns, the indexes, the key uniqueness across statuses and the revert. The table is declared in `availability/privacy.ts` `exemptTables`; there is no encryption map and no optimistic-lock header.
- §4.1 "Validation": the snapshot quantities use one decimal helper, `availabilityDecimalQuantitySchema` in `availability/data/validators.ts` (finite, at most 4 decimal places, positive or non-negative). AV2a's input schemas reuse it. Quantities computed by the gate carry floating-point noise, so AV2a rounds them to 4 places before it writes the snapshot. `AvailabilityShortfallLine` and its schema live in the same file; AV2a's `lib/reservationCommands.ts` re-exports the type where §4.1 places it.
- §4.4, §8, §12: `wms.inventory.allocate` refuses a `'checkout'` row too (D-R5-AV5). The check runs right after the row is loaded and before the `409 invalid_reservation_state` status check. On release, `releaseInTransaction` checks `options.rejectSourceTypes` under the row lock, before the `alreadyReleased` branch. A `'checkout'` row therefore answers 400 whatever its status, never 409. Reserve refuses `sourceType: 'checkout'` after the parse and before any lookup. None of the three writes a row, a balance change, an event, a side effect or an audit entry: the command bus logs only after a successful `execute`.
- §12 "UI paths": `WmsInventoryConsolePage` offers no Allocate and no Release on a `'checkout'` row, so the console never surfaces the 400. Proof: `WmsInventoryConsolePage.checkoutRowActions.test.tsx` and TC-WMS-CHECKOUT-SOURCE-001, which sets `source_type` through the database because no route can create such a row.

### 2026-12-16 (#9248, #11336)

- Undo of a policy target change validates the previous variant in the policy scope before restoring it. `TC-AVAIL-006` verifies that a deleted target is refused and the current policy is preserved.
- WMS availability excludes balances belonging to archived warehouses.

### 2026-12-14 (W2: one sellable computation on the read path)
- §4.1a: `locationIds` names the real table, `wms_warehouse_locations.id`. The read provider applies `warehouseIds`, keys its 60 s cache on it, and treats `[]` like an omitted field; only the reserve input rejects `[]`.
- §4.2: the lot and location joins are scoped by the balance's tenant and organization, the staging/dock list comes from `NON_RESERVABLE_LOCATION_TYPES`, and the SQL treats an empty `warehouseIds` or `locationIds` like `null`. A soft-deleted lot is not eligible on the read path (the join's `l.deleted_at IS NULL`); `isLotEligible` on the reserve path checks only status and expiry, a gap left to a follow-up outside W2. New "Aggregation grain" paragraph: the read provider groups by variant (the reference shape kept by W2), the gate groups by `(variant, warehouse)`, and both feed `computeSellableQuantities`. The gate never calls `loadBalanceAggregates`, which runs on a separate pooled connection.
- §13 Phase 2: the alignment is done (W2). The staging/dock exclusion is part of it although the re-landing card deferred it (C1). The real-Postgres proof is `wms/lib/__tests__/availabilityCalculation.integration.test.ts`, selected by core's `test:pg-integration`.
- §15: the W2 upgrade line, and the `warehouseIds` bullet now says the `wms` read provider applies it.
- Open upstream fixes for the same statement are superseded by W2: #11041 (staging/dock, #11040) and #11487 (lots, #11451; its lot events and cache subscriber are not part of W2).

### 2026-12-11 (W1b: repeated release keeps #9385's 409, owner decision RL-12)
- §4.1b, §8, §12, §13 W1b, §15: #9385 (merged 2026-11-20, after the Release 5 revision) already answers a release of a non-`active` row with `409 invalid_reservation_state` inside the reservation lock, and the release dialog, the inventory console, TC-WMS-028 and the cancelled-order automation rely on it. Owner decision RL-12 ("Both"): `releaseInTransaction` returns the no-op with the additive `ReleaseInTransactionResult.alreadyReleased`, and the `wms.inventory.release` command and route keep the 409, with no event, side effect or audit row. The §12 reserve test also names the savepoint replay of an insert that loses the key after the pre-check: on `main` the warehouse row lock already serializes two reserves with the same key, so the replay is reached when another writer commits the same active key between the pre-check and the insert.

### 2026-12-11 (#12082)

- The check tool explains order quantity refusals and describes untracked stock independently of whether the requested quantity can be fulfilled.

### 2026-12-07 (eCommerce package move)

- Updated module paths after the eCommerce modules moved out of @open-mercato/core into their own packages.

### 2026-12-04 (review 6187068225 on #10020)
- §13 W1: release and allocate resolve the bucket balance of a legacy parent-organization reservation within the actor's authorized organization set.

### 2026-11-24 (W1 review on #10020)
- §13 W1: `emitSideEffects` deferred to AV2a; the service validates input scope at both entry points and scopes every reservation, warehouse and balance lookup.

### 2026-11-19 (Re-landing audit — remediation of `.ai/analysis/pre-implement-2026-08-14-availability-contract-release-5.md`)
- C1 — §4.2: "one SQL builder" replaced by one sellable computation with two inputs (the read provider's SQL and the gate's locked ORM read); staging/dock locations excluded on both paths, matching `isBalanceLocationReservable`; §12 step-W2 test "staging/dock stock is not sellable"; R9, R13 updated.
- C2 — §4.1b Deadlocks: the gate locks in the global `wms` order (variant id, then `(created_at, id)`); advisory-lock rule (blocking before balance locks, try-lock after); no deadlock retry (D-R5-AV7); R17.
- C3 — §4.1b, §6, R15: cache invalidation comes from the balance CRUD side effect (`wms.inventory_balance.updated` → `wms:invalidate-availability-cache`); the domain events are a separate step (I8).
- I1 — §4.1b step 1: hold row first in a savepoint, then the gate (D-R5-AV1).
- I2 — §4.1 outcome table: the selected provider is resolved as `resolveAvailability()` does; `catalog-only` gives `not_tracked`.
- I3 — §4.1b "Called inside a caller's transaction", §9: commands run on `ctx.transactionalEm`; post-commit work deferred with `onTransactionLifetimeComplete`, dropped on rollback; "One connection" invariant; R18, R19.
- I4 — §4.1 error table per command (`403` scope, `404 reservation_not_found`, `409 commit_conflict`, `409 idempotency_key_mismatch`), `isCrudHttpError` across DI.
- I5, O2 — §4.4 rewritten to the confirmed-first protocol (D-R5-AV2); §15 drops the public `quantity` input on `wms.inventory.release`; R20.
- I6 — §4.1 commit recovery: leftover checkout rows released first; `not_convertible` on an `active` hold goes to recovery; `wms_reservation_ids` rewritten; automation rows netted (D-R5-AV4); §10 drift (d) not triggered by a recovered hold.
- I7, O3 — `stock_lost` is a terminal hold status (§4.1 type, §5.3 column `shortfall` and state machine, §9) (D-R5-AV3).
- I8 — §4.1b, §6, §9: the service path emits `wms.inventory.reserved`/`.released` and runs the low-stock check (D-R5-AV8).
- I9 — §13 W1 (`isCrudHttpError` at the six `wms/api` catch sites and the automation predicates; TC-WMS-002/021/027 in the gate) and W1b (savepoint replay, non-`active` release no-op); "no behaviour change" kept only for W1; §15 names both fixes.
- I10, O5 — §4.4, §8, §12, R14: one command guard refuses `'checkout'` on reserve, release and allocate with `400 checkout_reservation_is_system_only`; OpenAPI marks the value system-only; the console hides release and allocate (D-R5-AV5).
- I11 — §12 "Real-Postgres execution": CI selection in `test:pg-integration`, `jest --listTests` evidence, pool-sized-to-concurrency suite; AV2a gate runs in CI.
- I12 — §10 Schedules, §15: `seedDefaults` plus the upgrade action `availability.register-reservation-sweep-schedules`, versioned to the release it ships in; scheduler-scope assertion.
- I13 — §10: per-hold `try/catch` with `reportError` in the expiry sweep and the drift repairs.
- I14, O6 — §4.1: optional `storeId` on `reserve`; policies resolve with it (D-R5-AV6).
- I15 — §13 AV2a: F1 (`buildTrustedCommandContext`) is a prerequisite.
- I16 — §4.1, §9, §13, §16: `reportError` in the notification catch; i18n audit labels; `reason` in the audit log.
- I17 — §4.1 Validation, §5.3: decimal quantity (4 places) in input and snapshot; `warehouseIds: []` rejected; `duplicateLine` key in every locale.
- I18 — §13 landing order: checkout submit (CH4) is not reachable on `main` before AV3; R21.
- I19 — §4.1b, §15: real file `wms/lib/wmsReservationService.ts`, signatures `(trx, ctx, input[, options])`, `emitSideEffects(ctx, sideEffects)`, real result shapes; `findReservationsByIds` / `listActiveReservationsBySourceType` marked `@internal`.
- B1–B5 — §15: frozen service surface (B1); `sourceTargetQuantity` / `sourceHeldQuantity` / `409 source_reservation_busy` (B2); the two W1b behaviour fixes (B3); command guard and OpenAPI note (B4); category 2 for the union (B5); the `UPGRADE_NOTES.md` lines per step. B6 is covered by I8.
- N1 category fix (§4.4, §15). N2 `status_reason` `ttl`, `expires_at` not null, no extra scope index, `down()` (§5.3). N3 notification carries a line count, five locales (§9). N4 checkout's release reason `'quote'` (§4.1, §7); `reason` capped at 120 like `wms.inventory.release`. N5 `warehouse_ids` stored on the hold and used by recovery (§5.3, §4.1). N6 no personal data, no encryption map (§5.3). N7 API-level `400` tests (§12). N8 §13 Phase 3 aligned to the seven steps W1, W1b, W2, AV1, AV2a, AV2b, AV3, each with its gate. N9 drift (d) report-only, telemetry codes, drift (b) tenant-wide (§10).

#### Owner decisions (2026-11-19)
- **D-R5-AV1** — Inside `availability.reserve` the hold row is inserted first, then the gate runs; the reference order must change when ported. (O1, I1) — owner, 2026-11-19
- **D-R5-AV2** — The confirmed-first path adopts the reference protocol: source-variant advisory lock, `sourceTargetQuantity`, `|converted|<id>` key suffix, private newest-first `shrinkReservationBuckets`, `sourceHeldQuantity`, `409 source_reservation_busy` with bounded retries; no public `quantity` on `wms.inventory.release`. (O2, I5) — owner, 2026-11-19
- **D-R5-AV3** — `stock_lost` is a terminal hold status; a repeated `commit` returns it without re-gating or a second notification. (O3, I7) — owner, 2026-11-19
- **D-R5-AV4** — Commit recovery re-reserves `heldQuantity` in `exact` mode and subtracts active `order` rows the automation already holds, under the conversion advisory lock. (O4, I6) — owner, 2026-11-19
- **D-R5-AV5** — `'checkout'` rows are refused by `wms.inventory.reserve`, `.release` and `.allocate` with `400 checkout_reservation_is_system_only` (command guard; OpenAPI marks the value system-only); the console hides release and allocate. (O5, I10, B4) — owner, 2026-11-19
- **D-R5-AV6** — `availability.reserve` takes an optional `storeId`; policies resolve with it; checkout passes the session's store. (O6, I14) — owner, 2026-11-19
- **D-R5-AV7** — The gate locks balance rows in the global `wms` order: variants by variant id, within a variant by `(created_at, id)`; no deadlock retry. (C2) — owner, 2026-11-19
- **D-R5-AV8** — The service path emits the same post-commit `wms.inventory.reserved` / `.released` events as the command wrappers and runs the low-stock check. (I8) — owner, 2026-11-19

### 2026-10-26 (Release 5 spec revision)
Source: `ANALYSIS-2026-10-26-availability-release-5.md` (A1–A21), owner decisions D-R5-8, -9, -10, -18, -20, -31, -32, -34 (`ANALYSIS-2026-10-26-ecommerce-release-5-decisions.md`), cross-spec review `ANALYSIS-2026-10-26-ecommerce-release-5-cross-spec.md`.
- Reconciliation note, §4.1, §16: `availability.reserve`/`.release`/`.commit` are `isUndoable: false`, audited counter-actions (D-R5-10). The undo design of 2026-08-17/2026-10-11 and the claim that the commands compose `wms.inventory.reserve` "in the same transaction" are withdrawn.
- §4.1b (new): the gate and the `wms` writes run in one transaction through the additive `wmsReservationService` (`reserveInTransaction`, `releaseInTransaction`, `convertInTransaction`, `reserveLinesForCheckout`, `emitSideEffects`), with lock order, service boundary and failure modes; `wms` side effects run after commit (A1, A19).
- §4.1: signatures rewritten. Scope on `release`/`commit` (A4); per-line outcomes `held | not_tracked | preorder | backorder | shortfall`, backorder holds `min(requested, sellable)` (D-R5-9, A6); no `wms` means `not_tracked` (D-R5-18); allocation primary warehouse first via `sortWarehouseAvailabilityForReservation`, one row per `(variant, warehouse)`, store-to-warehouse out of scope (A7); `409 idempotency_key_mismatch` (A15); `ttlSeconds` 60–3600, default 900 (A17); release on a non-active hold is a no-op (A21); commit at order-document creation with CAS on `status = 'active'`, one fresh reserve on loss and `stock_lost_after_payment` (D-R5-8, A5); quote outcome releases the hold (D-R5-20, A9).
- §4.1a, §4.2: `locationIds` documented as location ids, additive `warehouseIds` (D-R5-31); one shared SQL builder for the read provider and the gate (A2).
- §4.4: `'checkout'` is system-only on `POST /api/wms/inventory/reserve`, kept off `ReserveInventoryDialog`, with an i18n label (A16). The confirmed-first path leaves the checkout flow and is kept only for integrators who confirm first, with the automation conflict, key collision and partial-release bucket rules specified (A8).
- §5.3 (new): `AvailabilityReservation` (`availability_reservations`) with indexes and a CAS state machine (A3).
- §7: timeline shows the checkout hold from submit to the order document, then the order hold until payment or cancellation, plus the quote row (D-R5-8, A5, A9).
- §8: Phase 3 adds no routes; the admin reservations list is out of Release 5 (A18, D-R5-34).
- §9: event payloads with `tenantId`/`organizationId` (A13, D-R5-32), the distinction from `wms.inventory.reservation_shortfall`, the `availability.stock_lost_after_payment` notification; `availability.state.changed` stays with spec 9.
- §10: expiry worker over a partial index with CAS (A11); reconciliation redefined as a hold ↔ `wms` drift check (A12); tenant-scoped tick payloads.
- §11: R6, R7, R9 updated; R10–R16 added. §12: Phase 3 coverage per A20 plus step 0/1 tests. §13: Phase 3 split into step 0 (Phase 2 alignment), step 1 (`wmsReservationService` extraction), step 2 (hold, commands, jobs), each with a gate; roadmap R5 is corrected in its own file (A10). §14: Open Question 2 narrowed, 3 updated, decisions recorded. §15: new DI key, table, system-only source, `warehouseIds`, events and notification type. §17: US-C2, US-D1, US-D2 updated.

>>>>>>> 40ea67d936 (fix(commerce,wms): group 12 checkout, sales, catalog, availability, and WMS bug fixes (#12772))
### 2026-10-11 (post-merge review of #5384)
- Reconciliation note, §4.1 and §16: corrected the claim that the `wms` reservation commands are already undoable and named them by id. `wms.inventory.reserve`/`wms.inventory.release` are deliberately `isUndoable: false` (`wms/commands/inventory-actions.ts`) — counter-actions over an append-only ledger. `availability.reserve`/`.release`/`.commit` stay this module's own undoable commands; each `extractUndoPayload()` records what its undo needs, and undo is per command: `reserve` → `wms.inventory.release`; `release` → re-reserve via `availability.reserve` from the original reserve input recorded in its undo payload (`items`, `sourceId`, `ttlSeconds`, scope) under a fresh idempotency key (the released row is not `active`, and `wms`'s idempotent replay matches only active holds), failing with `shortfall` when the stock is gone by then; `commit` → restore `source_type`/`source_id`/`idempotency_key`, or, on the already-confirmed path, re-reserve the released remainder via `availability.reserve` (failing with `shortfall` if the stock is gone).
- TLDR and §1: the `availabilityService` DI contract is replaced by the shared `resolveAvailability()` read contract plus the `availability.reserve`/`.release`/`.commit` commands.
- §4.1: `reserve` now re-derives each line's sellable quantity from §4.2 — safety stock and lot eligibility included — under locks held in the same transaction as the wms reserve calls and returns `reserved: false` with `shortfall` when `requested > sellable`; for a product-level safety-stock pool it also checks the sum of the call's requested quantities for the product's variants against the product-level sellable (the per-variant sellable summed, minus the pool) under the same locks — active holds already sit inside `quantity_available` — so the authoritative hold no longer sells the safety buffer on the checkout path.
- §4.2: the aggregation joins `wms_inventory_lots` (excluding soft-deleted lots) and excludes balances whose lot is not `available` or has expired, matching `wms.inventory.reserve`'s eligibility; a product-level `safety_stock` (`catalog_variant_id IS NULL`) is defined as a product pool subtracted once at rollup, never per variant, with variant queries not falling back to it and §4.1's reserve gate applying it.
- §4.4: `commit` rebuilds the wms `idempotency_key` when it rewrites `source_type`/`source_id` to the order, runs before `sales.order.confirmed`, and — when the order is confirmed first — reads the order's per-variant quantities from the sales order lines through the query engine (as the subscriber does), matches the order's active reservations for the variant summed across warehouses (not by idempotency key, since the subscriber splits a variant across warehouse buckets), converts only the shortfall the order does not already hold and releases the part of the checkout hold the order already covers, in one transaction, so the order is never reserved twice.
- §15: `wms.inventory.release` gains an optional additive `quantity` input (it takes only `reservationId` and `reason` today, `wms/data/validators.ts`) that reduces the reservation row and the balance's reserved quantity under the same locks; `commit` uses it to release part of a checkout hold, making it a `wms` prerequisite of phase 3 with existing callers unaffected.
- §11: added R9 (safety-stock or lot-eligibility bypass at reserve time).
- §12: added coverage for the safety-buffer gate, ineligible lots, the product safety-stock pool and both commit/auto-reservation orderings.
- §13 Phase 2: notes that the shipped provider (`wms/lib/availabilityCalculation.ts`) still falls back to the product-level row, subtracts per variant, sums the rollup without the product pool and applies no lot filter; it must be brought in line with §4.2, covered by the §12 R1, product-pool and ineligible-lot tests.
- §10 and §17/US-D2: corrected the expiry worst case from 30 minutes to about 16 minutes (900s TTL + a sweep of at most one minute).

### 2026-09-30 (review fixes on PR #6709)
- §5.1: `is_stock_managed` is nullable and cascades like the other nullable fields; `null` defers to the next less-specific row and finally to the §5.2 module default. A store-default row created only to set a threshold no longer switches stock tracking off for every product. Migration `Migration20260930120000_availability`.
- §5.2: when `wms` runs without the `availability` module, its open policy default derives `is_stock_managed` from the inventory profiles it already loaded (tracked only when a `ProductInventoryProfile` exists), matching the module default.
- Providers resolve their dependencies from the calling request's container (`resolveAvailability(query, { container })`) instead of a closure over the container that registered them.

### 2026-09-22 (Phase 1 + Phase 2 implemented)
- Implemented §13 Phase 1 (base contract in `packages/shared/src/lib/availability/`, the `availability` module's `AvailabilityPolicy` + 6-level resolution chain + admin CRUD + admin check tool) and Phase 2 (`wms`'s `AvailabilityProvider`: batched sellable-quantity aggregation, safety-stock-once-per-variant, low-stock thresholds, product rollup, 60s-TTL cache with balance-change invalidation). Phase 3 (reservations) remains unimplemented — this spec stays in `.ai/specs/`, not `.ai/specs/implemented/`.
- Implementation deviations from the literal spec text, each justified against an existing codebase precedent (full rationale in the PR's run folder, `.ai/runs/2026-09-22-release-2-availability-contract/PLAN.md` § Key design decisions):
  - `resolveAvailability()`'s per-tenant provider selection takes an optional, locally-declared `moduleConfig` reader port rather than importing `ModuleConfigService` directly, keeping `packages/shared` at zero domain dependencies (mirrors `llm-provider-registry.ts`'s existing port/adapter pattern).
  - The `catalog-only` fallback's optional `AvailabilityPolicy` awareness (§4.3) is wired through a settable module-level hook (`setCatalogOnlyPolicyLookup`) rather than a container parameter on the provider interface, since `packages/shared` has no DI container to receive one.
  - §6's cache invalidation tag is `wms`'s own single coarse `wms:availability` tag (tenant-scoped automatically), not the literal per-`{tenantId}:{variantId}` tag named in the table — matching the already-shipped `WMS_INVENTORY_CACHE_TAG` precedent and its documented over- vs under-invalidation tradeoff.
  - `AvailabilityQuery` gained an additive, optional `bypassCache?: boolean` field so §6's "cart re-validation: never cached" row has a caller-facing hook, ahead of any caller in this repository actually needing it (cart/checkout are out of scope here).
- `events.ts` declares only `availability.policy.{created,updated,deleted}` — `availability.state.changed`, `availability.reservation.*`, and `availability.shortfall.detected` are not declared, since nothing in Phase 1/2 emits them; they belong to Phase 3 / spec 9 and will be added when that work lands.

### 2026-08-31 (story map)
- Added §17 User Story Map to support the `om-mockup-prototype` backend click-through: 4 epics, 9 stories, UX acceptance criteria (empty/permission/error/optimistic-lock/keyboard/default-value states applied only where genuinely applicable — Epics C/D are internal service-contract journeys, not end-user screens). No scope change.

### 2026-09-06
- **The 2026-08-17 deferral pointed at a section that does not exist in this repository.** `.ai/specs/2026-04-15-wms-roadmap.md` is present and carries no "Cross-Module Availability Contract" section; `packages/shared/src/lib/availability/` does not exist; and §4.1's `AvailabilityItemQuery` / `AvailabilityItemResult` were named but defined nowhere, leaving the module's central contract unreachable and Phase 1 unimplementable. Added a "Status of the deferral" note stating this plainly, and **§4.1a**, which writes out the base contract from what this document already specified across §3.2, §4.1, §4.2 and §6 plus the four changes the reconciliation itself agreed — a transcription of the agreed design, not a competing one. The upstream section still wins if it lands; until then §4.1a is what Phase 1 builds against, so the phase is not blocked on a document that may never arrive.
- §13 Phase 1's deliverable list still named a `contract.ts` inside this module and a fallback owned by it — both relocated to `packages/shared` by the 2026-08-17 reconciliation, and neither present in §3.1's own module tree. Split into the two real deliverables with their actual homes.
- §15 updated to match.

### 2026-08-17
- Reconciled with the independently-approved `wms-roadmap.md` rev 10/11 design for the same contract, found by a joint `/om-pre-implement-spec` audit (see Reconciliation note at the top of this document). Base contract, registry, and catalog-only fallback move to `packages/shared`; this module is re-scoped to `AvailabilityPolicy` + the reservation lifecycle; `AvailabilityItemRef.productId`/`.variantId` renamed to `catalogProductId`/`catalogVariantId`; `reserve`/`release`/`commit` specified as undoable commands wrapping `wms`'s existing reservation commands; added §15 Migration & Backward Compatibility (previously missing).

### 2026-08-14
- Initial specification.
- Grounded in the implemented `wms` model: `InventoryBalance` (per warehouse + location + variant + lot + serial, with `quantity_available` a **stored generated column** equal to `on_hand − reserved − allocated`), `InventoryReservation` (`source_type`, `source_id`, `expires_at`, `status`, `idempotency_key` all already present), and `ProductInventoryProfile` (`safety_stock`, `reorder_point`, per product/variant).
- Confirmed `catalog` carries no stock or sell-policy fields, which is why `AvailabilityPolicy` is introduced here rather than as a `catalog` extension.
- Confirmed `wms/di.ts` registers entity classes only, with no service layer — the `availabilityService` registration is new.
