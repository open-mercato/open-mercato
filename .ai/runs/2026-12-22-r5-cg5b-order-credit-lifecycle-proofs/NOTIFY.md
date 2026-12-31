# Notify — 2026-12-22-r5-cg5b-order-credit-lifecycle-proofs

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-22T11:03:07Z — run started
- Brief: CG5b (re-scoped) — prove the order-lifecycle credit handler against spec §13, flush the credit-account CRUD cache after a lifecycle pass, add the missing spec lines.
- External skill URLs: none
- Decision: RL-68 / D-CG5b-1 = A (owner answer, 2026-12-22) — no floor, spec sentence only.
- Decision: all Steps inline (small, tightly coupled slice; no executor dispatch).

## 2026-12-22T12:41:21Z — checkpoint 1 (Steps 1.1–2.3)
- Unit, PG (87), core compat (505), coupling and Playwright one-shot (5/5) green; one pre-existing locale failure in CustomerGroupTermsSection.test.tsx.
- Decision: the prescribed negative control (flush disabled) passed 3/3 — the stale credit-account list does not reproduce, because the route's afterList recomputes exposure on every read, cache hits included. Step 2.3 drops the no-op flush and corrects the spec. Flagged for the owner in the PR body (restore = revert of Step 2.3).
- Blocker (resolved): first ephemeral run failed in the app build under parallel load; retried with OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384.

## 2026-12-22T13:22:11Z — negative control corrected
- The first no-flush run was invalid: locally `apps/mercato/.env` sets ENABLE_CRUD_API_CACHE=false and the integration CLI keeps it. Re-ran head af01438a41 (no flush) with ENABLE_CRUD_API_CACHE=true exported: 5/5, primed reads are `x-om-cache: hit`, exposure fresh after every transition. Finding confirmed.
- Final PG suite at af01438a41: 11 suites, 87 tests pass. Lint: 0 errors.

## 2026-12-22T13:42:57Z — review pass
- om-auto-review-pr: one minor (TC-CGRP-041 hard-failed locally with the cache off). Fixed in 3.1-review-fix; TC-CGRP-041 3/3 with the cache off; strict hit path 5/5 earlier with the flag on.

## 2026-12-22T13:43:39Z — run end
- PR https://github.com/open-mercato/open-mercato/pull/13854 complete and ready; labels review, bug, skip-qa, priority-medium, risk-low. Lock released.
