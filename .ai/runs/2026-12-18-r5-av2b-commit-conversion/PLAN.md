# Execution plan — r5-av2b-commit-conversion

**Date:** 2026-12-18
**Branch:** feat/r5-av2b-commit-conversion
**Mode:** Spec-implementation run
**Source spec:** .ai/specs/2026-08-14-availability-contract.md (§4.1, §4.1b, §4.4, §5.3, §7, §9, §10 (c)/(d), §11 R7/R11/R20, §12, §13 AV2b, §15, §18)
**Plan step:** AV2b of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout); wave-6 prompt `.ai/plans/wave6-parts/AV2b.md`
**Reference:** closed PR #8268 at bdb747c36a (diff base b7b5309ccc); original Step 2.2 `9454ae38fb`, fixes `50ec138231`, `4c6b841453`, `d32d849c44`, `bb8cdf27be`, `d428522a07`, `32291eb8d7`
**Tracking issue:** #13099 (wave 6)
**Owner decision:** AV2b-D1 = A (2026-12-18, plan §7.3 RL-38): build on #13011's order demand lock and `requiredQuantity` cap; D-R5-AV2 superseded.

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec amendments: AV2b-D1, lock order, recovery locks, stock_lost notification rules | inline | done | 1e6844c4f0 |
| 1 | 1.2 | wms: shared gate lock helper, lockOrderDemandInTransaction and findReservationsByIds | inline | done | 15bb4751ab |
| 1 | 1.3 | wms: convertInTransaction with covering claims, partial release and key rebuild | inline | done | 277a9cd4ca |
| 1 | 1.4 | availability: commit schema, committed event, stock-lost notification type, i18n and docs registry | inline | done | cfdafe5635 |
| 1 | 1.5 | availability: stock-lost notification helper | inline | done | 573ae1bbf7 |
| 2 | 2.1 | availability: availability.commit with recovery and the terminal stock_lost status | inline | done | b4b2269e8c |
| 2 | 2.2 | wms: real-Postgres standalone conversion racing the order reserve | dispatch:capable | done | e452a5d82e |
| 2 | 2.3 | availability: real-Postgres commit suites (restored concurrency cases, commit.integration) | dispatch:capable | done | 79d9bd2206 |
| 2 | 2.4 | availability: real-Postgres confirmed-first conversion suite | dispatch:capable | done | d1102a942a |
| 2 | 2.5 | Upgrade-notes fragment and spec changelog entry | inline | done | 380451c07a |
| 2 | 2.6-review-fix | Review: recovery CASes the hold before any wms row; lowercase orderId | inline | done | c0d0a0fe00 |

Steps 1.1–2.1 and 2.5 carry one design (lock order, conversion, CAS state machine, deferral) that an executor would have to re-derive, so they run inline. The three real-Postgres steps are self-contained test ports with a complete brief, so they go to executors one at a time (sequential, never in parallel with a gate).

## Goal

Add `availability.commit`: it converts a checkout hold's `wms` rows into order reservations in place (`wmsReservationService.convertInTransaction`), recovers a lost hold once through the gate, and moves an unrecoverable hold to the terminal `stock_lost` status with the `availability.stock_lost_after_payment` ops notification. The confirmed-first protocol uses the order demand lock and `requiredQuantity` cap that #13011 shipped. Inert on merge: nothing dispatches `availability.commit` until checkout CH4.

## Scope

