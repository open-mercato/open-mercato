# Notify — 2026-12-12-r5-ca1-cart-lock-contract

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-12T12:35:00Z — run started
- Brief: step CA1 of the eComm Release 5 re-landing — cart lock contract (TTL, extend, extendOnly, lock purpose, session-bound unlock/markConverted, sweeper under the cart lock).
- External skill URLs: none
- Prerequisites verified on origin/main: `withCartLineMutationLock(` and `refuseLostLockAcquisition` in commands/lock.ts (CA0); `withCartLineMutationLock` in commands/promotions.ts and commands/__tests__/support/cartCommandRaceHarness.ts (CA0b).
- PR #12169 (#10481) still open on old paths; overlap noted, not taken over.
- Decision: no `updated_at` version predicate in the fresh-lock conditional write (ms vs µs hydration); see PLAN.md "Implementation decisions".

## 2026-12-12T12:47:05Z — checkpoint 1
- Steps 1.1–2.4 done; cart unit suite, cart tsc and the 5 real-PG suites pass.
- Size +405 code / +855 test: inside the split rule, no CA1a/CA1b split.
- Decision: `cart.lock.timed_out` payload `{ cartId, tenantId, organizationId, checkoutSessionId }` (the released holder), mirroring `cart.lock.extended`; the sweeper takes each cart lock with no wait (busy carts retry next tick) and walks the backlog by id.
- Decision: `markConverted` with a session id requires a live lock (lapsed → 404); without one it keeps Release 4 behaviour and warns once per caller/process.

## 2026-12-12T13:21:06Z — final gate
- `validation.commands` green except a CPU-budget guard in `@open-mercato/cli` that failed under load from parallel agents (unrelated, left to CI). Cart unit and real-PG suites pass; `db:generate` reports no cart changes. Playwright skipped: no route or UI.

## 2026-12-12T13:29:53Z — checkpoint 2 (review fixes)
- Independent review (subagent running `om-code-review`): approve-level, minors/nits only. Fixed: synchronous caller capture for `cart.session_binding.missing`, wider static guard, per-cart sweep isolation, spec header. Declined with reasons in checkpoint-2-checks.md.
- Own PR: no self-approval; the verdict is posted as a review comment and the pipeline label stays `review` for a non-author reviewer.

## 2026-12-12T13:30:51Z — run end
- PR https://github.com/open-mercato/open-mercato/pull/12389 ready for review, labels review, needs-qa, feature, priority-medium, risk-high. Status: complete. Lock released after this commit; worktree removed.
