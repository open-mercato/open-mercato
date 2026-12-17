---
pr: 13011
---

## WMS reserve: same-size top-ups and a demand cap (#13011, supersedes #11084)

No database migration.

- **`wms.inventory.reserve` and `POST /api/wms/inventory/reserve`** accept two new optional fields. `priorReservationCount` becomes part of the idempotency key, so a same-size top-up in the same warehouse creates a new reservation instead of replaying the old one. `requiredQuantity` is the source's total demand for the variant; the call reserves at most what active reservations still leave open.
- **Response change:** `reservationId` can now be `null`, with empty `allocatedBuckets`, when `requiredQuantity` is sent and the demand is already covered. Requests without `requiredQuantity` still get an id.
- **TypeScript:** `reservationId` and `reservationEntity` on `ReserveInTransactionResult` are now nullable. Code that calls `wmsReservationService.reserveInTransaction` directly must handle `null`.
- Automatic sales order reservations send both fields.
