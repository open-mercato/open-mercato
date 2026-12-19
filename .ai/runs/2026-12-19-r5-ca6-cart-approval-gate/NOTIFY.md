# Notify — 2026-12-19-r5-ca6-cart-approval-gate

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-19T18:15:00Z — run started
- Brief: Step CA6 of the eComm Release 5 re-landing plan — purchase-approval gate in cart.lock and live requiresApproval (wave-7 pack section 4).
- External skill URLs: none
- Decision: D-CA6-1 = A (RL-61, owner 2026-12-19); spec rev 10.18 (CA8 #13312 holds 10.17); merge after #13312.

## 2026-12-19T18:21:35Z — checkpoint 1
- Steps 1.1–1.5 done (spec rev 10.18, approvalGate.ts, totals-phase recompute, lock gate, optionalRequires). Cart unit suite green, typecheck green.
- Decision: hand-built unit containers in merge/lines/cart/promotions/lock/reprice/perf tests return `undefined` for `customerGroupsService` (one line each), since `tryResolve` propagates plain errors by contract.
