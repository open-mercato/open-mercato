# Handoff — 2026-12-18-r5-av2b-commit-conversion

**Last updated:** 2026-12-18T10:16:51Z
**Branch:** feat/r5-av2b-commit-conversion
**PR:** #13108 (draft)
**Current phase/step:** Phase 2 Step 2.1
**Last commit:** 573ae1bbf7

## What just happened
- 1.1 spec amendments (AV2b-D1, lock order, recovery locks, notification rules, D-R5-AV2 superseded).
- 1.2 wms `lockGateWarehouses` helper shared by the gate, `lockOrderDemandInTransaction`, `findReservationsByIds`.
- 1.3 wms `convertInTransaction` (covering claims, partial release, `|converted|<id>` suffix, hold id in key).
- 1.4 commit schema, `availability.reservation.committed`, notification type, i18n x5 + compat mirrors, docs registry row (count 97).
- 1.5 `notifyStockLostAfterPayment` helper; `optionalRequires: ['notifications', 'sales']` with labels.
- Checkpoint 1 green (see checkpoint-1-checks.md); docs registry test red only for the pre-existing customer_groups gap (#13081).

## Next concrete action
- Step 2.1: `commitAvailability` + `availability.commit` command in lib/reservationCommands.ts and commands/reservations.ts.

## Blockers / open questions
- none

## Environment caveats
- Dev runtime runnable: not needed (no UI)
- Browser / UI checks: skipped — no UI change
- Database/migration state: clean (no migration); PG suites run only on testcontainers

## Worktree
- Path: .ai/tmp/om-auto-create-pr-loop/r5-av2b-commit-conversion-20261218-105359
- Created this run: yes
