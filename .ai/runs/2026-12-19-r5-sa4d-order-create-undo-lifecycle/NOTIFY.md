# Notify — 2026-12-19-r5-sa4d-order-create-undo-lifecycle

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-19T15:40:00Z — run started
- Brief: SA4d — create/convert undo emits sales.order.deleted and clears the index; create redo emits sales.order.revived; plus #13306, #13307, #13308 (owner addendum).
- External skill URLs: none
- Prerequisites on origin/main 48868b828d: SA2a emitOrderDeletedEvent (one call, deleteOrderCommand L8430); #12644 restoredFromDeletion (undoOrderGraph only); SA4b markDocumentCreationKeysRemoved in create undo, readDocumentCreateReplay in redo; SA4c applyOrderStatusTransitionState / notifyStaffOfCreatedOrder; consumer subscribers present. No atomicReplay in sales/commands/documents.ts.
- No PR fixing #13306/#13307/#13308 found (gh pr list search, 2026-12-19).
