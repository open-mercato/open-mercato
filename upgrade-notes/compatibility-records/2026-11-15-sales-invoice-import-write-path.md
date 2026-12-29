---
kind: compatibility-record
---

## Sales Invoice Import Write Path (2026-11-15)

[#7336](https://github.com/open-mercato/open-mercato/issues/7336) lets `sales.invoices.create` / `sales.invoices.update` and `POST`/`PUT /api/sales/invoices` store custom fields, negative amounts and a full line replacement in one transaction.

|Surface|Change|Classification|
|---|---|---|
|API routes (§7): `/api/sales/invoices`|New optional request fields (`customFields`, `replaceLines`), negative line and header amounts, `cf_<key>` values on `GET`|✓ ADDITIVE|
|API routes (§7): `/api/sales/invoices`|Missing or out-of-scope invoice 404 instead of 500 (redo: 404 instead of 400); unstorable custom fields 500; incomplete `replaceLines: true` 400; `replaceLines` while a payment allocation references the invoice 409; unknown `orderLineId` 400|STABLE behaviour change|
|Commands (§3): invoice create/update undo|Stale undo answers 409 instead of overwriting or unlinking|STABLE behaviour change|
|Event IDs, database schema, ACL features|No change|✓ n/a|

No step waived. **Migration:** see [the upgrade note](../unreleased/2026-11-15-sales-invoice-write-path.md) and the [spec](../../.ai/specs/2026-11-06-sales-invoice-import-write-path.md#migration--backward-compatibility).
