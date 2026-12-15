---
pr: 12308
spec: .ai/specs/2026-08-14-availability-contract.md
---

## WMS reservations: a raced reserve insert replays the winning row (#12308)

`wms.inventory.reserve` (and `POST /api/wms/inventory/reserve`) now writes its
balance changes and the reservation row in a savepoint. When the insert loses
the active idempotency key to another writer that committed the same key after
the idempotency pre-check, only the savepoint rolls back and the call returns
the winning reservation with `idempotentReplay: true` and no balance change.
Before, such a call failed with a database error. No request that succeeded
before changes its answer.

`wmsReservationService.releaseInTransaction` on a reservation that is no longer
`active` is now a no-op: it writes nothing and returns the row with the new
field `alreadyReleased: true` (`false` on a real release).
`ReleaseInTransactionResult` gains optional `alreadyReleased?: boolean`; existing
hand-built results and alternative service implementations remain compatible. The
built-in service always returns an explicit boolean. The `wms.inventory.release` command and
`POST /api/wms/inventory/release` are unchanged: a repeated release still
answers `409 invalid_reservation_state` and emits no event, side effect or
audit row.

See the [availability contract spec](../../.ai/specs/2026-08-14-availability-contract.md), §13 W1b and §15.
