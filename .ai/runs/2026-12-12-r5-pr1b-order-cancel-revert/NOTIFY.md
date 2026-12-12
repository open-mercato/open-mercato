# Notify — 2026-12-12-r5-pr1b-order-cancel-revert

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-12T12:26:17Z — run started
- Brief: step PR1b of the eComm Release 5 re-landing plan — revert promotion and code usage when an order is cancelled or deleted.
- External skill URLs: none

## 2026-12-12T12:26:17Z — decision: SA2a already on main
- #12307 merged 2026-12-11: `isCancelledOrderStatus` imported from `@open-mercato/shared/lib/sales/orderStatus` (no copy); `sales.order.cancelled`/`.deleted` are persistent with trusted scope, so the delete subscriber is live and the "until SA2a" caveats of the prompt no longer apply (coordinator confirmed).

## 2026-12-12T13:01:48Z — checkpoint 1 (Steps 1.1–2.2)
- Codegen, promotions typecheck, promotions unit suite, real-Postgres suite (12 tests) and TC-PROM-091 all green. Details: checkpoint-1-checks.md.
- Skipped UI pass: no UI change in this run.
