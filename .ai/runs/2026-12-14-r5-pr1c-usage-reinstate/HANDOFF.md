# Handoff — 2026-12-14-r5-pr1c-usage-reinstate

**Last updated:** 2026-12-14T17:12:45Z
**Branch:** feat/r5-pr1c-usage-reinstate
**PR:** https://github.com/open-mercato/open-mercato/pull/12564
**Current phase/step:** complete (all Steps done)
**Last commit:** 7ae8a87b61 — fix(promotions): acknowledge a re-cancel answered 404 and narrow the revival contract

## What just happened
- All Steps landed, including two review-fix Steps. Final gate recorded in final-gate-checks.md: everything green except four `yarn test` tasks that fail only on this machine (load, `pl_PL` locale, bubblewrap) in files outside the diff; 49/49 promotions Playwright specs pass on a fresh env.

## Next concrete action
- Human review and QA (`needs-qa`). RR5: merge before any release.
- Owner decision: the fence supersedes a refusal on a live→live status change (RC6) and notifies nobody; a transient error notifies "not cancelled" before a successful retry adds "cancelled".
- Coordinator follow-up: the undo of a delete re-emits `sales.order.confirmed` only for a restored `confirmed` order.

## Blockers / open questions
- none blocking

## Environment caveats
- Dev runtime runnable: yes (ephemeral env used for Playwright)
- Browser / UI checks: no UI change; Playwright API specs only
- Database/migration state: clean (no migration)

## Worktree
- Path: /home/bernard/workspace/OpenMercatoTest/.ai/tmp/om-auto-create-pr-loop/r5-pr1c-usage-reinstate-20261214-161616
- Created this run: yes (removed at the end of the run)
