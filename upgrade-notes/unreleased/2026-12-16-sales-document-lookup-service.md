---
pr: 12742
spec: .ai/specs/2026-03-19-checkout-simple-checkout.md
---

## Sales: new read-only DI service `salesDocumentLookupService` (#12742)

No database migration. **Additive, no action required.**

`sales` registers a new request-scoped DI key, `salesDocumentLookupService`, so other modules (first checkout, Release 5 steps CH4, CH5a and CH5b) read `sales` data through a service instead of querying `sales` tables. Nothing resolves it yet. If your module registers its own service under the name `salesDocumentLookupService`, rename it: the two registrations would collide.

Methods (every call requires `tenantId` and `organizationId` and throws without them; every read is scoped by both):

- `resolveOrderStatusEntryId({ tenantId, organizationId, value })`: the `sales.order_status` entry id for `draft`, `confirmed` or `canceled` (falling back to a `cancelled` entry), or `null`.
- `findOrderByExternalReference(…)` / `findQuoteByExternalReference({ tenantId, organizationId, externalReference })`: the newest live document with that reference as `{ id, number, statusValue, currencyCode, totals, lines: { id, cartLineId }[] }`, or `null`. `totals` are the document's exact amount columns as decimal strings (12 for an order, 6 for a quote).
- `findPaymentByOperationKey({ tenantId, organizationId, orderId, operationKey })`: `{ paymentId, state: 'live' | 'removed' }` from the payment operation-key ledger, or `null` for a key never recorded on that order.

Consumers that depend on `sales` optionally should resolve the key with `tryResolve` and a local structural type rather than importing from `sales`. The exported types are `SalesDocumentLookupService`, `SalesLookupDocument` and `SalesPaymentOperationKeyLookup` in `@open-mercato/core/modules/sales/services/salesDocumentLookupService`. `findPaymentOperationKey` in `sales/lib/paymentOperationKeys.ts` gains an optional third argument (`{ disableIdentityMap }`); existing calls are unchanged.
