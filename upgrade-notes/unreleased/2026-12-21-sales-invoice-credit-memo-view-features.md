---
pr: 13665
spec: .ai/specs/2026-12-21-sales-invoices-credit-memos-backend-ui.md
---

## Read-only invoice and credit memo features (#13665)

`sales` adds `sales.invoices.view` and `sales.credit_memos.view`. The reads
below now declare them. Existing custom roles, user ACLs and API keys can keep
using their stored `sales.invoices.manage` and `sales.credit_memos.manage`
grants for these reads. This deprecated bridge covers the 0.12.x line
(`earliest-removal=0.13.0`). Before 0.13.0, grant the view feature to every
principal that should read invoices or credit memos.

| Read surface | Legacy grant accepted | Declared grant to migrate to |
| --- | --- | --- |
| `GET /api/sales/invoices` | `sales.invoices.manage` | `sales.invoices.view` |
| `GET /api/sales/credit-memos` | `sales.credit_memos.manage` | `sales.credit_memos.view` |
| `GET /api/sales/notes` for invoice notes | `sales.invoices.manage` | `sales.invoices.view` |
| `GET /api/sales/notes` for credit memo notes | `sales.credit_memos.manage` | `sales.credit_memos.view` |

The default `employee` role gets both view features. Existing tenants pick
them up with `yarn mercato auth sync-role-acls`; `admin` already holds
`sales.*`. Writes still require the manage features, and each manage feature
now depends on its view feature in the role editor.

Custom fields, search results and attachments on invoice and credit memo notes
still require the manage features.

Search results for invoices, credit memos, their lines and their notes now open
the invoice or credit memo page instead of the order.
