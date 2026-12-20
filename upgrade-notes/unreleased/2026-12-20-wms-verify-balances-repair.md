---
spec: .ai/specs/2026-06-13-wms-ledger-integrity.md
---

## WMS: `verify-balances` keeps concurrent stock changes and reports buckets without a balance row

No database migration or configuration changes are required. Balances overwritten by an earlier `--repair` are not fixed automatically; run `verify-balances` again to find them.

- `mercato wms verify-balances` reads balances, movements and reservations from one snapshot. `--repair` locks each balance row in its own transaction and skips rows whose quantities changed since the scan, so stock changes made while it runs are kept. If a repair fails partway through, the rows before the failure stay repaired; run the command again to continue.
- Buckets where the movement ledger shows on-hand stock but no live balance row exists are now reported. `--repair` leaves them for manual review.
- `BalanceDriftRow.balanceId` (`@open-mercato/core/modules/wms/lib/inventoryReconciliation`) is now `string | null`; `null` marks such a bucket. `verifyBalances` always reads from its own snapshot transaction on a separate connection, even when called inside one, and leaves the caller's loaded entities untouched. `repairBalanceDrift` opens one transaction per row; call it with a plain entity manager, because inside an outer transaction its row locks are held until that transaction commits. Only code that calls these helpers directly is affected.
