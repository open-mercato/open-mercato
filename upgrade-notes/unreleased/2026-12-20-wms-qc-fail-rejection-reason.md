---
spec: .ai/specs/2026-04-15-wms-phase-2-inbound-putaway.md
---

## WMS QC-failed ASN receipts require a rejection reason

No database migration.

- `POST /api/wms/asns/:id/receive` and `POST /api/wms/scan/receive` now return 400 `Validation failed` (detail path `rejectionReason`, message `rejection_reason_required`) when `qcStatus` is `failed` and `rejectionReason` is missing or blank. The backend receive dialog already required a reason, so only API, scanner and integration clients change.
- Send a non-blank `rejectionReason` with every QC-fail receipt. This includes a retry that reuses the `idempotencyKey` of an earlier reason-less attempt, and a later QC-fail receipt on a line that already stores a reason.
- QC-failed lines saved earlier without a reason are not changed.
