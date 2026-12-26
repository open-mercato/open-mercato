---
spec: .ai/specs/2026-04-15-wms-phase-1-core-inventory.md
---

## WMS: a lot's variant can no longer change once stock was recorded against it

No database migration.

- **Behaviour change.** `PUT /api/wms/lots` (command `wms.lots.update`) and the undo of a lot update now return `409` with `code: lot_variant_in_use` when `catalogVariantId` changes on a lot that any non-deleted inventory balance, reservation or movement references. Before, the change was accepted and left those rows on the old variant. Other lot fields stay editable, and a lot nothing references can still change variant.
- **Action.** Scripts that move a used lot to another variant should create a lot for the right variant instead. Lots moved earlier are not repaired.
