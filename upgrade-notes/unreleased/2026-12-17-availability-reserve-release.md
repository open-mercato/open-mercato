---
pr: 12975
spec: .ai/specs/2026-08-14-availability-contract.md
---

## Availability: checkout stock holds (`availability.reserve`, `availability.release`)

Additive. Nothing calls the new commands yet: checkout starts holding stock in a later release, and no hold expires until the availability expiry sweep ships.

- The `wmsReservationService` DI service gains `reserveLinesForCheckout` (the checkout gate: locks the candidate warehouses, then the balance rows ordered by variant, `created_at` and `id`, checks sellable after safety stock and product pools, and allocates primary warehouse first) and `emitSideEffects` (post-commit CRUD side effects, domain events and the low-stock check of a service write).
- New commands `availability.reserve` and `availability.release`, both not undoable. `reserve` writes an `availability_reservations` hold and its `wms` rows in one transaction, all or nothing, and accepts `storeId` so store-level availability policies apply. It holds stock only when `wms` is installed and is the tenant's selected availability provider; otherwise every line is `not_tracked`.
- Checkout holds emit `wms.inventory.reserved` / `wms.inventory.released` and run the low-stock check (`wms.inventory.low_stock`) like manual reservations do.
- New event ids: `availability.reservation.created`, `availability.reservation.released`, `availability.shortfall.detected`.
- `wms` reservations (`wms.inventory.reserve`, the sales-order automation, the checkout gate) and the low-stock count no longer use stock that sits in a soft-deleted lot, matching what the availability read path already showed.
- `@open-mercato/shared/lib/availability` exports `resolveSelectedAvailabilityProvider`, the provider selection `resolveAvailability()` uses.
