# Handoff — 2026-12-12-r5-pr1b-order-cancel-revert

**Last updated:** 2026-12-12T13:01:48Z
**Branch:** feat/r5-pr1b-order-cancel-revert
**PR:** https://github.com/open-mercato/open-mercato/pull/12387 (draft)
**Current phase/step:** Phase 3 Step 3.1
**Last commit:** 2d3501f0f3 — test(promotions): TC-PROM-091 cancelling an order frees the code and the budget

## What just happened
- Steps 1.1–2.2 landed: post-commit collector, locked `revertUsage`, both subscribers with unit tests, RC8 revert cases on real Postgres, TC-PROM-091. Checkpoint 1 green.

## Next concrete action
- Step 3.1: SPEC-055 changelog row + upgrade-notes fragment (drafted in the worktree), then the final gate.

## Blockers / open questions
- none

## Environment caveats
- Dev runtime runnable: yes (ephemeral app on 127.0.0.1:38061, detached; stop with `yarn mercato test:ephemeral stop`)
- Browser / UI checks: skipped — no UI change
- Database/migration state: clean (no migration)

## Worktree
- Path: /home/bernard/workspace/OpenMercatoTest/.ai/tmp/om-auto-create-pr-loop/r5-pr1b-order-cancel-revert-20261212-132427
- Created this run: yes
