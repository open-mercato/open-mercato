---
spec: .ai/specs/2026-10-22-crm-deal-line-items.md
---

## CRM deal line items (#7700)

Run `yarn db:migrate` to create `customer_deal_line_items` and `customer_deal_line_create_receipts`, add the value mode and calculated total to `customer_deals`, and install the encryption maps. Existing deals keep their value and start in `manual` mode.

Deals can now take their value from their lines. For API clients this means:

- `valueAmount` of a deal in `line_items` mode can have up to four decimal places. Round it for display if you need two.
- Sending `valueAmount` without `valueMode` switches the deal to `manual`, so existing integrations keep working. Leave `valueAmount` out of an update to keep the calculated value.
- Sending `valueAmount` together with `valueMode: "line_items"` returns HTTP 400.
- `valueCurrency` cannot change while the deal has lines. The update returns HTTP 400 with code `DEAL_LINES_CURRENCY_MISMATCH`.

Deal responses add `valueMode` and `calculatedValue`. Edit lines through `/api/customers/deal-line-items`.

To roll back, keep both tables and the new columns. Earlier releases read the deal value from the same column, but they cannot physically delete a deal that has lines.
