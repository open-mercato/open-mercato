# Notify — 2026-12-16-r5-sa4a-sales-document-lookup-service

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-16T08:55:00Z — run started
- Brief: step SA4a — read-only DI service `salesDocumentLookupService` in `sales` (status entry ids, documents by external reference, payment by operation key), D-R5-CH5.
- External skill URLs: none
- Prerequisites on main verified: `SalesPaymentOperationKey.originalPaymentId`, `findPaymentOperationKey`, `operationKey` trimmed on `paymentCreateSchema`, `externalReference` + hash indexes on orders and quotes, `resolveStatusEntryIdByValue`, `SALES_DOCUMENT_AMOUNT_FIELDS`, `sales` in core's `test:pg-integration` regex. No existing `salesDocumentLookupService`.
- Step audit `.ai/analysis/pre-implement-r5-sa4a.md`: absent.

## 2026-12-16T08:55:00Z — decision
- Owner decisions applied per the part file's recommendations (owner may override): `findPaymentByOperationKey` returns the spec shape `{ paymentId, state }`; document totals are decimal strings plus `currencyCode`.
