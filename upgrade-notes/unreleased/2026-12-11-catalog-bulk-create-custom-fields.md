---
pr: 12376
---

## Catalog bulk-create keeps custom-field values (#12376)

**Behavior fix (`catalog`).** `POST /api/catalog/products/bulk-create` and `POST /api/catalog/categories/bulk-create` now store the custom-field values sent on each row (`cf_<key>`, `cf:<key>`, `customFields` or `customValues`), the same way the single-row create routes do. Before, the row schemas stripped those keys, so the products and categories were created without the values and the job reported success.

**Action:** none for most callers. A row whose custom-field values fail validation (unknown key, wrong type, a failed validation rule) is now reported in the job's `failedItems` with code `command_failed`, as the single-row create command would fail. Clients that relied on bulk-create ignoring custom fields should stop sending them.
