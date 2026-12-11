# Execution plan — r5-w1b-harden-reservation-commands

**Date:** 2026-12-11
**Branch:** fix/r5-w1b-harden-reservation-commands
**Mode:** Spec-implementation run
**Source spec:** .ai/specs/2026-08-14-availability-contract.md (§13 Phase 3 W1b, §12, §4.1b, §15)
**Plan step:** W1b of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout), wave-2 prompt §5 of `.ai/plans/2026-12-11-ecommerce-release-5-wave-2-prompts.md`
**Reference:** closed PR #8268 at bdb747c36a (diff base b7b5309ccc); reserve savepoint f0cbc792a6, release guard f048f6dd08
**Claim run id:** 6bfa4ba7-2e71-4956-af5c-4c76c93df83d

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Reserve replays a lost insert race from a clear savepoint | inline | done | 4203c88f32 |
| 1 | 1.2 | Service release of a non-active row is an alreadyReleased no-op; command keeps 409 | inline | done | 28b5004905 |
| 1 | 1.3 | Real-Postgres proofs for the savepoint replay and the release no-op | inline | done | 97135107b7 |
| 2 | 2.1 | Spec amendment (RL-12, #9385) and upgrade-notes fragment | inline | done | bc95a50647 |

## Goal

`wms.inventory.reserve` replays the winning row from a savepoint when its insert loses the active idempotency key, instead of failing; `wmsReservationService.releaseInTransaction` on a row that is no longer `active` is a no-op that writes nothing and reports `alreadyReleased: true`, while `wms.inventory.release` and `POST /api/wms/inventory/release` keep #9385's `409 invalid_reservation_state`.

## Scope (all under `packages/core/src/modules/wms/` unless noted)

- `commands/shared.ts`: `runInTransaction(em, operation, options?: { clear?: boolean })` (REF_HEAD L55–72).
- `lib/wmsReservationService.ts` `reserveInTransaction`: `replay` closure (REF_HEAD L786–803 with `warehouseId: input.warehouseId`), balance writes + insert in a nested `runInTransaction(innerTrx, …, { clear: true })` savepoint (REF_HEAD L844–924 with `input.quantity` and main's `findScopedExactBalanceForUpdate`), unique-violation → re-read winner on `innerTrx` after the savepoint rolled back → replay, else rethrow; return (L925–937 without `sourceHeldQuantity`). Main's `resolveAuthorizedScope` / `requireScopedWarehouse` / `findScopedExactBalanceForUpdate` / `reservationLookupPredicate` stay.
- `lib/wmsReservationService.ts` `releaseInTransaction`: the `invalid_reservation_state` throw becomes a no-op return (REF_HEAD L953–972 shape, `touchedBalances: []`) with additive `alreadyReleased: true` (`false` on a real release); check stays after `requireReservation`'s `PESSIMISTIC_WRITE` lock.
- `commands/inventory-actions.ts`: release wrapper throws `CrudHttpError(409, { error: 'invalid_reservation_state' })` when `result.alreadyReleased`, before side effects, event, low-stock check (and therefore before the audit log).
- Tests: `lib/__tests__/wmsReservationService.test.ts` +3 (REF_HEAD L218–274 two savepoint cases, plus "releaseInTransaction on a released row returns alreadyReleased and writes nothing"); `commands/__tests__/inventory-actions.reserve-release.test.ts` unchanged and green; `lib/__tests__/wmsReservationService.integration.test.ts` real-Postgres proofs.
- `.ai/specs/2026-08-14-availability-contract.md` amendment (§4.1b, §8, §12, §13 W1b, §15 bullet + W1b UPGRADE line, dated changelog citing #9385); `upgrade-notes/unreleased/2026-12-11-wms-reservation-insert-race-replay.md`.

## Non-goals

- `options` / `sourceTargetQuantity` / the `existing.warehouse` replay form in `reserveInTransaction` (REF_HEAD L774, L796, L812–834, L936) → AV2b.
- `rejectSourceTypes` (REF_HEAD L945, L950–952) → AV1.
- "releaseInTransaction is race-safe" two-release PG proof → AV2a.
- TC-WMS-028, `ReleaseReservationDialog`, `WmsInventoryConsolePage`, the automation predicate in `lib/salesOrderInventoryAutomation.ts` → untouched.
- No migration, no i18n, no UI, no `ci.yml` change (RL-2).

## Card vs spec vs main — differences (rule R4) and owner decisions

- **RL-12 (plan §7.3, "Both", 2026-12-11).** The card and the spec make a repeat `wms.inventory.release` a silent no-op; #9385 (closes #5418, merged 2026-11-20) already answers `409 invalid_reservation_state` and the UI, TC-WMS-028 and the cancelled-order automation rely on it. Decision: the service returns an additive `alreadyReleased` no-op; the command and the route keep the 409. The card's "early return with no side effects" deviation from REF_HEAD L674–691 is replaced by that 409 mapping; the reference's silent success is not ported. The spec is amended in this PR.
- **Main's W1 is not the card's W1.** The service validates scope (2026-11-24 / 2026-12-04 changelog). The savepoint structure of f0cbc792a6 is ported onto main's body; REF_HEAD's `resolveScope` / `requireWarehouse` / `findExactBalanceForUpdate` are not reintroduced. "Character for character" no longer applies.
- **Real-Postgres proofs move into this PR** (card said AV2a/AV2b): core's `test:pg-integration` already selects `wmsReservationService.integration.test.ts`.
- **Upgrade note**: the spec requires one; written as an `upgrade-notes/unreleased/` fragment (R9), not an `UPGRADE_NOTES.md` edit.
- **Finding (new, 2026-12-11): main's warehouse row lock serializes same-key reserves.** Since `bc91a3ccb7` (refuse archiving a warehouse that still holds stock) and W1's `requireScopedWarehouse`, `reserveInTransaction` takes `PESSIMISTIC_WRITE` on the warehouse row before the idempotency pre-check. The derived key contains the warehouse id, so two `reserveInTransaction` calls with the same key wait on each other there and the second one's pre-check (a fresh READ COMMITTED snapshot) already sees the first's committed row. Between two reserves, the savepoint replay is therefore defense in depth; it is reached when a writer that does not take the warehouse lock commits an active row with the same key between the pre-check and the insert (the AV2b `convertInTransaction` key rewrite is such a writer). A competing INSERT cannot reach it either: the reservation's foreign key to the warehouse takes `FOR KEY SHARE` on the warehouse row, which conflicts with the reserve's `FOR UPDATE` (a first PG attempt with an inserting winner deadlocked). The PG proof therefore pins the loser past the pre-check on the balance row lock and has the lock holder rewrite an existing active row to the same key (an UPDATE that does not touch `warehouse_id`, the shape of the AV2b key rewrite) and commit; against main's code that test fails with `current transaction is aborted`, with this PR it replays. A second, unpinned PG test runs two concurrent same-key reserves and asserts one row and one reserved quantity (the §12 wording). No scope change; reported in the PR body.

## Spec-level audit findings for this step (`.ai/analysis/pre-implement-2026-08-14-availability-contract-release-5.md`)

- B3 (Warning): the two W1b fixes must be named in §13 / §15 and in upgrade notes — done by the spec (2026-11-19) and by this PR's fragment. Its premise "main decrements again or throws `balance_integrity_violation`" is stale since #9385 (main answers 409 `invalid_reservation_state`).
- I9 (Important): W1b carries the savepoint replay and the release guard; the `isCrudHttpError` part landed with W1 (#10020). "main has no guard" is stale since #9385.
- A21: `availability.release`, the expiry sweep and drift (a) need the service-level no-op — delivered by `alreadyReleased`.
- The audit's overall "no-go" concerned spec fixes C1–C3, remediated on 2026-11-19 (spec changelog); nothing in it blocks W1b. No step audit `.ai/analysis/pre-implement-r5-w1b.md` exists.

## Implementation Plan

### Phase 1 — Code

- **1.1 Reserve replays a lost insert race from a clear savepoint.** `commands/shared.ts` `runInTransaction` gains `options?: { clear?: boolean }`; `reserveInTransaction` gains the `replay` closure and the nested `{ clear: true }` savepoint around the balance writes and the insert; unique violation → replay of the winner read on `innerTrx`; other errors rethrown. Unit tests: REF_HEAD L218–274 (2 cases) adapted to main's scoped helpers.
- **1.2 Service release of a non-active row is an alreadyReleased no-op; command keeps 409.** `ReleaseInTransactionResult.alreadyReleased: boolean`; the status check (after the lock) returns the row with `touchedBalances: []`, no flush; the command wrapper maps `alreadyReleased` to `409 invalid_reservation_state` before any side effect. Unit test: "releaseInTransaction on a released row returns alreadyReleased and writes nothing"; the command suite stays unchanged and green.
- **1.3 Real-Postgres proofs for the savepoint replay and the release no-op.** In `wmsReservationService.integration.test.ts`: (a) two concurrent same-key reserves create one row and reserve the balance once; (b) a reserve whose insert loses the active key after its pre-check replays the winner from the savepoint and leaves no balance change; (c) a service release of an already released row changes no balance and returns `alreadyReleased`.

### Phase 2 — Docs

- **2.1 Spec amendment (RL-12, #9385) and upgrade-notes fragment.** Amend §4.1b (doc comment + `ReleaseInTransactionResult.alreadyReleased`), §8 (release route keeps the 409), §12 second W1b bullet, §13 W1b, §15 bullet and W1b UPGRADE line; dated changelog entry citing #9385 and RL-12. Add `upgrade-notes/unreleased/2026-12-11-wms-reservation-insert-race-replay.md`.

## Gate

- wms unit suites (service +3, command suite unchanged); `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/core test:pg-integration` (the wms suite) or CI first run; Playwright TC-WMS-002/021/027/028 unchanged (or CI first run); `yarn typecheck`, `yarn lint`; the configured `validation.commands` gate.

## Risks

- Overlapping open PRs on the same files: #11294, #11084, #10939, #10896 — rebase on whichever merges first; do not absorb their changes.
- `alreadyReleased` is an additive field on an exported result type of a DI service (category 2/9, additive).

## External References

- None (`--skill-url` not passed).
