---
pr: 12644
---

## WMS: lots holding stock can no longer be deleted (#12644)

No database migration.

- **Behaviour change.** `DELETE /api/wms/lots` (command `wms.lots.delete`) now returns `409` with `code: lot_has_stock` while any live balance of the lot has stock on hand, reserved or allocated, the same rule warehouses and locations already follow. Release reservations and allocations, then move or adjust the stock to zero before deleting the lot.
- **Behaviour change.** Receive, adjust, move (including putaway completion) and cycle count now reject a deleted lot with `404`, as well as a lot from another organization or tenant.
- **Action for lots deleted earlier while they still held stock.** That stock can no longer be adjusted, moved or counted. Undo the lot deletion from the audit log to restore the lot, bring its stock to zero, then delete it again.
