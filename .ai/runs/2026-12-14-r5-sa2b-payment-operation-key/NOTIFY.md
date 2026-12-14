# Notify — 2026-12-14-r5-sa2b-payment-operation-key

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-14T17:13:48Z — run started
- Brief: step SA2b — opt-in `operationKey` makes `sales.payments.create` idempotent per order, reserved for life by a never-deleted ledger (wave-3 pack §4).
- External skill URLs: none
- Prerequisites on main verified: SA2a (`emitOrderLifecycleEventsForTransition` in payments.ts, `sales.order.revived`), `lockOrdersForPaymentProjection`, `restorePaymentSnapshot`, `isUniqueViolation`, `MoneyColumns`, `sales` in core's `test:pg-integration` regex.
- Overlapping open PRs: #11914, #11674, #11588 (all open, unmerged at start).

## 2026-12-14T17:20:00Z — decision
- Ledger amount stored as `MoneyColumns` (prefix `amount_`), currency resolved before the transaction for keyed creates only; an unresolvable currency on a keyed fresh create answers `400 payment_operation_key_currency_unresolved` (a third i18n key, not in the pack).

## 2026-12-14T17:41:22Z — checkpoint 1 (steps 1.1..2.1)
- Sales unit suites, the two new real-PG suites, core tsc, generate, db:generate comparison, i18n and money checks all green.
- Decision: `loadPaymentSnapshot` emits `operationKey` only for keyed payments (keeps pre-change audit snapshots comparable in the order-graph undo staleness check).
- Decision: the migration builds the sales_payments index CONCURRENTLY (`isTransactional() => false`), like the earlier sales index migrations.
