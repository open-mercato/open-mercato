---
spec: .ai/specs/2026-04-15-wms-phase-1-core-inventory.md
---

## WMS: inventory profile changes keep lot and serial tracking while tracked stock remains

No database migration.

- **Behaviour change.** `POST`, `PUT` and `DELETE /api/wms/inventory-profiles` (commands `wms.inventoryProfiles.create`, `.update`, `.delete`), and undoing a profile create, update or delete, now return `409` with `code: inventory_profile_has_tracked_stock` when the change would drop lot or serial tracking from a variant that still holds stock in a lot (or under a serial number). A catalog save that would do the same (turning off "Manage inventory with WMS", unchecking lot or serial tracking, or adding a variant override without it) keeps the profile as it was; the catalog save itself is already committed, and its request reports the failed sync as an error (see #13124). Release reservations and allocations and bring that stock to zero first.
- **Existing data is not repaired.** For a profile already removed over tracked stock, restore it, then zero the stock or merge any untracked balance into its lot.
