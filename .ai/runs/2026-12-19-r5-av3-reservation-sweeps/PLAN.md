# Execution plan — r5-av3-reservation-sweeps

**Date:** 2026-12-19
**Branch:** feat/r5-av3-reservation-sweeps
**Mode:** Spec-implementation run
**Source spec:** .ai/specs/2026-08-14-availability-contract.md (§4.1, §4.1b "Deadlocks", §4.4, §5.3, §9, §10, §12, §13 AV3, §15, §18)
**Plan step:** AV3 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout); wave-7 prompt `.ai/plans/wave7-parts/AV3.md`
**Reference:** closed PR #8268 at bdb747c36a (diff base b7b5309ccc); original Step 2.3 `fe8b4adfba`, fixes `50ec138231` (drift (c) status-aware, `expectedSourceId`) and `4c6b841453` (`convertedAny`)
**Tracking issue:** #13311 (wave 7)
**Owner decisions:** RL-3 = upgrade action version `0.12.0`, module-owned (shape of #13242 / CH1b); RL-38 = drift (c) builds on #13011's demand lock and the commit lock order; RL-54 = AV3-D1 option B (drift (c)/(d) read only holds committed in the last 7 days). Issue #8822 is closed by #13242: the PR body says `Refs #8822`.
**Claim run id:** 0e22dfec-af13-4591-bef5-abd6ba0bb5bc

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec amendments: module-owned upgrade action, drift table (b)-(d), AV3-D1 window, stock_lost leftovers | inline | done | 1d240f7cff |
| 1 | 1.2 | wms listActiveReservationsBySourceType, availability exports and the shared release helper | inline | done | c510dc34ec |
| 1 | 1.3 | Events, queues, scheduling, workers, setup and the queue dependency | inline | done | b6756e49cb |
| 2 | 2.1 | Expiry sweep with per-hold isolation | inline | done | 52b0195dee |
| 2 | 2.2 | Drift check (a)-(d) | inline | done | a030773827 |
| 2 | 2.3 | Upgrade action, i18n, compat copies, TC-AVAIL-008 and the gated-tests row | inline | done | b4f65f01cb |
| 3 | 3.1 | Real-Postgres sweep and drift suite | inline | done | 0868fc2812 |
| 3 | 3.2 | Upgrade-notes fragment and spec changelog entry | inline | done | ace705d3e4 |
| 3 | 3.2-review-fix | Review fix: JSDoc module header in lib/scheduling.ts | inline | done | (this commit) |

All Steps run inline: they share one design (CAS state machine, lock order, per-hold isolation, the duck-typed wms surface) that an executor would have to re-derive, and the PG suite asserts that design against real rows.

## Goal

Add the two availability background jobs of spec §10: a one-minute expiry sweep that frees abandoned checkout stock holds, and an hourly drift check that compares hold rows with their `wms` rows and repairs what it can. Both are scheduled per tenant: for new tenants in `setup.ts` `seedDefaults`, for existing tenants through the module-owned upgrade action `availability.register-reservation-sweep-schedules` (version `0.12.0`). They run on merge but find nothing until checkout writes holds (CH4, reachable with CH5a). AV3 must be on `main` before CH5a.

## Scope

- `packages/availability/src/modules/availability/lib/reservationSweep.ts` (new): `expireAvailabilityReservations`, `reconcileAvailabilityReservations`.
- `lib/scheduling.ts`, `lib/queues.ts`, `workers/reservation-expiry.worker.ts`, `workers/reservation-reconciliation.worker.ts`, `upgrades.ts`, `upgrades/0.12.0-register-reservation-sweep-schedules.ts` (new).
- `setup.ts` (`seedDefaults`), `events.ts` (`availability.reservation.expired`), `lib/reservationCommands.ts` (`@internal` exports, the shared release helper `releaseHoldRowsInTransaction`, the `listActiveReservationsBySourceType` member, `metadata` on the row duck type), `index.ts` only if the coupling check asks, `i18n/*.json`, `package.json` (`@open-mercato/queue`) + `yarn.lock`.
- `packages/core/src/modules/wms/lib/wmsReservationService.ts`: `listActiveReservationsBySourceType` only.
- `packages/core/src/compat/locales/availability/*.json`: the four upgrade-action keys.
- `upgrade-notes/unreleased/2026-12-19-availability-reservation-sweeps.md`, `.ai/qa/gated-integration-tests.md` (TC-AVAIL-008 row), the spec (first commit; §18 in the last commit).
- Tests: `lib/__tests__/reservationSweep.test.ts`, `workers/__tests__/reservationSweepWorkers.test.ts`, `lib/__tests__/scheduling.test.ts`, `upgrades/__tests__/registerReservationSweepSchedules.test.ts`, core `wms/lib/__tests__/wmsReservationService.test.ts` (+ `listActiveReservationsBySourceType`), `lib/__tests__/reservationSweep.integration.test.ts` (real Postgres), `__integration__/TC-AVAIL-008-reservation-sweep-upgrade.spec.ts` (Playwright).

## Non-goals

- The customer_groups, checkout and assisted_selling schedule actions (CG5a, CH5b, AS6).
- A `wms` seam that locks a batch release's balances in the gate's order (spec §18 residual; separate small wms card if wanted before CH5a).
- The AV2a gate's raw `409 insufficient_stock` for a deleted catalog variant (#13305): the jobs never call the gate.
- Retention of old released/expired holds (not Release 5). Moving the spec to `implemented/` (audit follow-up, after the whole Release 5 availability part ships).
- Any change to `availability.reserve`/`.release`/`.commit` behaviour, `wms.inventory.*` commands, `wms_sales`, routes, UI, migrations, encryption maps, `ci.yml`, package scripts, `configs/**`.

## Differences from the card and the reference (spec and `main` win, R4)

1. **Upgrade action is module-owned (#10475, RL-3).** Not `configs/lib/upgrade-actions.ts` and not `configs.upgrades.*` keys: `availability/upgrades.ts` + `upgrades/0.12.0-register-reservation-sweep-schedules.ts`, version `0.12.0`, `scope: 'tenant'`, `requiredModules: ['scheduler']` (the card's `['availability']` is implicit for a module-owned action), keys `availability.upgradeActions.reservationSweepSchedules.*` in the availability locale files and their compat copies. `run` registers a schedule only when `schedulerService.exists(id)` is false (#13242), inside the ledger transaction (`{ em, afterCommit: deferAfterCommit }`). No `down`. Not added to `SHIPPED_UPGRADE_ACTION_MODULES`.
2. **Telemetry codes follow spec §10** (`availability.drift.active_wms_missing`, `.orphan_checkout_row`, `.committed_still_checkout`, `.committed_wms_released`, `.repair_failed`; expiry failure `availability.reservation_expiry_failed`), not the card's `availability.reconciliation.*`.
3. **Per-hold isolation (§10, audit I13).** Each expiry and each repair runs in its own transaction inside its own try/catch: logged, reported, and the tick continues. Expiry pages by keyset on id (`id > lastId`), so a failed hold is not read again in the same tick.
4. **Expiry CAS includes `expires_at < now`** (§5.3 guard), plus tenant and organization.
5. **Shared release helper.** AV2a's release loop (stored order, skip `alreadyReleased`, collect `released` side effects) becomes one internal helper used by `releaseAvailability`, expiry and drift (a). The reference released every row and collected no `released` side effect (no `wms.inventory.released`).
6. **`tryResolve(container, 'wmsReservationService')`**, as release and commit do; the reference's `tryResolveWmsService` does not exist on main, and the provider-gated `resolveTrackingWmsService` would skip holds whose rows exist under a tenant that switched provider.
7. **No wms service.** Expiry still moves the hold to `expired` and logs once per hold that owns rows (no reportError); drift (b) releases those rows if wms comes back. Drift returns zeros.
8. **Drift (a) order.** CAS `active → released` first, then the still-active rows (hold-then-rows, like release and the sweep). The reference did the same; the report now uses the spec code.
9. **Drift (b) ownership by session.** The reference's tenant-wide in-memory set of referenced ids (filled while paging holds) is replaced by one owner query per organization in each page of candidate rows: `AvailabilityReservation` with the rows' `sourceId`s, `status in ('active','committed')`, index `(tenant_id, organization_id, source_type, source_id)`. A row listed only by a `released`, `expired` or `stock_lost` hold is an orphan, so a `stock_lost` hold's leftover rows (AV2b PLAN difference 16, spec §18 2026-12-18 "Left open") are released; the hold row is never touched. With the reference, a page cap could release rows of holds it never read.
10. **Drift (c) under the commit lock order (RL-38) with `holdId` (RL-36).** One transaction per hold: `lockOrderDemandInTransaction` for the hold's stock-managed lines within its `warehouse_ids`, then `convertInTransaction` per still-checkout row in stored order with `expectedSourceId` and `holdId`. `not_convertible` is reported and skipped. `convertedHolds` counts only `converted` / `covered_released` (4c6b841453).
11. **Drift (d) narrowed.** Reports a committed hold whose row is missing, or is a `'checkout'` row that is not active and was not released as covered (`metadata.releasedReason !== 'covered_by_order_reservation'`). A released `'order'` row is the order's lifecycle and never reported. The reference reported confirmed-first covered rows every hour.
12. **AV3-D1 = B (RL-54).** Drift (c)/(d) read committed holds with `updated_at >= now − 7 days`, newest first (keyset on `(updated_at, id)` descending). Active holds are all read (keyset on id).
13. **One wms read per organization per page** (`findReservationsByIds`), not one per hold.
14. **`listActiveReservationsBySourceType`** keeps the spec's §4.1b signature (`cursor`, not the prompt's `afterId`) and the reference body: tenant filter, `sourceType`, `status 'active'`, `createdAt < createdBefore`, `deletedAt: null`, keyset on id, `@internal`. No index added: an hourly tenant read over the existing tenant/organization indexes; recorded as accepted cost.
15. **Workers** read `payload.scope?.tenantId ?? payload.tenantId` (the scheduler dispatches `{ scope: { tenantId, organizationId: null } }`), log and return without one, log and rethrow a tick failure. They pass the `{ resolve }` job context as the sweep's container (no `container.register`, so no F2 dependency).
16. **`@open-mercato/queue` dependency** added to `packages/availability/package.json` (worker types; RL-9 precedent, as cart and customer-groups declare it).
17. **Comments** citing #8268, Step 2.x, A11/A12 review rounds or QA are dropped (R11).
18. **`scheduler` in `optionalRequires`** of `availability/index.ts`, with the capability label `availability.optionalRequires.scheduler` in five locales (+ compat copies): `yarn check:module-coupling --fail` reported `R1:availability:scheduler` for `lib/scheduling.ts` (the card's coupling rule).

## Audit findings carried here (pre-implement-2026-08-14-availability-contract-release-5.md)

| Finding | What it asks | Resolved by |
|---|---|---|
| A11 expiry job | Existing-tenant schedules (I12), failure isolation (I13) | §10 "Schedules" (module-owned action, amended in 1.1); §10 "Expiry" per-hold isolation; Steps 1.3, 2.1, 2.3 |
| A12 drift check | Report-only case and false reports after recovery (I6, N9) | §10 drift table (d) (amended in 1.1); recovery rewrites `wms_reservation_ids` (§4.1 step 5, AV2b); Step 2.2 |
| A13 events and payloads | `availability.reservation.expired`; domain `wms.*` events on the service path (I8) | §9; `emitSideEffects` with `released` (AV2a); Steps 1.2, 2.1 |
| I12 | Upgrade action for existing tenants (#8822) | §10, §15 (amended in 1.1); Step 2.3 |
| I13 | Per-hold try/catch with reportError, poison hold does not starve the tenant | §10 "Expiry"; Step 2.1 |
| N9 | Drift reported through telemetry codes; (b) tenant-wide; (d) report-only | §10 (codes); Step 2.2 |
| During implementation — AV3 | Per-hold isolation and the upgrade action | Steps 2.1, 2.3 |
| I18 | CH4 must not reach main before AV3 | §13 "Landing order with checkout"; PR body |

## Balance-order residual (spec §18 2026-12-17)

Expiry and drift (a)/(b) release rows in stored `(variant, warehouse)` order, the same order as `release`, and inherit its residual: rows of one variant in several warehouses lock by warehouse, not by the gate's `(created_at, id)` order. No wms pre-lock seam is added. Postgres aborts such a cycle with `40P01`; the per-hold isolation reports it and the next tick retries (unit case in `reservationSweep.test.ts`).

## Implementation Plan

### Phase 1 — Docs and shared surface

- **1.1 Spec amendments: module-owned upgrade action, drift table (b)-(d), AV3-D1 window, stock_lost leftovers** — the six edits of "Docs prerequisites" in `.ai/plans/wave7-parts/AV3.md` (§10 schedules bullet, drift rows (b)-(d), the ownership/window paragraph with B, §5.3 `stock_lost` guard, §12 bullet, §15 bullet).
- **1.2 wms listActiveReservationsBySourceType, availability exports and the shared release helper** — wms method + unit test; `WmsReservationServiceLike.listActiveReservationsBySourceType`, `metadata` on the row duck type; `@internal` exports; `releaseHoldRowsInTransaction` used by `releaseAvailability` (behaviour and tests unchanged).
- **1.3 Events, queues, scheduling, workers, setup and the queue dependency** — `availability.reservation.expired`; `lib/queues.ts`; `lib/scheduling.ts`; both workers; `setup.ts` `seedDefaults`; `package.json` + `yarn.lock`; scheduling and worker tests (the worker tests mock the sweep module); `yarn generate`. To keep every commit compiling, 1.3 adds `reservationSweep.ts` with the two exported entry points and result types; 2.1 and 2.2 fill in their bodies.

### Phase 2 — Jobs and the upgrade action

- **2.1 Expiry sweep with per-hold isolation** — body + unit cases (CAS guard with `expires_at`, poison hold incl. 40P01, not retried, no wms service, tenant isolation, payloads, event-id discipline).
- **2.2 Drift check (a)-(d)** — body + unit cases ((a) order, (b) ownership incl. stock_lost, (c) lock before convert with `holdId`/`expectedSourceId`, (d) covered/order rows ignored, AV3-D1 window, repair isolation, covered-reason constant pinned).
- **2.3 Upgrade action, i18n, compat copies, TC-AVAIL-008 and the gated-tests row** — `upgrades.ts`, the action, four keys × five locales × two copies, unit test, Playwright spec, `.ai/qa/gated-integration-tests.md` row. Coupling check (`index.ts` only if asked).

### Phase 3 — Proof and docs

- **3.1 Real-Postgres sweep and drift suite** — `reservationSweep.integration.test.ts` (expiry vs commit race, expiry frees rows and balances and emits once, drift (a)–(d) on real rows incl. stock_lost leftovers, confirmed-first covered row reports nothing, drift (c) racing the automation reserve across two warehouses, tenant isolation, second run changes nothing).
- **3.2 Upgrade-notes fragment and spec changelog entry** — `upgrade-notes/unreleased/2026-12-19-availability-reservation-sweeps.md`; spec §18 dated entry.

## Risks

- Drift (c) racing `wms.inventory.reserve` with `requiredQuantity` across two warehouses: proven on real Postgres in 3.1.
- Inherited balance-order residual (above): reported per hold, retried next tick.
- The `module-facts.bc-guard` CPU cap is a known pre-existing flake under load (brief).
- TC-AVAIL-008 needs `UPGRADE_ACTIONS_ENABLED=true` and the `upgrade_actions` module; it skips otherwise.

## External References

- None (`--skill-url` not passed).
