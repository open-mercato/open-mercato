# Execution plan — r5-w2-sellable-builder-alignment

**Date:** 2026-12-14
**Branch:** feat/r5-w2-sellable-builder-alignment
**Mode:** Spec-implementation run
**Source spec:** .ai/specs/2026-08-14-availability-contract.md (§4.1a, §4.2, §6, §12, §13 Phase 2 and Phase 3 W2, §15)
**Plan step:** W2 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout), wave-3 prompt §5 of `.ai/plans/2026-12-14-ecommerce-release-5-wave-3-prompts.md`
**Reference:** closed PR #8268 at bdb747c36a (diff base b7b5309ccc); original Step 1.4 `ce8c619f11` (one commit, no fix commits)
**Claim run id:** 9812ea71-190b-4aa4-a257-259729be4142

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | One sellable computation: eligible lots, strict variant safety stock, product pool once at rollup | inline | done | ebf0e4d65d |
| 1 | 1.2 | AvailabilityQuery.warehouseIds applied by the read provider and keyed in the cache | inline | done | 2f1ab2fa32 |
| 1 | 1.3 | Staging and dock stock excluded on the read path | inline | done | 8edf7df669 |
| 1 | 1.4 | Real-Postgres proof on a seeded multi-location warehouse | inline | done | cb7d3ad6fa |
| 2 | 2.1 | Spec amendment and upgrade-notes fragment | inline | done | 97d70df56a |
| 2 | 2.1-review-fix | Review fixes: soft-deleted lot and empty filters documented, gate wording, extra PG cases | inline | done | 6fcf0050cc |

## Goal

The `wms` availability read path (`POST /api/availability/check`, storefront stock states, the admin check tool) computes sellable quantity per availability §4.2: one shared, pure `computeSellableQuantities` (the second caller is the AV2a gate), a strict per-variant safety stock, the product-level pool subtracted once at rollup, and only reservable stock counted (no quarantined, held or expired lots, no staging or dock locations). `AvailabilityQuery` gains the optional `warehouseIds`, which the read provider applies.

## Scope

All paths under `packages/core/src/modules/wms/lib/` unless noted.

- `availabilityCalculation.ts`
  - `loadBalanceAggregates`: exported; `sum(coalesce(b.quantity_available, 0))`; `left join wms_inventory_lots l` (tenant/org scoped, `deleted_at is null`) with the §4.2 lot predicate; `left join wms_warehouse_locations loc` (tenant/org scoped) with `(loc.type is null or not (loc.type IN (…)))` built from `NON_RESERVABLE_LOCATION_TYPES`; optional `warehouseIds` ANDed with `locationIds`; still one statement grouped by variant, still on `em.getConnection().execute()`.
  - `findVariantProfile` / `findProductPoolProfile` (strict, safety stock only); `findProfile` keeps its fallback for tracking presence and `reorder_point`, documented.
  - Exported `computeSellableQuantities`, `SellableQuantityRequest`, `SellableQuantityAggregates` (pure, no I/O); `computeAvailability` reads `perVariant` / `perProductRollup` and passes `query.warehouseIds`.
- `availabilityCache.ts`: `warehouseIds` in `cacheKeyForItem`, sorted like `locationIds`.
- `packages/shared/src/lib/availability/types.ts`: optional `AvailabilityQuery.warehouseIds` with its doc; `locationIds` doc (location ids, `wms_warehouse_locations.id`).
- Tests: `__tests__/availabilityCalculation.test.ts` `describe('computeAvailability — Phase 2 alignment (A2)')` (the reference's 6 cases, a staging/dock SQL case, a `computeAvailability` passes `warehouseIds` case, §12's 4 × 3 with a pool of 5 → 7); `__tests__/availabilityCache.test.ts` warehouseIds key case; new `__tests__/availabilityCalculation.integration.test.ts` (real Postgres, `OM_PG_INTEGRATION=1`).
- Spec amendment (dated changelog), `upgrade-notes/unreleased/2026-12-14-availability-sellable-alignment.md`.

