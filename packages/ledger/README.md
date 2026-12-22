# `@open-mercato/ledger`

Financial accounting and General Ledger package for Open Mercato.

## Included Modules

- `ledger` — Chart of accounts (with default Polish CoA import), fiscal periods, double-entry journal entries, account balances, trial balance reporting, account-create `Idempotency-Key` protocol, and base-currency posting fence.
- `sales_invoices_gl_posting` — Organization-scoped sales invoice GL posting settings (receivable, output VAT, rounding accounts, and `postingEnabled` toggle).
- `journal_entry_line_dimensions` — Multi-dimensional analytical tagging for posted journal entry lines.

## Usage

Install the package and enable the desired modules in `src/modules.ts`:

```ts
export const enabledModules = [
  { id: 'currencies', from: '@open-mercato/core' },
  { id: 'ledger', from: '@open-mercato/ledger' },
  { id: 'sales_invoices_gl_posting', from: '@open-mercato/ledger' },
  { id: 'journal_entry_line_dimensions', from: '@open-mercato/ledger' },
]
```
