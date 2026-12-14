# Handoff — 2026-12-14-r5-pr1c-usage-reinstate

**Last updated:** 2026-12-14T15:42:04Z
**Branch:** feat/r5-pr1c-usage-reinstate
**PR:** https://github.com/open-mercato/open-mercato/pull/12564 (draft)
**Current phase/step:** Phase 3 Step 3.2
**Last commit:** 9522738d1c — test(promotions): prove reinstate and refusal under real PostgreSQL concurrency

## What just happened
- Steps 1.1–3.1 landed: reinstateUsage/reinstateCodeUse, the reinstate_blocked notification, both subscribers with the refusal policy (RL-16), and 13 real-Postgres cases. Checkpoint 1 green.
- The pre-check before the lock was widened to "no usage row at all" (PLAN D8).

## Next concrete action
- Step 3.2 — TC-PROM-092 revival reinstates promotion and code usage (Playwright, ephemeral env).

## Blockers / open questions
- none

## Environment caveats
- Dev runtime runnable: not yet tried (ephemeral env for Steps 3.2/3.3)
- Browser / UI checks: no UI change; Playwright specs only
- Database/migration state: clean (no migration)

## Worktree
- Path: /home/bernard/workspace/OpenMercatoTest/.ai/tmp/om-auto-create-pr-loop/r5-pr1c-usage-reinstate-20261214-161616
- Created this run: yes
