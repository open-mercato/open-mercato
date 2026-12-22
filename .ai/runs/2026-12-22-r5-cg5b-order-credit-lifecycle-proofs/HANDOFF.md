# Handoff — 2026-12-22-r5-cg5b-order-credit-lifecycle-proofs

**Last updated:** 2026-12-22T13:43:39Z
**Branch:** fix/r5-cg5b-order-credit-lifecycle-proofs
**PR:** https://github.com/open-mercato/open-mercato/pull/13854
**Current phase/step:** complete — PR ready, in `review`
**Last commit:** e0e25625bd — test(customer_groups): check the list cache hit only when the CRUD cache is on

## What just happened
- All Tasks rows done. The card gate is green (final-gate-checks.md).
- The prescribed cache flush was dropped (Step 2.3): with the cache really on, the credit-account list shows fresh exposure without it (afterList recomputes on every read).

## Next concrete action
- Independent approval + CI (PR ready). Owner confirms the dropped flush.

## Blockers / open questions
- Owner: confirm dropping the flush (restore = revert Step 2.3's code hunk, af01438a41).

## Environment caveats
- Dev runtime runnable: yes (ephemeral one-shot)
- Browser / UI checks: no UI changed
- Database/migration state: clean (no migration)
- Local runs need ENABLE_CRUD_API_CACHE=true exported (apps/mercato/.env sets false)

## Worktree
- Path: /home/bernard/workspace/OpenMercatoTest/.ai/tmp/om-auto-create-pr-loop/r5-cg5b-order-credit-lifecycle-proofs-20261222-120021
- Created this run: yes
