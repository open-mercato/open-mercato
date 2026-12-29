---
pr: 13011
---

## WMS reserve: same-size top-ups and a demand cap (#13011, supersedes #11084)

No database migration.

- **`wms.inventory.reserve` and `POST /api/wms/inventory/reserve`** accept two new optional fields. `priorReservationCount` becomes part of the idempotency key, so a same-size top-up in the same warehouse creates a new reservation instead of replaying the old one. `requiredQuantity` is the source's total demand for the variant; the call reserves at most what active reservations still leave open.
- Successful reservations and idempotent replays still return a UUID. If other reservations already cover `requiredQuantity`, the command and route return HTTP 409 with `reservation_demand_already_covered`. Automatic sales order top-ups treat this as fulfilled demand.
- `reserveInTransaction` keeps its existing result type and raises the same conflict. Callers that prefer a no-op can use `reserveIfNeededInTransaction`, which returns `null` for covered demand.
