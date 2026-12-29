# Execution plan — r5-av2a-reserve-release

**Date:** 2026-12-17
**Branch:** feat/r5-av2a-reserve-release
**Mode:** Spec-implementation run
**Source spec:** .ai/specs/2026-08-14-availability-contract.md (§4.1, §4.1b, §4.2, §4.4, §5.3, §6, §9, §12, §13 AV2a, §15, §18)
**Plan step:** AV2a of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout); wave-5 prompt `.ai/plans/wave5-parts/AV2a.md`
**Reference:** closed PR #8268 at bdb747c36a (diff base b7b5309ccc); original Step 2.2 `9454ae38fb`, fixes `f048f6dd08`, `50ec138231`, `d428522a07`, `44c3d8ef7e`, `34e9bcfd81`
**Tracking issue:** #12949
**Claim run id:** a4839405-142d-4204-bc0f-a8295fe930b7

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec amendments: warehouse-first lock order, deferral rules, deleted-lot rule, RL-2 suite selection | inline | done | 02367cf165 |
| 1 | 1.2 | wms: isLotEligible refuses a soft-deleted lot | inline | done | b57804ad44 |
| 1 | 1.3 | wms: move the low-stock check into lib/lowStockCheck.ts | inline | done | bf1341c50d |
| 1 | 1.4 | shared: selected availability provider helper in registry.ts | inline | done | abfb6c70ed |
| 1 | 1.5 | wms: reserveLinesForCheckout gate and emitSideEffects on wmsReservationService | inline | done | 1a0db233d9 |
| 2 | 2.1 | availability: reserve/release input schemas, event ids and i18n keys | inline | done | 6c313e67bd |
| 2 | 2.2 | availability: availability.reserve and availability.release commands | inline | done | 7d9c013833 |
| 2 | 2.3 | wms: real-Postgres gate race and concurrent double release | dispatch:capable | done | 3713999431 |
| 2 | 2.4 | availability: real-Postgres reserve/release suites (concurrency, product pool, pool exhaustion) | dispatch:capable | done | 15603ffd40 |
| 2 | 2.5 | Upgrade-notes fragment and spec changelog entry | inline | done | d05e815279 |
| 2 | 2.6-gate-fix | core: sync the compat copies of the availability locale files | inline | done | e1345058d6 |
| 2 | 2.7-review-fix | wms: budget the exact lines of a pooled product before its up_to_sellable lines | inline | done | 7ba0973a92 |
| 2 | 2.8-review-fix | availability: store the hold's wms rows in variant and warehouse order so release locks in the gate's order | inline | done | 8ce634c3ed |
| 2 | 2.9-owner-fix | wms: own wms key per hold (owner decision RL-36) | inline | todo | |

Steps 1.1–2.2 and 2.5 are inline: they carry one design (lock order, hold-first transaction, deferral) that an executor would have to re-derive. The two real-Postgres steps are large, self-contained test ports with a complete brief, so they go to executors one at a time.

## Goal

Add `availability.reserve` and `availability.release`, the authoritative checkout stock hold and its counter-action, on a new `wms` gate (`wmsReservationService.reserveLinesForCheckout`) plus the service's post-commit emitter (`emitSideEffects`). Both commands stay inert on merge: nothing dispatches them until checkout CH4 (submit) and CH6a (quote release), and nothing expires a hold until AV3.

## Scope

- `packages/core/src/modules/wms/lib/wmsReservationService.ts`: types `WmsSideEffects` (with `released`), `ReserveLinesForCheckout*`; private helpers (warehouse-first lock, `lockCandidateBalances`, `loadVariantSafetyStockRows`, `loadProductPoolRows`, `loadActiveVariantIdsByProduct`, `aggregateAvailableByVariant`, `warehouseAvailabilityForVariant`); methods `reserveLinesForCheckout`, `emitSideEffects`.
- `packages/core/src/modules/wms/lib/inventoryPolicy.ts`: `deletedAt` in `isLotEligible` (owner answer RL-30 = A).
- `packages/core/src/modules/wms/lib/lowStockCheck.ts` (new) + `commands/inventory-actions.ts`: the moved low-stock helpers, no behaviour change.
- `packages/shared/src/lib/availability/registry.ts`: one exported selected-provider helper, shared by `resolveAvailability` and `availability.reserve` (index already re-exports `./registry`).
- `packages/availability/src/modules/availability/`: `lib/reservationCommands.ts`, `commands/reservations.ts`, `data/validators.ts` (reserve/release schemas), `events.ts` (three ids), `i18n/*.json` (three keys).
- Tests: validators, mocked `reservationCommands.test.ts`, `wmsReservationService.test.ts` (+ gate, emitSideEffects, lock order), `inventoryPolicy.test.ts`, registry test, core `wmsReservationService.integration.test.ts` (+2 cases), three new availability `*.integration.test.ts` suites.
- `upgrade-notes/unreleased/2026-12-17-availability-reserve-release.md`; spec amendments (Step 1.1) and §18 entry (Step 2.5).

