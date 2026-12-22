# Handoff — 2026-12-22-r5-ch2b-delivery-selection

**Last updated:** 2026-12-22T15:10:24Z
**Branch:** feat/r5-ch2b-delivery-selection
**PR:** #14020 (draft) https://github.com/open-mercato/open-mercato/pull/14020
**Current phase/step:** Phase 2 Step 2.1 (next)
**Last commit:** 6cc9400169 (Step 1.5)

## What just happened
- Phase 1 done: spec text (1.1), cart pricing read (1.2), plumbing incl. `invalidation_reason` migration (1.3), `priceDelivery` + delivery promotion evaluation (1.4), `costGross`/`deliveryDiscount` on delivery-options (1.5).
- Checkpoint 1: checkout jest 1199 pass, cart jest 1147 pass, checkout + cart typecheck exit 0.

## Next concrete action
- Step 2.1: `POST /sessions/current/delivery` (route + `checkout.session.update` input `delivery`), stale 409, events.

## Blockers / open questions
- none

## Environment caveats
- Dev runtime runnable: not started (no UI in this card)
- Browser / UI checks: skipped (API-only card)
- Database/migration state: migration file only, never applied (no db:migrate)

## Worktree
- Path: .ai/tmp/om-auto-create-pr-loop/r5-ch2b-delivery-selection-20261222-154928
- Created this run: yes
