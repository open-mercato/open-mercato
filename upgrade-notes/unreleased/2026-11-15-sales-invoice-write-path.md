---
pr: 9641
spec: .ai/specs/2026-11-06-sales-invoice-import-write-path.md
---

## Sales invoice write path for imported invoices (#9641)

Issue [#7336](https://github.com/open-mercato/open-mercato/issues/7336).

`sales.invoices.create` and `sales.invoices.update` (and `POST`/`PUT /api/sales/invoices`) now store custom fields inside the invoice transaction (the commands take a `customFields` object; the routes also fold `customValues`, `cf_<key>` and `cf:<key>` into it), accept negative line amounts and negative `taxTotalAmount`, `subtotalNetAmount` and `grandTotalNetAmount`, and replace every invoice line when the caller sends `replaceLines: true` with a non-empty `lines` and the five summing header totals. `lines` without `replaceLines` is still ignored, so callers that send `lines` without the flag are unaffected.

Behavior changes to check:

- **Custom-field values that cannot be stored now fail the write.** Before, invoice custom fields were dropped and the request answered 2xx. Now a value that cannot be stored (more than 128 keys, a non-numeric value for an integer definition, …) answers 500 and rolls the invoice back. Do not retry it: the same body fails again. Values are still not validated against their definitions first, as on orders.
- **Undo of an invoice update answers 409 when the invoice changed afterwards**, including a custom field edited through another path. It used to overwrite the newer values, rewrite a soft-deleted invoice, or report success without doing anything when the invoice was removed. Redo the correction by hand if you still need it.
- **Undo of an invoice create answers 409** when the invoice changed afterwards, was deleted, or is referenced by a payment allocation, a credit memo or a note (soft-deleted ones included). It used to delete the row and silently unlink those records, hard-delete a soft-deleted invoice, or report success without doing anything when the invoice was gone.
- **`PUT /api/sales/invoices` checks the `x-om-ext-optimistic-lock-expected-updated-at` header again under the invoice row lock.** Two updates sent with the same version used to both pass the route's check, and the later one overwrote the earlier; now the later one answers the same 409 `optimistic_lock_conflict`. Reload the invoice and resend. Requests without the header are not checked.
- `PUT /api/sales/invoices` for a missing or soft-deleted invoice, or one in another organization you may access, answers 404 instead of 500 (`sales.invoices.update` throws `CrudHttpError(404)` instead of MikroORM `NotFoundError`), and redo of an invoice update whose invoice is gone answers 404 instead of 400. An invoice id from another tenant still answers 403.
- `replaceLines: true` now requires a non-empty `lines` and `subtotalNetAmount`, `subtotalGrossAmount`, `taxTotalAmount`, `grandTotalNetAmount` and `grandTotalGrossAmount` (400 otherwise). Before, the key was stripped and the request succeeded without touching the lines; a caller that already sent `replaceLines: true` with complete input now gets its lines replaced. Any other value is still accepted and ignored.
- **`replaceLines: true` answers 409 while a payment allocation references the invoice** (`code: invoice_lines_held_by_payment`), and so does undo of a line replacement. Header-only updates of such an invoice are unaffected. Remove the allocation first, or leave the lines as they are. This holds until #7202 settles how allocations maintain an invoice's paid and outstanding amounts.
- A command-bus undo of an invoice create or update by a caller outside the invoice's organization throws 403 even when the invoice no longer exists; it used to report success without doing anything. The undo route usually refuses such a caller earlier with `400 Undo token not available`; a tenant-level undoer without a selected organization can reach the handler and gets 403.
- A line with a negative amount must send both `totalNetAmount` and `totalGrossAmount`, and cannot combine a net of 0 or less with a positive gross. Such lines were rejected before, so no existing request is affected. For these two totals, and for the five header totals of `replaceLines: true`, `null`, a blank string, a boolean or an array that reads as blank (`[]`, `[null]`) counts as not sent.
- **A line's `orderLineId` is now stored** as the invoice line's order line, on create, `replaceLines` and undo. It used to be accepted and dropped. An `orderLineId` that is not a live order line in the invoice's organization and tenant now answers 400. Omit it, or send an order line from the invoice's organization and tenant. A stored link makes order undo answer 409, also after the invoice is deleted: the delete keeps the invoice's lines. Deleting the order line or its order clears it, after which undo of that invoice's create or update answers 409.
- The parsed output of `invoiceCreateSchema` and `invoiceUpdateSchema` now keeps `customFields` (and `replaceLines` on update). Code that forwards a parsed body, or calls `sales.invoices.create` / `sales.invoices.update` through the command bus with `customFields`, starts storing those custom fields. An incomplete `replaceLines: true` sent straight to the command throws a `ZodError`, not an HTTP 400.

Also new: the audit `changes` of an invoice update include `customFields`, and invoice create and update undo queue search-index side effects.

No migration and no configuration change is needed. `GET /api/sales/invoices` now returns the stored `cf_<key>` values. Clients reading it should accept negative `taxTotalAmount`, `subtotalNetAmount` and `grandTotalNetAmount` on invoices whose writer sent them.

[Implementation specification](../../.ai/specs/2026-11-06-sales-invoice-import-write-path.md), section Migration & Backward Compatibility.