## Non-goals

- `availability.commit`, `commitAvailability`, commit recovery, `stock_lost`, the stock-lost notification, `.committed`, `convertInTransaction`, `findReservationsByIds`, `shrinkReservationBuckets`, `sourceTargetQuantity`, advisory locks, `availabilityCommitInputSchema` (AV2b).
- `listActiveReservationsBySourceType`, `.expired`, workers, schedules, upgrade action (AV3).
- Any `wms_sales/**` edit; checkout callers (CH4, CH6a).
- Availability cache invalidation on lot status / location type change (RL-30: W2b or #11487).
- Any route, UI, migration, encryption map, `ci.yml` or package-script change.
- Switching the `wms.inventory.reserve`/`.release` command wrappers to `emitSideEffects`.

## Differences from the card and the reference (spec and `main` win, R4)

1. **Hold row first (D-R5-AV1, §4.1b step 1).** The reference gates first and inserts last. Here the hold row (status `active`, provisional items, `expires_at`, `warehouse_ids`) is inserted in a savepoint; a unique violation rolls back only the savepoint, re-reads the winner and replays it or answers `409 idempotency_key_mismatch`. Then the gate; then the final items (rounded to 4 places) and `wms_reservation_ids`; one commit. A shortfall rolls the whole (savepoint) transaction back.
2. **Lock order (D-R5-AV7 + `main`'s warehouse lock).** Read candidate warehouse ids without a lock (`trx.execute`), lock those `Warehouse` rows `PESSIMISTIC_WRITE` ordered by id with `deletedAt: null`, then lock balances through the ORM ordered by `catalogVariantId`, `createdAt`, `id`. The reference's `orderBy: { id: 'asc' }` is not ported. Explicit comparators in every in-memory sort.
3. **Soft-deleted lots (RL-30 = A).** `isLotEligible` refuses a lot with `deletedAt`; the gate, manual reserve and low-stock count agree with the read path.
4. **Selected provider (I2, D-R5-18).** `not_tracked` when `wmsReservationService` is not resolvable or the selected provider (resolved exactly as `resolveAvailability()`) is not `wms`. New exported helper in `registry.ts`.
5. **`storeId` (D-R5-AV6)** passed to `policyResolutionService.resolveMany` (reference passes `null`).
6. **Deferral (I3).** With `ctx.transactionalEm`: run on it (savepoints only), register post-commit work with `onTransactionLifetimeComplete`; no lifetime → `[internal]` error. `availability.shortfall.detected` is emitted after the rollback, or on either outcome of the caller lifetime.
7. **`emitSideEffects` (D-R5-AV8)** also emits `wms.inventory.reserved`/`.released` and runs the low-stock check once per touched variant; `WmsSideEffects.released` added. Failures are reported with `reportError`, never thrown.
8. **Release (A21, RL-12).** `alreadyReleased` rows add no side effect and no event; the hold still moves to `released`.
9. **Validation (I17, N4).** Decimal quantity (4 places), duplicate line key, ttl 60–3600 default 900, `warehouseIds` non-empty or null, `reason` ≤ 120, `sourceType` `'checkout'` only. No commit schema.
10. **Errors.** `CrudHttpError` everywhere; 403 from `ensureTenantScope`/`ensureOrganizationScope` on the caller ctx before `buildTrustedCommandContext`. Hold read with `findOneWithDecryption`.
11. **Audit (I16).** `translate('availability.audit.reservations.reserve' | '.release', fallback)`; release logs `reason` in the context.
12. **Events (§9).** Only `.reservation.created`, `.reservation.released`, `.shortfall.detected`.
13. **RL-2.** Suites are `*.integration.test.ts` on testcontainers gated by `OM_PG_INTEGRATION=1`; no `test:pg-concurrency`, no `ci.yml`, no `OM_AVAILABILITY_PG_URL`. The "releaseInTransaction is race-safe" case moves to core's `wmsReservationService.integration.test.ts`.
14. **Scope predicates.** The reference's balance and profile lookups had no tenant/organization predicate; they get one (W1's rule that every wms lookup is scoped).

## Audit findings for this step (resolved in the spec on 2026-11-19)

Source: `.ai/analysis/pre-implement-2026-08-14-availability-contract-release-5.md`. `.ai/analysis/pre-implement-r5-av2a.md` does not exist in the primary checkout.

| Finding | Resolved in | Implemented in |
|---|---|---|
| C2 lock order | §4.1b step 2, "Deadlocks" | 1.5 |
| C3 cache invalidation via balance CRUD side effect | §4.1b "After the commit", §6 | 1.5 |
| I1 hold row first | §4.1b step 1 | 2.2 |
| I2 selected provider | §4.1 outcome table | 1.4, 2.2 |
| I3 caller transaction, deferral | §4.1b "Called inside a caller's transaction", §9 | 2.2 |
| I4 error table, `isCrudHttpError` | §4.1 "Errors" | 2.2 |
| I8 wms domain events from the service path | §4.1b, §6, §9 | 1.5 |
| I11 CI selection of the PG suites | §12 "Real-Postgres execution" (re-amended for RL-2 in 1.1) | 2.3, 2.4 |
| I14 `storeId` | §4.1 | 2.1, 2.2 |
| I15 F1 prerequisite | §13 AV2a | on main |
| I16 i18n audit labels, `reason` in log | §13 "All steps" | 2.1, 2.2 |
| I17 decimals, `[]` rejected, duplicateLine | §4.1 "Validation" | 2.1 |
| B1 frozen service surface | §15 | 1.5 |
| B6 (covered by I8) | §4.1b | 1.5 |

## Hand-offs consumed from earlier steps

- W1b: the concurrent double release PG proof → Step 2.3. The warehouse-row-lock finding → difference 2.
- W2: the gate's locked ORM read calling `computeSellableQuantities`; the gate half of the staging/dock test; rejecting `warehouseIds: []` → 1.5, 2.1, 2.4.
- AV1: decimal helper and `availabilityShortfallLineSchema` reused; `AvailabilityShortfallLine` re-exported from `lib/reservationCommands.ts`; snapshot rounding to 4 places.
- WS1: no hand-off to AV2a.

## Implementation Plan

### Phase 1 — wms gate and shared helper

- **1.1 Spec amendments: warehouse-first lock order, deferral rules, deleted-lot rule, RL-2 suite selection.** The four "Docs prerequisites" edits of the wave-5 pack (§4.1b step 2, §4.1b "Called inside a caller's transaction", §4.2 lot paragraph, §12 first bullet). The §18 entry lands in 2.5.
- **1.2 wms: isLotEligible refuses a soft-deleted lot.** `deletedAt` in `LotEligibilityInput`; unit case in `inventoryPolicy.test.ts`.
- **1.3 wms: move the low-stock check into lib/lowStockCheck.ts.** `emitLowStockEventIfNeeded`, `emitLowStockEventSafely`, `loadEffectiveProfileForVariant`, `listBalancesForVariant`, `loadScopedCatalogProductId` move; `inventory-actions.ts` imports them back. Same payload, same `wms.low_stock_check_failed` report.
- **1.4 shared: selected availability provider helper in registry.ts.** Additive export used by `resolveAvailability` (behaviour unchanged) and `availability.reserve`; registry test.
- **1.5 wms: reserveLinesForCheckout gate and emitSideEffects on wmsReservationService.** Types, helpers, warehouse-first lock, ORM balance lock ordered by variant/created_at/id, pools, allocation through `reserveInTransaction`; `emitSideEffects` with CRUD side effects, reserved/released events and one low-stock check per variant. Unit tests: pool cases (REF L701–780, adapted), lock call order, emitSideEffects.

### Phase 2 — availability commands and real-Postgres proof

- **2.1 availability: reserve/release input schemas, event ids and i18n keys.** `availabilityReserveInputSchema`, `availabilityReleaseInputSchema` + types; three event ids; `availability.audit.reservations.reserve|release` and `availability.reservations.errors.duplicateLine` in five locales; validator tests.
- **2.2 availability: availability.reserve and availability.release commands.** `lib/reservationCommands.ts`, `commands/reservations.ts`, `yarn generate`; mocked `reservationCommands.test.ts`.
- **2.3 wms: real-Postgres gate race and concurrent double release.** Two cases in `wmsReservationService.integration.test.ts`.
- **2.4 availability: real-Postgres reserve/release suites.** `reservationCommands.concurrency.integration.test.ts`, `.productPool.integration.test.ts`, `.pool-exhaustion.integration.test.ts`.
- **2.5 Upgrade-notes fragment and spec changelog entry.** §15 AV2a line in full; §18 "AV2a: reserve and release".

## Risks

- **Lock order** is the risk-high surface; the warehouse-first rule is proven by the 2.3 race against `reserveInTransaction` with id order ≠ creation order.
- **Size.** Code estimate ~1,350 lines; the R2 split line is ~1,600 (RL-31). Re-measured at the checkpoint.
- **#12901 (open)** adds a catalog-variant `FOR SHARE` lock inside `reserveInTransaction`. If it merges during this run, the gate takes that lock before its balance locks and maps a deleted variant to a shortfall line. Not merged at run start.
- **#12772, #11084, #10896, #11014** overlap mechanically (spec §18, `inventoryPolicy.ts`, reserve body).
- **Docker.** The PG suites need testcontainers; if Docker is unavailable the PR body says CI is their first run.

## External References

None (`--skill-url` not passed).
