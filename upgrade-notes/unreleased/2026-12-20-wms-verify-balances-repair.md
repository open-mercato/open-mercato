---
spec: .ai/specs/2026-06-13-wms-ledger-integrity.md
---

## WMS: `verify-balances` keeps concurrent stock changes and reports buckets without a balance row

No database migration or configuration changes are required, and no stored data needs repairing.

- `mercato wms verify-balances` reads balances, movements and reservations from one snapshot. `--repair` locks each balance row in its own transaction and skips rows whose quantities changed since the scan, so stock changes made while it runs are kept. If a repair fails partway through, the rows before the failure stay repaired; run the command again to continue.
- Buckets where the movement ledger shows on-hand stock but no live balance row exists are now reported. `--repair` leaves them for manual review.
- `BalanceDriftRow.balanceId` (`@open-mercato/core/modules/wms/lib/inventoryReconciliation`) is now `string | null`; `null` marks such a bucket. `verifyBalances` opens its own snapshot transaction and `repairBalanceDrift` opens one transaction per row, so call both with a plain entity manager instead of wrapping them in a transaction. Only code that calls these helpers directly is affected.
