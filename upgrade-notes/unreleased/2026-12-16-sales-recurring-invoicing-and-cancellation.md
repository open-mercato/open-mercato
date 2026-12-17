---
spec: .ai/specs/2026-10-21-sales-recurring-orders.md
---

## Recurring orders issue their invoices and can be cancelled

Migration `Migration20261216120000_sales_recurring_invoicing` is additive: indexes on `sales_recurring_periods.invoice_id` and `credit_memo_id`, and `sales_settings.recurring_cancel_settlement text not null default 'keep'`.

**New surfaces (additive, frozen once released):**

- Queue `sales-recurring-invoicing`, worker `sales:recurring-invoicing` (concurrency 1). One system-scope schedule (`3f6c2a71-9d4e-5b8a-a1c3-7e5d9f0b2c48`, hourly, `sourceModule: 'sales'`) is registered from `seedDefaults` and on every `mercato queue worker --all` start through the new `sales/runtime.ts`. `sales` declares `optionalRequires: ['scheduler']`; without the scheduler, run `mercato sales run-recurring-invoicing [--org <id>] [--tenant <id>] [--order <id>] [--limit <n>]`. `sales/database.ts` runs the sweep in the maintenance database context and each tenant in its own context.
- Events (persistent): `sales.recurring_order.invoice_issued`, `sales.recurring_order.cancelled`, `sales.recurring_order.completed`. Delivery is at least once; subscribers must be idempotent.
- Command `sales.orders.recurrence.cancel` (not undoable) and routes `GET /api/sales/orders/{id}/recurrence`, `POST /api/sales/orders/{id}/recurrence/cancel`, `POST /api/sales/orders/{id}/recurrence/cancel/preview`, `GET`/`PUT /api/sales/settings/recurring`, command `sales.settings.recurring.save`. Cancel and preview require `sales.orders.manage` and `sales.credit_memos.manage`.
- Orders and quotes list: `?recurring=true` lists only documents with a live schedule, `?recurring=false` only documents without one.
- `sales.invoices.create` and `sales.credit_memos.create` join a caller's transaction in the command bus's ambient mode (`transactionalEm` + `transactionLifetime`). Without a caller transaction they behave as before.

**Behaviour changes:**

1. **A credit memo against an invoice now lowers that invoice's `outstandingAmount`.** For an invoice issued by a recurrence, the invoice's paid and outstanding are recomputed. For any other invoice, the memo's gross is subtracted (floored at zero) and the amount actually taken off is stored on the memo as `metadata.appliedToInvoiceOutstanding`; deleting the memo or undoing its creation adds exactly that back, and undoing a delete applies it again. Integrations that set an invoice's outstanding themselves after creating a credit memo should stop doing so.
2. **Documents issued by a recurrence are protected** with `409 recurring_invoice`: `sales.invoices.delete`, undo of `sales.invoices.create`, money changes through `sales.invoices.update` (totals, currency, paid, outstanding — notes, due date and status stay editable), and for settlement credit memos `sales.credit_memos.delete`, undo of `sales.credit_memos.create` and money or link changes through `sales.credit_memos.update`.
3. **Money of a recurring order with issued invoices is derived from them.** Payments without explicit `allocations` are applied to its invoices oldest first (explicit invoice allocations count first; refunds reduce what is applied; an overpayment stays as credit and pays the next invoice). The order's `outstandingAmount` is the sum of its invoices' outstanding, and `paymentOrderTotalResolver.resolveOrderTotal` returns the oldest unpaid invoice's outstanding. Orders without issued periods are unchanged.
4. Invoice and credit memo lines created with `orderLineId` now store the order-line link (it was silently dropped before); the line must belong to the referenced order in the same scope, otherwise `400`.
5. Undoing a credit memo delete restores the soft-deleted row instead of inserting a duplicate.
6. The `recurring_order_use_cancel`, `recurring_order_invoiced` and `recurring_order_invoiced_stop` messages now point to *Cancel recurring order*; their codes are unchanged. The "once Phase 3 ships" note in `2026-12-11-sales-recurring-orders.md` is now in effect.