- `packages/core/src/modules/wms/lib/wmsReservationService.ts`: `ConvertInTransactionInput`, `ConvertNotConvertibleReason`, `ConvertInTransactionResult` (with `releasedQuantity`), `coverageClaimedForOrderConversion` / `convertedFromCheckout` on `ReservationMetadata`; one private helper shared by the gate and `lockOrderDemandInTransaction`; `convertInTransaction`, `findReservationsByIds` (`@internal`), `lockOrderDemandInTransaction` (`@internal`).
- `packages/availability/src/modules/availability/lib/reservationCommands.ts`: `CommitAvailabilityResult`, `WmsReservationRowLike`, `WmsConvertResultLike`, `HoldNotConvertibleSignal`, `CommitRecoveryRollback`, the three new `WmsReservationServiceLike` members, `commitAvailability`, the recovery and the `stock_lost` CAS.
- `packages/availability/src/modules/availability/lib/stockLostNotification.ts` (new), `notifications.ts` (new), `commands/reservations.ts` (`availability.commit`), `data/validators.ts` (`availabilityCommitInputSchema`), `events.ts` (`availability.reservation.committed`), `index.ts` only if the coupling check asks for `optionalRequires`.
- i18n: four keys in `availability/i18n/{en,pl,de,es,ko}.json`, mirrored into `packages/core/src/compat/locales/availability/*.json`.
- `apps/docs/docs/framework/modules/notification-delivery.mdx`: `#### \`availability\`` table and the count sentence.
- `upgrade-notes/unreleased/2026-12-18-availability-commit.md`; the spec (first commit, §18 in the last commit).
- Tests: validators; mocked `reservationCommands.commit.test.ts`; `__tests__/notifications.test.ts`; `wmsReservationService.test.ts` (conversion, lock helper, findReservationsByIds); `reservationCommands.concurrency.integration.test.ts` (restored commit cases); new `confirmedFirstConversion.integration.test.ts`, `reservationCommands.commit.integration.test.ts`; core `wmsReservationService.integration.test.ts` (+1 race).

## Non-goals

