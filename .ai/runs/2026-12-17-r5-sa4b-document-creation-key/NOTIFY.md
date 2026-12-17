# Notify — 2026-12-17-r5-sa4b-document-creation-key

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T12:05:00Z — run started
- Brief: step SA4b — opt-in `creationKey` makes `sales.orders.create` and `sales.quotes.create` idempotent, reserved for life by the never-deleted `sales_document_creation_keys` ledger; retire command and `findDocumentByCreationKey` (wave-5 pack §7).
- External skill URLs: none
- Prerequisites on main verified: `SalesPaymentOperationKey`, `retireOrderPaymentOperationKeys`, the ledger in privacy.ts and tableInventory.generated.ts, `loadSalesLookupDocument`, `salesDocumentLookupService` in di.ts, `isUniqueViolation`, `withAtomicFlush`, `reportTelemetryError`, `sales` in core's `test:pg-integration` regex. `git grep creationKey|creation_key origin/main -- packages`: nothing.
- No step audit `.ai/analysis/pre-implement-r5-sa4b.md` exists.
