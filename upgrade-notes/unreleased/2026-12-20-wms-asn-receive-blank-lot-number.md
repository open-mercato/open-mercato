---
spec: .ai/specs/2026-04-15-wms-phase-2-inbound-putaway.md
---

## WMS ASN receipts with a blank lot number clear the line lot

No database migration.

- `POST /api/wms/asns/:id/receive` and `POST /api/wms/scan/receive` now clear the receiving line's lot number when the receipt sends `lotNumber: ""` (or only whitespace). Before, the line silently kept its previous lot, even though a QC-passed receipt booked the stock without a lot.
- Leave `lotNumber` out of the request to keep the stored lot. The backend receive dialog already omits it when its lot field is empty, so only API and scanner clients change.
- Once a blank receipt has cleared the line lot, a later QC-pass receipt that omits `lotNumber` books the stock without a lot instead of inheriting the old one.
- Lines received earlier are not changed.
