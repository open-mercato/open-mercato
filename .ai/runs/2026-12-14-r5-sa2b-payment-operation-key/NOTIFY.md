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

## 2026-12-14T19:10:41Z — delegation, review fixes and final gate
- Delegated an independent code review to a subagent (read-only, `om-code-review` checklist), then a re-review of the fix commit.
- Review fix `97497ab31e`: order-graph restore read outside the identity map (blocker); currency 400 after `currency_mismatch`, transient lookups rethrown; moved keyed payment → 409 conflict and relink fallback; `operationKey` nullish.
- Run interrupted by the session usage limit, resumed on coordinator instruction; the Playwright run had completed (3/3).
- Final gate: green except 3 `pl_PL`-locale tests in staff and warranty_claims (outside this diff); `yarn test` replaced by the package-scoped core run per coordinator.
- Declined nit: a `retired_payment_id` column to re-link a key reused across orders after a move (not reachable by checkout keys; not in the spec).