## Non-goals

- AV2a: the gate's locked ORM read and its call of `computeSellableQuantities` (`reserveLinesForCheckout`), the gate half of the staging/dock test, rejecting `warehouseIds: []` on reserve.
- Cache invalidation when a lot status or a location type changes (stays within §6's 60 s budget; #11487 adds lot events).
- Archived-warehouse exclusion (#12412, open at start).
- Re-hold on order delete/revival (D-R5-RM3, proposed card WS1).
- Any change to the reserve path or `inventoryPolicy.ts`; no change to the read path's connection.
- No migration, entity, module file, i18n, UI or `ci.yml` change; no `yarn generate` / `yarn db:generate`.

## Card vs spec vs main — differences (rule R4), logged per the brief

1. **Staging/dock in scope.** The card defers it ("known gap, not in Release 5"). The spec on main (C1, 2026-11-19; §4.2 "Reservable locations"; §12 "Staging and dock stock is not sellable"; §13 W2 gate) puts it on the read path in W2. The predicate is built from `NON_RESERVABLE_LOCATION_TYPES` so the read path and `isBalanceLocationReservable` cannot drift. The gate half of that §12 test (structured shortfall, never a raw `409 insufficient_stock`) is AV2a's.
2. **The read provider applies `warehouseIds`.** The reference passes only `query.locationIds` and documents `warehouseIds` as "not wired by the wms read provider". §4.1a ("The read provider and the reservation gate both accept `warehouseIds` and apply it"), the §4.2 SQL (`$4`) and §12 ("separately and combined") require it. `computeAvailability` passes it, the cache key includes it, and the reference doc comments are rewritten. An empty array means "no filter", like `locationIds` today; rejecting `[]` is the reserve input's job (AV2a).
3. **No "locked values for free" claim.** The reference comments say a caller holding `FOR UPDATE` locks sees them through `loadBalanceAggregates`. That function runs on `em.getConnection().execute()`, a second pooled connection outside any caller transaction (R10). Per §4.2 the gate reads its locked rows through the ORM and shares only `computeSellableQuantities` (AV2a). Those comments are not ported; the read path's connection is unchanged.
4. **Aggregation grain.** §4.2's SQL groups by `(variant, warehouse)`. The reference groups by variant and `computeSellableQuantities` takes a per-variant map. The reference shape is kept: the read path needs only the variant total, and per-warehouse allocation belongs to the gate (AV2a). Recorded in the spec changelog line.
5. **`locationIds` doc names the real table** `wms_warehouse_locations.id`; the reference and spec §4.1a say `wms_locations.id`. The spec line is fixed in this PR.
6. **Tests.** The reference proves lot eligibility and the warehouse filter only by matching SQL strings on a mocked connection. The §13 Phase 2 gate needs "states match hand-computed expectations on a seeded multi-location warehouse", so a real-Postgres suite `availabilityCalculation.integration.test.ts` is added; core's `test:pg-integration` already selects `wms/**/*.integration.test.ts` (RL-2, no `ci.yml` change). The product rollup reads `catalog_product_variants`: the suite creates that table with the same minimal DDL as `loadOperationalDashboard.integration.test.ts` in the same folder, so `computeAvailability` runs end-to-end for product-level items without importing catalog entities into a `wms` test.
7. **Upgrade note.** The card says the reference has none and §15 lists no W2 line, but every `wms` tenant's storefront and check tool numbers change and third-party providers may honour the new field (R9). A fragment is written and a W2 line is added to §15's list.
8. **QA label** `needs-qa` (card: `skip-qa`): storefront stock states change for every `wms` tenant and the admin check tool shows them.
9. **Lot and location joins are scoped by tenant and organization** (R10): `l.organization_id = b.organization_id and l.tenant_id = b.tenant_id`, same for `loc`, the predicates #11487 and #11041 use, so their rebase is trivial.

## Overlapping upstream PRs (state at run start, 2026-12-14T17:20Z)

- #11041 (staging/dock, fixes #11040): open, `changes-requested`. Superseded by Step 1.3 with the same join and predicate shape.
- #11487 (lot eligibility, lot events, cache subscriber; fixes #11451): open. Lot predicate superseded by Step 1.1 with the same join and predicate; its lot events and cache-invalidation subscriber stay out of scope.
- #12412 (archived warehouses, fixes #11336): open, automerge, `in-progress`. Not built on; if it merges during the run, merge `main` in, keep its join and move its case into the new `.integration.test.ts` (its `*.postgres.test.ts` is not selected by core's `test:pg-integration`).
- RL-19 (plan §7.3, 2026-12-14): do not hold W2. If #11041 / #11487 are still open when this PR is ready, the body carries `Fixes #11040` / `Fixes #11451` and says their SQL is superseded. This run does not comment on, edit or close those PRs.

## Spec-level audit findings for this step (`.ai/analysis/pre-implement-2026-08-14-availability-contract-release-5.md`)

- **C1 (Critical, remediated in the spec 2026-11-19):** main's reserve drops staging/dock balances (`isBalanceLocationReservable`), the read path had no location join, and the gate cannot run the read path's SQL (it uses `em.getConnection().execute`, outside the transaction). Fix adopted by the spec: one sellable computation with two inputs; staging/dock excluded on both paths; step-W2 test "staging/dock stock is not sellable". This run implements the read-path half.
- **R3 row:** a step-0 (now W2) oracle for staging/dock was missing — now §12 "Staging and dock stock is not sellable", covered by Steps 1.3 and 1.4.
- **A2 (resolution table):** "Partly resolved (step 0) — staging/dock rule and one builder unbuildable as written (C1)"; resolved by the C1 remediation.
- **During implementation — W2:** "staging/dock on the read path" — Step 1.3.
- The audit's overall "no-go" concerned C1–C3, remediated on 2026-11-19 (spec changelog); nothing in it blocks W2. No step audit `.ai/analysis/pre-implement-r5-w2.md` exists.

## Prerequisites on main (verified 2026-12-14 at 9fcc74e631)

- W1 (#10020): `export class WmsReservationService` in `wms/lib/wmsReservationService.ts`.
- W1b (#12308): `alreadyReleased` in the same file; `options?: { clear?: boolean }` in `wms/commands/shared.ts`. Track order only.
- `quantity_available` in `wms/migrations/Migration20260707180000.ts`; `quantityAvailable` on `InventoryBalance`.
- `NON_RESERVABLE_LOCATION_TYPES`, `isBalanceLocationReservable` in `wms/lib/inventoryPolicy.ts`.
- `computeSellableQuantities` and `warehouseIds` absent from `availabilityCalculation.ts` and `shared/lib/availability/types.ts`.
- The three files are byte-identical to the diff base b7b5309ccc.

## Implementation Plan

### Phase 1 — Code

- **1.1 One sellable computation: eligible lots, strict variant safety stock, product pool once at rollup.** Port `ce8c619f11` for `availabilityCalculation.ts` without `warehouseIds` (Step 1.2) and without the "locked values for free" comments: export `loadBalanceAggregates`; `sum(coalesce(b.quantity_available, 0))`; tenant/org-scoped lot join and the §4.2 lot predicate; `findVariantProfile`, `findProductPoolProfile`, documented `findProfile`; exported `computeSellableQuantities`, `SellableQuantityRequest`, `SellableQuantityAggregates`; `computeAvailability` on `perVariant` / `perProductRollup`. Unit tests: the reference's A2 cases 1–4 (no pool fallback, pool once at rollup, sibling keeps its own safety stock, lot SQL) plus §12's 4 × 3 with a pool of 5 → 7; existing cases unchanged.
- **1.2 AvailabilityQuery.warehouseIds applied by the read provider and keyed in the cache.** `types.ts`: optional `warehouseIds` with doc, `locationIds` doc names `wms_warehouse_locations.id`; `loadBalanceAggregates(…, locationIds, warehouseIds)` ANDed (empty array = no filter, documented); `computeAvailability` passes `query.warehouseIds`; `cacheKeyForItem` adds a sorted `warehouseIds` segment. Unit tests: the reference's A2 cases 5–6, a `computeAvailability` passes `warehouseIds` case, a cache-key case next to the `locationIds` one.
- **1.3 Staging and dock stock excluded on the read path.** `left join wms_warehouse_locations loc` (tenant/org scoped) and `(loc.type is null or not (loc.type IN (…)))` from `NON_RESERVABLE_LOCATION_TYPES`, parameters after the location filter. Unit test: the staging/dock SQL and parameter order.
- **1.4 Real-Postgres proof on a seeded multi-location warehouse.** `availabilityCalculation.integration.test.ts` (`OM_PG_INTEGRATION=1`, testcontainers `postgres:16-alpine`, wms entities + the minimal `catalog_product_variants` DDL). One tenant, two warehouses: R1 (4 bins, asymmetric balances, variant safety stock once); staging + dock only → `out_of_stock`, `availableQuantity` 0; quarantine, hold and expired lots excluded, available lot counted; `locationIds` alone, `warehouseIds` alone, both; product pool 4 × 3, pool 5 → 7 and a variant query that does not subtract the pool; a second organization's balance not counted.

### Phase 2 — Docs

- **2.1 Spec amendment and upgrade-notes fragment.** Spec: §13 Phase 2 "still open … done as Phase 3 step W2" becomes done; §4.1a `locationIds` table name; §15 W2 upgrade line; dated changelog (aggregation grain, warehouseIds applied by the read provider, no shared connection with the gate). Fragment `upgrade-notes/unreleased/2026-12-14-availability-sellable-alignment.md`: number changes (variants of a pooled product more sellable, product rollups less, quarantined/held/expired lots and staging/dock stock no longer count), the optional `AvailabilityQuery.warehouseIds` (category 2) providers may honour, the new exports.

### Review fixes

- **2.1-review-fix Review fixes: soft-deleted lot and empty filters documented, gate wording, extra PG cases.** From the `om-auto-review-pr` pass. The read path drops a soft-deleted lot (§4.2 join), which reserve's `isLotEligible` does not check. That is documented in the docstring, spec changelog and upgrade note, and the reserve-path change is left to a follow-up (out of W2 scope). The gate wording becomes "is to feed" (`reserveLinesForCheckout` is AV2a). Spec §4.2 SQL: `[]` means no filter. Upgrade note: the cache sentence is corrected. PG cases: a soft-deleted lot, `warehouseIds: []` / `locationIds: []`, and a lot row of another organization.

## Gate

- `yarn workspace @open-mercato/core test src/modules/wms/lib` (availabilityCalculation, availabilityCache, availabilityProvider green; existing cases unchanged).
- `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/core test:pg-integration` scoped to the new suite, plus `--listTests` evidence that the package script selects it.
- `yarn build:packages`, then `yarn typecheck`; `yarn lint`.
- Playwright TC-WMS-AVAIL-001, TC-AVAIL-002, TC-AVAIL-005 unchanged (their fixtures use a variant-level profile on a `bin` location and no lots), or CI is their first run.
- No `yarn generate` / `yarn db:generate` (no module file, entity or migration change).
- Shared machine (CA2, SA2b building in parallel): package-scoped runs instead of the monorepo-wide `yarn test`.

## Risks

- Numbers change for every `wms` tenant on the public read path; covered by the upgrade note, `needs-qa`, and the PG proof.
- `AvailabilityQuery.warehouseIds` is an additive optional field on an exported type (category 2).
- `computeSellableQuantities` gets its second caller only in AV2a; until then it has one caller.
- Merge conflicts with #11041 / #11487 / #12412 on the same statement and test file; mitigated by using their join and predicate shapes.

## External References

- None (`--skill-url` not passed).
