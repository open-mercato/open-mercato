# Notify — 2026-12-12-r5-ca1-cart-lock-contract

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-12T12:35:00Z — run started
- Brief: step CA1 of the eComm Release 5 re-landing — cart lock contract (TTL, extend, extendOnly, lock purpose, session-bound unlock/markConverted, sweeper under the cart lock).
- External skill URLs: none
- Prerequisites verified on origin/main: `withCartLineMutationLock(` and `refuseLostLockAcquisition` in commands/lock.ts (CA0); `withCartLineMutationLock` in commands/promotions.ts and commands/__tests__/support/cartCommandRaceHarness.ts (CA0b).
- PR #12169 (#10481) still open on old paths; overlap noted, not taken over.
- Decision: no `updated_at` version predicate in the fresh-lock conditional write (ms vs µs hydration); see PLAN.md "Implementation decisions".
