---
pr: 11441
---

## WMS cycle count replay identity (#11344)

No database migration. `POST /api/wms/inventory/cycle-count` now identifies a count by `referenceId` + bucket (warehouse, location, variant, lot, serial) + `countedQuantity` instead of by the computed adjustment delta.

- **Behavior change for API clients:** Repeating the same request returns the original `movementId` and `adjustmentDelta` without touching stock, even after other movements, and also when retried with `autoAdjust: false` (previously `422 auto_adjust_required`). A different `countedQuantity` under the same `referenceId` is a new count. Clients that reuse one `referenceId` for repeated counts of a bucket with the same number now get the earlier result; send a new `referenceId` per count.
- **Zero-delta counts:** A count that matches on-hand now writes a zero-quantity `cycle_count` movement under the request key so a retry has a receipt to replay; previously nothing was written.
- **Upgrade window:** A retry of a count first sent before the upgrade still replays safely: the lookup also matches the legacy `movement|...` movement by its reference and bucket columns. Stored idempotency keys are not rewritten.
