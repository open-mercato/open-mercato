# Notify — 2026-12-17-r5-pr1d-reinstate-refusal-follow-up

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T09:46:13Z — run started
- Brief: step PR1d of the eComm Release 5 re-landing plan — RL-20 (fence supersedes only a gone or not-live order), RL-21 (one notification group per order), spec text after #12644, `promotion_usages (order_id)` index (RL-32).
- External skill URLs: none
- Owner answers recorded in plan §7.3 (2026-12-17): RL-20, RL-21 as encoded; RL-32 index in; `priority-high`. Tracking issue #12949.
- Prerequisites verified on `origin/main` 146e75f63f: PR1c markers in `order-confirmed-usage-reinstate.ts`, the outcome group key, the PG case "the refusal rolls back when the order status changed before the cancel could commit"; `restoredFromDeletion` in `sales/lib/orderLifecycleEvents.ts` and passed by `undoOrderGraph`; in `updateOrderCommand` the fence runs after `lockOrderForTotalsWrite` and before `assertRecurringOrderStatusAllowed` / `assertOrderCanBeCancelled`.
