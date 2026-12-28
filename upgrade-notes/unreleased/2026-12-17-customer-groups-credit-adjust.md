---
pr: 12952
---

## Customer groups: manual credit adjustments (#12952)

New staff route `POST /api/customer_groups/customer-groups/credit-accounts/:id/adjust` appends a signed manual adjustment to a credit account's ledger. It runs the new audited, undoable command `customer_groups.credit.adjust`:

- Body: `{ amount: MoneyInput, note: string, idempotencyKey?: string }`. The amount is a decimal string in the account's currency at its precision and is never zero; otherwise the route answers `400 invalid_amount`. A request repeated with the same `idempotencyKey` returns the original entry; the same key with another amount, or on another account, answers `409 idempotency_key_mismatch`.
- The answer is `200 { entry }` with `amount` and `balanceAfter` as `MoneyInput`, plus the `x-om-operation` header. Undo from the audit log appends the inverse entry and never deletes one; redo posts a new entry.
- Access requires `customer_groups.credit.adjust` (added in #12743). `superadmin` and `admin` hold it through `customer_groups.*`; the default `employee` role does not.
- Exposure may go below zero after an adjustment; `available` then exceeds the credit limit.

Payments are not settled automatically. Without an integration that calls `settleCredit`, an operator records a received payment as a negative adjustment on the customer's credit account.

Adjustment undo and redo also require the current `customer_groups.credit.adjust` grant in the logged account scope; audit replay privileges alone do not grant financial adjustment authority.
