---
pr: 12744
spec: .ai/specs/2026-08-14-availability-contract.md
---

## WMS reservations: the system-only `checkout` source and the `availability_reservations` table (#12744)

Database migration: the `availability` module adds the table `availability_reservations`. It stays empty until the availability reserve command ships. No existing table changes.

- **`InventoryReservationSourceType` gains `'checkout'`** (`@open-mercato/core/modules/wms/data/entities`), and so does the shared `inventoryReservationSourceTypeSchema`. Update any exhaustive `switch` over the union; `yarn typecheck` reports the ones that miss the new branch.
- **`'checkout'` is system-only.** `wms.inventory.reserve` (and `POST /api/wms/inventory/reserve`) refuses `sourceType: 'checkout'`, and `wms.inventory.release` and `wms.inventory.allocate` (and their routes) refuse a `'checkout'` row, each with `400 checkout_reservation_is_system_only`. A refused call writes nothing and emits no event. The value did not exist before, so no existing request changes its answer.
- **Listings** show a translated "Checkout" label for such rows, and the inventory console hides Release and Allocate on them.
- **`wmsReservationService.releaseInTransaction`** gains an optional 4th parameter `options?: ReleaseInTransactionOptions` (`{ rejectSourceTypes?: InventoryReservationSourceType[] }`). A caller that passes it gets the same 400 for a row of a listed source type; calls without it behave as before.

See the [availability contract spec](../../.ai/specs/2026-08-14-availability-contract.md), §5.3, §13 AV1 and §15.
