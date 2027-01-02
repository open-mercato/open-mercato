---
spec: .ai/specs/2026-04-15-wms-phase-1-core-inventory.md
---

## WMS: a deactivated warehouse no longer accepts new stock

No database migration.

- **Behaviour change.** When a warehouse has `isActive: false`, `POST /api/wms/inventory/receive`, `/api/wms/asns/{id}/receive` (QC pass), `/api/wms/scan/receive`, a positive `/api/wms/inventory/adjust` and a `/api/wms/inventory/cycle-count` that raises on-hand now return `422` with `error: inactive_warehouse` instead of posting the movement. Inventory CSV import validation marks such rows as errors with the same code, and apply fails them.
- Moves within the warehouse, negative adjustments, lower counts and retries of movements posted before the deactivation keep working, so remaining stock can still be drained. Existing stock is not changed.
- Reactivate the warehouse or receive into another one.
