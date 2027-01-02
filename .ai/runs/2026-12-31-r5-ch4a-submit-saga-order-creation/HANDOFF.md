# Handoff — 2026-12-31-r5-ch4a-submit-saga-order-creation

**Last updated:** 2026-12-31
**Branch:** feat/r5-ch4a-submit-saga-order-creation
**PR:** #15140 (draft) — https://github.com/open-mercato/open-mercato/pull/15140
**Current phase/step:** every Tasks row done (3.1–3.5 landed in the resume); the local commits are not pushed
**Last commit:** Step 3.5-gate-fix + this handoff

## What just happened
- Owner decision RL-87 = A (2026-12-31): CH4a stays one PR (~2,980 non-test code lines, ~3,630 test lines). No split; the stale-holder release and the §3.4 sales gate stay here.
- 3.1 real-Postgres suites (checkout saga 10 tests, promotions outer transaction 4 tests). They found a real bug: nested `availability.*` / `promotions.*` commands got `ctx.transactionLifetime`, which made the real command bus run them in ambient mode and fail; they now get `ctx.transactionalEm` only.
- 3.2 guards, rls check, coupling and `yarn generate`: no change needed; upgrade note `2026-12-31-checkout-submit-saga.md`.
- 3.3 spec §21 v2.4.22.
- 3.4 review fixes (independent review): the step 5b payload `sales.orders.create` really accepts (no null keys, number copies of exact-only amounts; proved against the real sales schemas), an order found after the one 5c resume is cancelled, the cancel conflict handling, the slot-pin guard.
- 3.5 the command-replay coverage inventory lists the checkout dispatchers of `sales.orders.create` / `.update`.
- Final gate: see final-gate-checks.md.

## Next concrete action
- Push the local commits to `origin feat/r5-ch4a-submit-saga-order-creation` (blocked in this run by the auto-mode permission classifier). Then flip the PR body to `Status: complete` (the prepared body is in the run's working notes), set the `review` pipeline label, mark the PR ready and update the label rationale comment.

## Blockers / open questions
- The push was denied by the permission classifier; a person must push or allow it.
- Known gap before CH5a: 6c does not consume a code whose cart application carries no amount (delivery-only code); needs every entered code's string from cart (PLAN Difference 26).
- Follow-ups: promotions emits and invalidates before the caller's commit (Difference 22); review L4–L6 (Difference 27).

## Environment caveats
- Dev runtime runnable: not needed (no UI)
- Browser / UI checks: skipped — no UI in this card
- Database/migration state: no `db:migrate`; real Postgres only on throwaway testcontainers databases
- The machine locale is `pl_PL`; run `yarn test` with `LANG=en_US.UTF-8` to avoid the known decimal-format failures

## Worktree
- Path: .ai/tmp/om-auto-create-pr-loop/r5-ch4a-submit-saga-order-creation-20261231-125352
- Created this run: no (kept; it holds the unpushed commits)