- `listActiveReservationsBySourceType`, `availability.reservation.expired`, the expiry and drift workers, schedules, the upgrade action (AV3).
- The checkout call of `availability.commit` (CH4).
- Any edit to `packages/core/src/modules/wms_sales/**`, `wms/commands/inventory-actions.ts` or the `wms.inventory.reserve` / `.release` inputs (AV2b-D1 = A).
- `sourceTargetQuantity`, `sourceHeldQuantity`, try-lock, `409 source_reservation_busy`, retries, `inventoryReservationCreateCommandSchema`, `shrinkReservationBuckets`, the source-variant lock key (superseded by #13011).
- The gate's handling of a deleted catalog variant (raw `409 insufficient_stock` since #13000); recorded below, not changed.
- Any route, UI, migration, encryption map, `ci.yml` or package-script change.

## Differences from the card and the reference (spec and `main` win, R4)

1. **AV2b-D1 (owner, 2026-12-18).** The reference's `wms:source-variant-reservation:` lock, `sourceTargetQuantity`, try-lock, `source_reservation_busy` with five retries and private `shrinkReservationBuckets` are not ported. Conversion and recovery take #13011's `reservationDemandLockKey(scope, { sourceType: 'order', sourceId: orderId, catalogVariantId })`; a partly covered row shrinks through `releaseInTransaction({ quantity })` (newest bucket first, #13011).
2. **Lock order.** Every writer takes warehouse rows (by id), then the order demand lock, then reservation rows, then balances. New `@internal` `lockOrderDemandInTransaction` shares the gate's "lock variants + candidate warehouses" step (one private helper, no gate behaviour change), takes the demand locks in variant id order through `trx.execute`, and returns the active `order` quantity per variant read after the locks. `commit` calls it at the start of the conversion transaction and of the recovery transaction (with the hold's `warehouseIds`).
3. **Standalone-safe conversion (AV3 drift (c)).** `convertInTransaction` reads the row without a lock (raw id columns), locks its warehouse row, takes the demand lock (re-entrant under `commit`), then locks the row `PESSIMISTIC_WRITE` and re-checks status, source type and owner. The reference locked the row first and took the advisory lock afterwards.
4. **No lifecycle lock.** `commit` never takes `wms_sales_order_hold_lifecycle:<orderId>` (separate pooled connection; an undetectable wait). `availability` cannot import `wms_sales` anyway.
5. **Covering rows** are the order's other active `order` rows of the variant across warehouses, never `convertedFromCheckout` rows, locked in `(created_at, id)` order with an explicit comparator (reference: `id` order). Claims are written to `metadata.coverageClaimedForOrderConversion` and flushed before the next row is read.
6. **Key rebuild (RL-36).** The converted key carries the hold id: `buildReservationIdempotencyKey({ sourceType: 'order', sourceId: orderId, catalogVariantId, warehouseId, quantity: <after shrink>, holdId })`; `|converted|<id>` when another active row owns it. `ConvertInTransactionInput` gains the optional `holdId` (additive; the spec's §4.1b block is amended in 1.1). Automation keys carry `priorReservationCount` and no hold suffix, so they never collide with a converted key (unit case).
7. **`releasedQuantity`** on `ConvertInTransactionResult` for `covered_released` and shrunk `converted` rows; `commit` turns it into `sideEffects.released` (`wms.inventory.released`). A plain conversion emits only the reservation CRUD side effect.
8. **Commit (§4.1).** zod schema, 403 before the trusted context, `findHold` (`findOneWithDecryption`), 404 `reservation_not_found`; repeated `committed` / `stock_lost` with the same order replay, with another order `409 idempotency_key_mismatch`; `active` → one transaction (savepoint under a caller transaction) with lock helper, CAS (`nativeUpdate`, no encryption map), conversion in stored order; `not_convertible` → `HoldNotConvertibleSignal` → recovery. A CAS that matches nothing re-reads the hold (refreshed) and continues from its new status.
9. **Recovery.** One transaction: lock helper with `warehouseIds`; release still-active own checkout rows (`findReservationsByIds` + `releaseInTransaction`, skip `alreadyReleased`); net `need = heldQuantity − active order quantity` (D-R5-AV4); re-gate `exact` with `sourceType 'order'`, `holdId`, no expiry, `warehouseIds`; CAS on the read status to `committed` with `order_id` and the rewritten `wms_reservation_ids` (variant, warehouse order); no match → `409 commit_conflict`. A shortfall throws `CommitRecoveryRollback`, so the releases roll back too; a second short transaction CASes to `stock_lost` (status reason, shortfall). Only the CAS winner emits `availability.shortfall.detected` (`stock_lost_after_payment`) and notifies.
10. **Deferral.** Post-commit work through AV2a's `runAfterCommit`; under a caller transaction everything, including the `stock_lost` event and notification, runs only on `committed` (the reference emitted inline).
11. **Notification.** Copy without "after payment" (D-R5-8); link `/backend/sales/orders/<orderId>`, `sourceEntityType: 'sales:sales_order'`, `groupKey` per hold, organization-restricted recipients with `availability.policies.manage`; the catch logs and calls `reportError` (the reference swallowed it). Reference keys `availability.notifications.stockLostAfterPayment.title|body` kept.
12. **No wms service.** The hold still moves by CAS with no row conversion; AV3's drift (c) repairs a committed hold whose rows stayed `'checkout'`.
13. **RL-2.** PG suites are `*.integration.test.ts` on testcontainers gated by `OM_PG_INTEGRATION=1`; no `test:pg-concurrency`, no `*.pg.test.ts`, no `OM_AVAILABILITY_PG_URL`, no `ci.yml` change.
14. **Deleted catalog variant (from #13000).** `reserveInTransaction`'s `lockCatalogVariantForStockWrite` throws a raw `409 insufficient_stock` inside the recovery re-gate; `commit` surfaces that error, the recovery rolls back and the hold keeps its status (no `stock_lost`). Recorded in one test; the gate is not changed (spec §4.1 wants a structured shortfall: candidate W2b or issue).
15. **Issues.** #8940 item 4 is void on main (no conversion ever ran, nothing to backfill). #9398 item 1 (double hold when the order row is in another warehouse) fixed with a PG regression. #9183 scenario 4: availability/wms half here, checkout half in CH4.
16. **Recovery shortfall after a `not_convertible` row (2.1).** The rollback restores the hold's intact `'checkout'` rows (4c6b841453, "intact holds stay held") while the hold becomes `stock_lost`. Those rows keep their `expires_at`; nothing in AV2b releases them, and the spec says the sweep and drift never touch a `stock_lost` hold. Flagged for AV3 (drift (d)) in the PR body.
17. **`stock_lost` CAS loser (2.1).** When the re-read hold is `committed` or `stock_lost` the stored result is returned; any other status answers `409 commit_conflict` (the spec names only the terminal replay).
18. **`optionalRequires` (1.5).** `yarn check:module-coupling --fail` reported availability → notifications and availability → sales (the order link), so `index.ts` declares `optionalRequires: ['notifications', 'sales']` with capability labels in five locales, and the link is omitted when `sales` is disabled.
19. **Docs registry (1.4).** The count follows what main has (96 + 1 = 97). Main gained the `customer_groups` row on 2026-12-18 (84ccb99d0f); after merging it the count conflict resolved to 97 and the docs registry test is green.
20. **Review fixes (2.6-review-fix).** The independent review found that recovery locked the hold's `wms` rows before the hold row while `release` (and the sweep) lock the hold first: a commit recovering after a `not_convertible` row and a concurrent `release` could deadlock. Recovery now CASes the hold to `committed` right after the demand locks, before any `wms` row, and rewrites `wms_reservation_ids` at the end; spec §4.1 recovery steps 1 and 5 follow. `orderId` is lowercased by the schema so an uppercase replay matches the stored `order_id`. Not changed: recovery releases its own rows (balances in the hold's variant order) before the gate locks every candidate balance, so a concurrent `release` of another hold whose rows sit on a later-created balance of an earlier variant can still form a cycle; this is the batch-release balance ordering AV2a left as a residual for AV2b and AV3, tracked for AV3. A second commit of the same expired hold with the same order that loses the recovery CAS answers `409 commit_conflict` (spec error table), not the replay.

## Audit findings for this step (resolved in the spec on 2026-11-19)

Source: `.ai/analysis/pre-implement-2026-08-14-availability-contract-release-5.md`. `.ai/analysis/pre-implement-r5-av2b.md` does not exist in the primary checkout.

| Finding | Resolved in | Status here |
|---|---|---|
| B2 `sourceTargetQuantity` / `sourceHeldQuantity` / `409 source_reservation_busy` on `wms.inventory.reserve` | §15 | **Superseded by #13011 (AV2b-D1)**: nothing added to the reserve command; §15 rewritten in 1.1 |
| I5 / O2 confirmed-first protocol | §4.4 (D-R5-AV2) | **Superseded by #13011 (AV2b-D1)**: §4.4 points 1–5 rewritten in 1.1 to the demand lock + `requiredQuantity` |
| I6 recovery: leftover checkout rows released, `not_convertible` → recovery, `wms_reservation_ids` rewritten, automation rows netted | §4.1 "Commit recovery", §10 (d) | 2.1 |
| I7 / O3 terminal `stock_lost` | §4.1 type, §5.3, §9 (D-R5-AV3) | 2.1 |
| O4 recovery quantity: `heldQuantity` in `exact` mode minus automation rows | §4.1 recovery steps 3–4 (D-R5-AV4) | 2.1 |
| "AV2b: recovery rewrites `wms_reservation_ids` and nets automation rows; terminal `stock_lost`; `reportError` in the notification catch" | §4.1, §9, §13 | 2.1, 1.5 |

## Hand-offs consumed from earlier steps

- AV2a: gate lock order, `emitSideEffects` with `released`, `resolveCallerTransaction` / `runAfterCommit`, `buildServiceCtx`, `findHold`, per-hold key `|hold:<holdId>` (RL-36), `wms_reservation_ids` in (variant, warehouse) order.
- WS1: converted rows are ordinary `order` rows: cancel releases them (D-R5-8), revive re-holds them (RL-24, RL-25), `trimExcessOrderHolds` trims them on line shrink. Unchanged here.
- W1b: savepoint replay of a lost key race (a key-rewriting conversion relies on the active-key unique index).
- #13011: `reserveIfNeededInTransaction`, demand lock, `requiredQuantity`, partial `releaseInTransaction({ quantity })`; PG proofs `inventory-actions.reserve-demand-race` and `release-trim-race` stay as they are.

## Implementation Plan

### Phase 1 — spec and wms service

- **1.1 Spec amendments: AV2b-D1, lock order, recovery locks, stock_lost notification rules.** The nine "Docs prerequisites" edits of the wave-6 pack (§4.4 points 1–5, §4.1b code block and "Deadlocks", §4.1 recovery steps 1 and 3, §9 notification, R20, §12 bullet, §13 AV2b, §15 bullets and AV2b UPGRADE line, §18 D-R5-AV2 superseded) plus the optional `holdId` on `ConvertInTransactionInput`.
- **1.2 wms: shared gate lock helper, lockOrderDemandInTransaction and findReservationsByIds.** Private `lockGateWarehouses` (pool rows, rollups, lock variants, candidate warehouses) used by `reserveLinesForCheckout` unchanged; the two `@internal` methods; unit tests (lock order warehouses → demand locks in variant order → sums; scoping and ordering of `findReservationsByIds`).
- **1.3 wms: convertInTransaction with covering claims, partial release and key rebuild.** Types, metadata fields, method; unit tests (lock call order, `already_converted`, each `not_convertible` reason, full and partial cover, claims across two rows, converted rows never covering, `|converted|<id>`, `releasedQuantity`, automation key never collides).
- **1.4 availability: commit schema, committed event, stock-lost notification type, i18n and docs registry.** `availabilityCommitInputSchema`, `availability.reservation.committed`, `notifications.ts`, four keys × five locales + compat copies, `notification-delivery.mdx` table and count; validator and notification-type tests; `yarn generate`.
- **1.5 availability: stock-lost notification helper.** `lib/stockLostNotification.ts` modelled on `creditReinstatementNotification.ts`; tests (recipients feature, organization restriction, groupKey per hold, link, failure reported).

### Phase 2 — commit and real-Postgres proof

- **2.1 availability: availability.commit with recovery and the terminal stock_lost status.** `commitAvailability`, recovery, `stock_lost` CAS, `availability.commit` command (`isUndoable: false`, buildLog key); mocked `reservationCommands.commit.test.ts`.
- **2.2 wms: real-Postgres standalone conversion racing the order reserve.** One case in core `wmsReservationService.integration.test.ts`: `convertInTransaction` without a pre-lock vs `reserveIfNeededInTransaction` (same order, variant, two warehouses with id order ≠ creation order): never over the required quantity, no deadlock.
- **2.3 availability: real-Postgres commit suites.** Restore the reference's two commit cases and commit assertions in `reservationCommands.concurrency.integration.test.ts`; new `reservationCommands.commit.integration.test.ts` (commit vs expiry-style CAS, repeated `stock_lost`, netting, `warehouse_ids`, `commit_conflict`, caller rollback, cancel releases converted rows, tenant isolation).
- **2.4 availability: real-Postgres confirmed-first conversion suite.** Port of `confirmedFirstConversion.concurrency.pg.test.ts` as `confirmedFirstConversion.integration.test.ts`, driving the real `availability.commit` and `wms.inventory.reserve` commands; the busy case rewritten to the blocking demand lock (waiter in `pg_locks`, then `reservation_demand_already_covered`).
- **2.5 Upgrade-notes fragment and spec changelog entry.** `upgrade-notes/unreleased/2026-12-18-availability-commit.md`; §18 "2026-12-18 (AV2b: commit and conversion)".

## Risks

- **Lock order** is the risk-high surface: proven by 2.2 (standalone conversion vs order reserve across two warehouses) and 2.4 (blocking demand lock).
- **Size.** Estimate ~950 code lines; R2 split line ~1.6k. Re-measured at the checkpoint.
- **Identity map.** A CAS through `nativeUpdate` does not refresh the loaded hold; every re-read after a CAS uses `refresh: true`.
- **Open PRs.** #13074 (archived locations in reserve and the gate) touches the gate code factored into the shared helper; #13055 edits the availability spec (§4.4); both conflict mechanically. Not touched.
- **notification-delivery.mdx.** Main's registry count is 95 while the registry has 96 types (#13000); #13081 is open. Count set to 97; the `customer_groups` row stays with #13081 (difference 19).
- **Docker.** PG suites need testcontainers; without Docker the PR body says CI is their first run.

## External References

None (`--skill-url` not passed).
