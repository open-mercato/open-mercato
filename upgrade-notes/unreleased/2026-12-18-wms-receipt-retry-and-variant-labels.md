---
spec: .ai/specs/2026-04-15-wms-phase-2-inbound-putaway.md
---

## WMS receipt retries and variant labels

WMS variant pickers and labels use `GET /api/wms/catalog-variant-labels`. The `wms.view` permission gives access to variant ID, SKU, name, and active status in the selected organization. Catalog pricing keeps its existing permissions. This upgrade requires no ACL sync.

If an earlier prerelease granted `catalog.products.view` to the seeded WMS supervisor role for this purpose, remove that grant in the role settings. `yarn mercato auth sync-role-acls` only adds grants.

The WMS migration adds a nullable receipt attempt history to `wms_receiving_lines`. ASN and scan receive return the applied quantity and indicate when the supplied attempt ID already committed. Rolling back removes the stored attempt history and preserves existing receipts and their quantities. Reconcile any pending receipt against the stored line before resubmitting after rollback.
