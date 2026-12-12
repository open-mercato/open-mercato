# Handoff — 2026-12-12-r5-ca1-cart-lock-contract

**Last updated:** 2026-12-12T12:47:05Z
**Branch:** feat/r5-ca1-cart-lock-contract
**PR:** https://github.com/open-mercato/open-mercato/pull/12389 (draft)
**Current phase/step:** Phase 3 Step 3.1
**Last commit:** 2e04ebaea3

## What just happened
- Steps 1.1–2.4 done: lock_purpose column + migration, cart:cart encryption backfill (ENC-01), TTL bounds, idempotent extend + extendOnly, status answers (D-R5-CA2/CA17), lapsed-lock fresh lock, purpose binding, session-bound unlock/markConverted with deprecation warning and static caller guard, sweeper under the cart lock with cart.lock.timed_out.
- Checkpoint 1 passed (see checkpoint-1-checks.md).

## Next concrete action
- Step 3.1: real-PG `commands/__tests__/lockContract.realCommands.integration.test.ts` (LOCK-09 sweep vs extendOnly, LOCK-12 two sessions + sweeper vs extend) on the race harness.

## Blockers / open questions
- none

## Environment caveats
- Dev runtime runnable: not needed (no UI)
- Browser / UI checks: skipped because the change has no UI
- Database/migration state: testcontainers only; never run `yarn db:migrate` on a shared database

## Worktree
- Path: .ai/tmp/om-auto-create-pr-loop/r5-ca1-cart-lock-contract-20261212-132554
- Created this run: yes
