# Notify — 2026-12-11-r5-ca0b-cart-promotion-write-lock

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-11T12:01:13Z — run started
- Brief: Step CA0b of the eComm Release 5 re-landing plan — promotion writes and `cart.reprice` take the cart advisory lock and re-check status under it; `TC-CART-CONC-12` on real PostgreSQL with real commands.
- External skill URLs: none
- Decision: RL-14 (owner, 2026-12-11) — the in-lock loser of a promotion write or reprice answers `409 cart_not_active`; the pre-check keeps `423`.
- Decision: the race harness is cart-only and lives at `commands/__tests__/support/cartCommandRaceHarness.ts`. **CA6 and CA9a must extend this harness, not port a second one.**

## 2026-12-11T12:11:56Z — PR opened and claimed
- Draft PR #12309; atomic lock refs/om-locks/pr-12309 (SHA 26ff3fee00), claim comment 7619792492, assignee + `in-progress`.

## 2026-12-11T12:11:56Z — checkpoint 1 (Steps 1.1..1.5)
- Cart unit tests and typecheck green. Decision: the in-lock check of promotion writes and `cart.reprice` answers `409 cart_not_active` for every non-active status (RL-14), deviating from the prompt's "re-check assertCartNotLocked" wording (D1 in PLAN.md).
- Decision: a failed apply releases its reservation only when the cart did not hold the code before the call AND no application row for that code is committed after the rollback (covers two concurrent applies of one code).
- Test mocks of `lines.test.ts` now track transaction state so the nested reprice transaction joins (test-only change; `lines.ts` untouched).

## 2026-12-11T14:12:59Z — final gate
- Steps 2.1 and 2.2 landed in one commit (3a2fb5e699): the helper staged the untracked suite with the harness. Both Tasks rows point at it; no history rewrite.
- Harness contention signal: ORM query log of `pg_try_advisory_xact_lock` statements (not an EntityManager subclass as planned).
- Finding, not fixed: on real PostgreSQL the next reprice after a gift apply deletes the gift's `CartPromotionApplication` rows while the gift line stays (`lib/promotionContext.ts`, line id undefined before flush). Predates CA0b; needs an owner decision / follow-up issue.
- Gate: see final-gate-checks.md. Playwright 12/12 on an ephemeral env.
- Reminder: CA6 and CA9a must extend `commands/__tests__/support/cartCommandRaceHarness.ts`.

## 2026-12-11T14:24:00Z — review pass and run end
- Independent review: 1 Medium (cart AGENTS.md contradicted RL-14), Lows on reservation release / wording / stale comments, nits. All actionable ones fixed in 3.1-review-fix (1555ba668e); residual release race documented as accepted (§8.1 (c)). Follow-up: stale `dispatchReprice` comment in `commands/lines.ts:873` (frozen here; #12169).
- PR #12309 marked ready; labels review, bug, skip-qa, priority-medium, risk-high (+ partner-request kept). in-progress released, lock refs/om-locks/pr-12309 released.
