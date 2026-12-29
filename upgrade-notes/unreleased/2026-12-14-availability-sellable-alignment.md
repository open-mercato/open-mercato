---
pr: 12585
spec: .ai/specs/2026-08-14-availability-contract.md
---

## WMS availability counts only reservable stock; `AvailabilityQuery.warehouseIds` (#12585)

No database migration.

The `wms` availability provider now computes sellable stock the way the
availability contract (§4.2) defines it. `POST /api/availability/check`, the
storefront stock states and the admin check tool (`/backend/availability/check`)
can report different numbers for every tenant that uses `wms`:

- **Lots.** Stock in a lot whose status is `quarantine`, `hold` or `expired`, or
  whose `expires_at` has passed, is no longer sellable. `wms.inventory.reserve`
  already refused it. Stock in a soft-deleted lot is no longer sellable either.
- **Staging and dock.** Stock on a `staging` or `dock` location is no longer
  sellable. `wms.inventory.reserve` already refused it.
- **Product-level safety stock pool** (a `ProductInventoryProfile` with no
  variant). A variant without its own profile no longer subtracts the pool, so
  it reads more sellable. A product-level query (`catalogVariantId: null`) now
  subtracts the pool once from the sum of its active variants: it reads less
  sellable when the variants have their own profiles (the pool was not
  subtracted before) and more when they have none (the pool was subtracted once
  per variant before). Four variants with 3 units each, no variant profiles and
  a pool of 5 now report 7 for the product and 3 for each variant (before: 0
  and 0).
- A variant's own safety stock is still subtracted once per variant, after all
  in-scope locations are summed.

A later change of a lot's status or a location's type does not clear cached
browse reads; it reaches them when the 60-second cache entry expires.

**New optional query field (additive).** `AvailabilityQuery.warehouseIds`
(`@open-mercato/shared/lib/availability`) narrows the query to wms warehouse ids
and is combined with `locationIds` by AND; `null`, omitted or an empty list
means every warehouse. The `wms` provider applies it and keys its cache on it.
`locationIds` keeps its meaning (wms location ids, `wms_warehouse_locations.id`).
A third-party `AvailabilityProvider` that does not read `warehouseIds` keeps
answering for every warehouse; providers that can filter by warehouse should
honour it.

**New exports** from `@open-mercato/core/modules/wms/lib/availabilityCalculation`:
`computeSellableQuantities` (the pure sellable computation),
`SellableQuantityRequest`, `SellableQuantityAggregates` and
`loadBalanceAggregates` (the read path's lock-free aggregation; it runs on its
own pooled connection, so do not call it to read rows you hold locks on).

See the [availability contract spec](../../.ai/specs/2026-08-14-availability-contract.md), §4.1a, §4.2, §13 W2 and §15.
