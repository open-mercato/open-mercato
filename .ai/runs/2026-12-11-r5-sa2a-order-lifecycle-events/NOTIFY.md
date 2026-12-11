# Notify — 2026-12-11-r5-sa2a-order-lifecycle-events

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-11T11:58:37Z — run started
- Brief: step SA2a of the eComm Release 5 re-landing — persistent sales order lifecycle events on undo, delete, payment/shipment status writes, plus new `sales.order.revived`.
- External skill URLs: none
- Decision: `isCancelledOrderStatus` is added to `packages/shared/src/lib/sales/orderStatus.ts` by this run (no open PR adds it; `gh pr list --search isCancelledOrderStatus` checked).
- Decision: all Steps `inline` — they share the transition-helper design and the undo/lock context of `commands/documents.ts`.
