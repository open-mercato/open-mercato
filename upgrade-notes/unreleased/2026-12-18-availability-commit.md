---
pr: 13108
spec: .ai/specs/2026-08-14-availability-contract.md
---

## Availability: committing checkout holds (`availability.commit`)

Additive. Nothing calls the new command yet: checkout starts committing holds in a later release.

- New command `availability.commit`, not undoable. It turns an active checkout hold into the order's stock hold: the hold's `wms` rows become `sourceType: 'order'` rows of that order with no expiry. Rows the order already holds through `wms.inventory.reserve` (the `sales.order.confirmed` automation, or a manual reserve) count towards the hold, so the order never holds more than the checkout did. A hold that expired or lost its rows before the order was placed is re-reserved for the order; if the stock is gone, the hold ends in the new terminal status `stock_lost` (status reason `stock_lost_after_payment`) and the call returns the shortfall. Replaying the call with the same order returns the stored result; another order answers `409 idempotency_key_mismatch`.
- `availability_reservations.status` can now hold `stock_lost`. The column already accepted the value; code that switches over the hold status should handle it.
- New event id: `availability.reservation.committed`. `availability.shortfall.detected` is also emitted with reason `stock_lost_after_payment` when a commit ends in `stock_lost`.
- New notification type `availability.stock_lost_after_payment` (in-app, severity error). Recipients are the users of the hold's organization with `availability.policies.manage`. When the `sales` module is enabled the notification links to the order. `availability` now declares `optionalRequires: ['notifications', 'sales']`; without `notifications` no notification is sent.
- The `wmsReservationService` DI service gains `convertInTransaction` (converts one checkout row in place, taking the order's demand lock that `wms.inventory.reserve` takes) and two `@internal` helpers, `lockOrderDemandInTransaction` and `findReservationsByIds`. `wms.inventory.reserve`, `wms.inventory.release` and the sales-order inventory automation do not change.
- Cancelling an order releases its converted rows like any other order rows.
