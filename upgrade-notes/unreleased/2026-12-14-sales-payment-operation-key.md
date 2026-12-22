---
pr: 12584
spec: .ai/specs/2026-03-19-checkout-simple-checkout.md
---

## Sales: opt-in `operationKey` makes `sales.payments.create` idempotent per order (#12584)

**Additive.** `sales.payments.create` and `POST /api/sales/payments` accept an optional `operationKey` (trimmed, 1–191 characters; `null` means no key) on create only. Checkout (Release 5 step CH5a) will send `checkout:<transactionId>:payment`; nothing sends it yet.

- **Without a key nothing changes:** the same checks, errors, events, notification, audit entry and undo as before, and `paymentReference` stays optional and repeatable on one order (staff and importers still record two payments that share a reference).
- **With a key** the command records at most one payment per `(order, operationKey)`:
  - the same key with an equal amount (decimal equality) and the same currency answers `201` with the recorded payment's `id`, `duplicate: true` and `orderTotals: null`, and writes, emits, notifies and logs nothing;
  - a different amount or currency answers `409` `{ error, code: "payment_operation_key_conflict" }`;
  - a key whose payment was undone or deleted answers `409` `{ error, code: "payment_operation_key_retired" }` and creates nothing;
  - a new keyed payment in a currency that is not an active currency of the organization answers `400` `{ error, code: "payment_operation_key_currency_unresolved" }` before anything is written (after the existing currency-mismatch check); a failed currency lookup is an error a retry can clear, never this 400;
  - a keyed payment moved to another order with `sales.payments.update` keeps its key there, so a create on that order with the same key answers `409 payment_operation_key_conflict`.
  These answers reach only callers that send a key.
- **Keys are reserved for life.** Undo of a keyed create, `sales.payments.delete`, `sales.orders.delete`, the order-graph undo and the convert-to-order undo clear the ledger's `payment_id`; redo and the undo of a delete restore the payment under its original id and key and set it back. A retired key is never reused. `sales.payments.update` never changes a key (`paymentUpdateSchema` drops `operationKey`).
- **Response (additive):** the create response may carry `duplicate: true`; the command result type gains `duplicate?: boolean`.
- **Schema (additive):** `sales_payments.operation_key text null` with the partial unique index `sales_payments_order_operation_key_unique` on `(order_id, operation_key) where operation_key is not null` (built `CONCURRENTLY`), and the new never-deleted ledger `sales_payment_operation_keys` (`id`, `tenant_id`, `organization_id`, `order_id`, `operation_key`, `payment_id` null, immutable `original_payment_id` uuid unique, the amount as `MoneyColumns` `amount_amount` / `amount_currency_code` / `amount_currency_decimal_places`, `created_at`, `updated_at`), unique on `(order_id, operation_key)`, with no foreign keys. Every existing payment has a null key, so the migration needs no data migration or backfill and cannot fail on legacy repeated references. The ledger is exempt from privacy export/erase (no buyer data).

The ledger retains `original_payment_id` when a payment is moved or removed. Undo and redo reconnect only that original ledger row, even when several orders use the same operation key; another order’s retired key stays retired.
