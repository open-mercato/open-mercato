# Notify — 2026-12-22-r5-ca7-cart-request-approval

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-22T10:35:00Z — run started
- Brief: Step CA7 of the eComm Release 5 re-landing plan (cart request-approval route, approval lifecycle subscribers and withdrawals, stale-flag bound, RL-37 seam, RL-62 purpose switch, RL-65 eligibility read).
- External skill URLs: none
- Owner decisions: D-CA7-1 = A (RL-64), D-CA7-2 = A + prevention (RL-65). Wave tracker #13851.

## 2026-12-22T10:51:18Z — checkpoint 1
- Phase 1 (Steps 1.1–1.6) landed; cart typecheck + full cart jest green, core coverage guards green. No UI.
- Decision: `COMMAND_GUARD_CEILING` 35 → 36 for the new request-approval allowlist row (same reason as the sibling cart routes, #12237).

## 2026-12-22T11:10:23Z — checkpoint 2
- Phase 2 (Steps 2.1–2.5) landed; cart typecheck + full cart jest green, core guards green after syncing the core compat copy of the cart migration snapshot, module coupling 0 new pairs. No UI.
- Pre-existing: customer-groups `CustomerGroupTermsSection.test.tsx` decimal-separator case fails on this machine's Polish locale (untouched file).
- Decision: the admin detail route tests check that the top-level `approval` mirrors the envelope's live `cart.approval`; the null-without-service and foreign-subject cases are proven in `lib/__tests__/cartView.test.ts` (the route test mocks the envelope builder).

## 2026-12-22T13:10:00Z — final gate
- Every Tasks row done (3.3 at `94b6cedd7e`). Full `validation.commands` gate run in local mode; see `final-gate-checks.md`. Only pre-existing / environmental test failures (Polish locale, bwrap, CPU-time caps); locale ones pass under en_US.
- Skipped: Playwright locally (no running app; CI first run); design-system pass (no UI).
- Deviations recorded in PLAN Differences rows 17–19.

## 2026-12-22T13:16:00Z — run complete
- Review pass done (1 autofix iteration, 2d8a8851e7). PR #13852 marked ready: https://github.com/open-mercato/open-mercato/pull/13852
- Lock released after this entry; pipeline label stays `review` (needs an independent approval).
