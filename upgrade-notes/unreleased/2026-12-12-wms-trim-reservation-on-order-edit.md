---
pr: 13011
---

## WMS trims reservations when a confirmed order line is lowered or deleted (#13011, supersedes #10896)

No database migration.

- **Behavior change:** after a committed change that recalculates a confirmed sales order's totals, WMS releases the reserved stock its lines no longer need. Each reservation is trimmed in place, so its id, warehouse and lot stay the same. Before, the full reservation stayed until the order was cancelled or someone released it by hand. Variants with an allocated reservation are not trimmed.
- **`wms.inventory.release` and `POST /api/wms/inventory/release`** accept two new optional fields. `quantity` releases only part of the reservation, which then stays `active` with the rest; a quantity above the reserved one answers `422 invalid_release_quantity`. `rejectIfAllocated: true` answers `409 invalid_reservation_state` when the reservation is already allocated. Requests without these fields release the whole reservation as before.
