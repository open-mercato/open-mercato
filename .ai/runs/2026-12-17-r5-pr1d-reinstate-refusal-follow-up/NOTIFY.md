# Notify — 2026-12-17-r5-pr1d-reinstate-refusal-follow-up

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T09:46:13Z — run started
- Brief: step PR1d of the eComm Release 5 re-landing plan — RL-20 (fence supersedes only a gone or not-live order), RL-21 (one notification group per order), spec text after #12644, `promotion_usages (order_id)` index (RL-32).
- External skill URLs: none
- Owner answers recorded in plan §7.3 (2026-12-17): RL-20, RL-21 as encoded; RL-32 index in; `priority-high`. Tracking issue #12949.
- Prerequisites verified on `origin/main` 146e75f63f: PR1c markers in `order-confirmed-usage-reinstate.ts`, the outcome group key, the PG case "the refusal rolls back when the order status changed before the cancel could commit"; `restoredFromDeletion` in `sales/lib/orderLifecycleEvents.ts` and passed by `undoOrderGraph`; in `updateOrderCommand` the fence runs after `lockOrderForTotalsWrite` and before `assertRecurringOrderStatusAllowed` / `assertOrderCanBeCancelled`.

## 2026-12-17T11:54:17Z — draft PR opened and claimed
- PR #12951 (draft), atomic lock `refs/om-locks/pr-12951` (SHA 4c49cacae0f7c567087fbb90ea868a7ffd6b36d4), claim comment 7801925642.

## 2026-12-17T11:54:17Z — decision: compat snapshot copy (Step 3.2)
- The final gate's `yarn test` failed `packages/core/src/__tests__/moved-ecommerce-modules-compat.test.ts`: the core compat copy of the promotions snapshot must stay byte-identical. Added Step 3.2 (copy only; no compat shim for the new migration, as for the other moved modules' post-move migrations).

## 2026-12-17T11:54:17Z — final gate
- All card gate commands pass; `validation.commands` pass except pre-existing / environmental failures listed in `final-gate-checks.md` (bc-guard CPU cap, Polish-locale decimal tests, bwrap harness tests, promotions P95 timing under load). `build:app` passed on the 16 GB retry. Playwright TC-PROM-092/093 left to CI (no ephemeral env).

## 2026-12-17T11:56:30Z — review pass
- `om-auto-review-pr 12951 --autofix` (inherited lock): no blocker, no major; one nit fixed as `4.1-review-fix`. Posted as a COMMENT review (self-authored PR cannot be approved); PR stays in `review`. Manual-QA instructions posted.

## 2026-12-17T11:56:30Z — run end
- PR https://github.com/open-mercato/open-mercato/pull/12951 flipped to ready; labels review, bug, needs-qa, priority-high, risk-high. Lock released after this commit.
