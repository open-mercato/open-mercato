---
pr: 14380
spec: .ai/specs/2026-06-13-wms-ledger-integrity.md
---

## WMS stock precision and same-bin transfers (#14380)

The original receive, reservation create and release, adjust, move and cycle count schemas remain available until at least 0.14.0. For command and REST input validation, use their `WriteSchema` counterparts in `wms/data/validators` (for example, `inventoryMoveWriteSchema`). The location capacity, reorder point and safety stock parsers retain their existing finite-number behavior.

Send quantities with up to four decimal places. Legacy writes round half away from zero at the database scale before checking availability, calculating replay identity or changing balances. For example, a transfer of `0.00005` moves `0.0001` on both sides. A nonzero quantity that would round to zero, a missing or blank count, or a value outside the column range fails validation. Send an explicit `0` to count an empty bin. For exact validation before submission, use `inventoryQuantitySchema`, `inventoryCycleCountExactSchema`, `inventoryAdjustExactSchema` or `inventoryMoveExactSchema`.

Legacy same-bin moves retain their movement ID and leave stock unchanged. Set `requireDistinctLocations: true` to reject them, as the move dialog and putaway workflow do. No database migration or backfill is required.
