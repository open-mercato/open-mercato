# Notify — 2026-12-11-r5-sa2a-order-lifecycle-events

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-11T11:58:37Z — run started
- Brief: step SA2a of the eComm Release 5 re-landing — persistent sales order lifecycle events on undo, delete, payment/shipment status writes, plus new `sales.order.revived`.
- External skill URLs: none
- Decision: `isCancelledOrderStatus` is added to `packages/shared/src/lib/sales/orderStatus.ts` by this run (no open PR adds it; `gh pr list --search isCancelledOrderStatus` checked).
- Decision: all Steps `inline` — they share the transition-helper design and the undo/lock context of `commands/documents.ts`.

## 2026-12-11T12:21:58Z — checkpoint 1
- Steps 1.1–1.5 (plus 2.1, 2.2) verified: sales/wms/workflows/business_rules, webhooks and shared unit suites, core+shared tsc, and the real-Postgres lifecycle suite all pass.
- Decision: production diff is +114/−70, under the ~260 split threshold; payments/shipments stay in this PR.
- Note: a parallel agent shares the session scratchpad and overwrote the first checkpoint logs; reran with private log paths.

## 2026-12-11T14:15:50Z — final gate
- validation.commands (local): all pass except `yarn test`. Its 5 failing turbo tasks are environmental: host locale `pl_PL` (core 3, enterprise 7; both pass under `C.UTF-8`), CPU-time budgets at load ~28 (promotions P95 benchmark, cli module-facts budget), and bwrap network namespaces not permitted (create-mercato-app). None touches this diff.
- TC-WMS-017 passes on a fresh ephemeral environment built from the PR head. Full Playwright suite left to CI.

## 2026-12-11T14:28:05Z — review and run end
- `om-auto-review-pr 12307 --autofix` (independent reviewer subagent delegated for an unanchored read): 4 minors and 1 nit. Fixed in cc08512b92 and 6f2bbbd99c. Finding 1 (unlocked shipment status read) is a false positive: the validator rejects null and the truthy path is locked.
- Re-validated after fixes: core sales+wms jest (341 suites), core tsc, the real-Postgres lifecycle suite.
- Review submitted as a comment (self-authored PR, no self-approval). PR marked ready; lock released. https://github.com/open-mercato/open-mercato/pull/12307
