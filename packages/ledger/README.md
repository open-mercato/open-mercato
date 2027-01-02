# `@open-mercato/ledger`

Financial accounting and General Ledger package for Open Mercato.

## Included Modules

- `ledger` — Chart of accounts (with default Polish CoA import), fiscal periods, double-entry journal entries, account balances, trial balance reporting, account-create `Idempotency-Key` protocol, and base-currency posting fence.
- `ledger_invoices` — Organization-scoped sales invoice GL posting settings (receivable, output VAT, rounding accounts, and `postingEnabled` toggle). Formerly `sales_invoices_gl_posting`; the legacy id, routes and feature ids are deprecated bridges until 0.13.0.
- `ledger_dimensions` — Multi-dimensional analytical tagging for posted journal entry lines. Formerly `journal_entry_line_dimensions`; the legacy id and command id are deprecated bridges until 0.13.0. The `journal_entry_line_dimensions` table keeps its name.
- `ledger_posting_rules` — Per-organization posting configuration: cost centres (tagged on journal entry lines through `ledger_dimensions`), default account rules and the clearing/unallocated-cost settings. Configuration only; no posting is generated from the rules yet.

### Invoice posting availability

The invoice settings page saves an organization's account choices and posting preference. It does not post invoices. When the manual posting workflow ships, verify a finalized invoice by checking its posting link and confirming that the linked journal entry has equal debit and credit totals. Retrying the same invoice must leave a single link to the same entry.

## Usage

Install the package and enable the desired modules in `src/modules.ts`:

```ts
export const enabledModules = [
  { id: 'currencies', from: '@open-mercato/core' },
  { id: 'ledger', from: '@open-mercato/ledger' },
  { id: 'ledger_invoices', from: '@open-mercato/ledger' },
  { id: 'ledger_dimensions', from: '@open-mercato/ledger' },
  { id: 'ledger_posting_rules', from: '@open-mercato/ledger' },
]
```
