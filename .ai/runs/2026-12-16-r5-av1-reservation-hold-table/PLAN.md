# Execution plan — r5-av1-reservation-hold-table

**Date:** 2026-12-16
**Branch:** feat/r5-av1-reservation-hold-table
**Mode:** Spec-implementation run
**Source spec:** .ai/specs/2026-08-14-availability-contract.md (§4.1, §4.1b, §4.4, §5.3, §8, §12, §13 AV1, §15, §18)
**Plan step:** AV1 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout); wave-4 prompt `.ai/plans/wave4-parts/AV1.md`
**Reference:** closed PR #8268 at bdb747c36a (diff base b7b5309ccc); original Step 2.1 `04f87ab424`, label commit `0f291f0264`, release guard of `f048f6dd08`
**Claim run id:** 83776385-0743-4c1f-b772-cfe4f0973673

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | AvailabilityReservation entity, snapshot validators and privacy declaration | inline | done | 1f5ca79d02 |
| 1 | 1.2 | availability_reservations migration, snapshot and real-Postgres migration suite | inline | done | 1ec12c1c29 |
| 1 | 1.3 | 'checkout' wms reservation source type with a translated label | inline | done | 584e241bc3 |
| 1 | 1.4 | System-only guard on wms reserve, release and allocate, with OpenAPI notes | inline | done | c0ed8b4ee8 |
| 1 | 1.5 | Inventory console hides allocate and release on 'checkout' rows | inline | done | e5bac4e587 |
| 2 | 2.1 | Playwright TC-WMS-CHECKOUT-SOURCE-001 system-only source | inline | done | b30b0188fd |
| 2 | 2.2 | Spec changelog entry and upgrade-notes fragment | inline | done | cd523b4af4 |

All Steps are `inline`: they share one context (spec sections, reference hunks, the check order) and are small; an executor would re-derive the same context for each.

## Goal

Add the `availability_reservations` hold table (§5.3) and make `'checkout'` a `wms` reservation source type that only `availability` may write: the public `wms.inventory.reserve`, `.release` and `.allocate` commands refuse it with `400 checkout_reservation_is_system_only`. Nothing writes the table or a `'checkout'` row until AV2a; the three 400s are live on merge.

## Scope

- `packages/availability/src/modules/availability/`
  - `data/entities.ts`: `AvailabilityReservation` per §5.3 and the types `AvailabilityReservationSourceType`, `AvailabilityReservationStatus` (with `stock_lost`), `AvailabilityReservationLineOutcome`, `AvailabilityReservationItemSnapshot`.
  - `data/validators.ts`: the 4-place decimal quantity helper, the source type / status / line outcome / item snapshot / items snapshot schemas, `availabilityShortfallLineSchema`, their inferred types.
  - `privacy.ts`: `exemptTables.availability_reservations`.
  - `migrations/Migration<ts>_availability.ts` (with `down()`), `.snapshot-open-mercato.json`.
  - Tests: `data/__tests__/reservation.test.ts`, `migrations/__tests__/Migration<ts>_availability.integration.test.ts`.
- `packages/core/src/modules/wms/`
  - `data/entities.ts`, `data/validators.ts`: `'checkout'` in the union and the shared enum.
  - `lib/wmsReservationService.ts`: `ReleaseInTransactionOptions` and the optional 4th parameter.
  - `commands/inventory-actions.ts`: the guard on reserve, release and allocate.
  - `api/inventory/{reserve,release,allocate}/route.ts`: OpenAPI notes only.
  - `lib/inventoryDisplayUi.ts`, `i18n/{en,pl,de,es,ko}.json`: the label.
  - `components/backend/WmsInventoryConsolePage.tsx`: row actions.
  - Tests: `commands/__tests__/inventory-actions.reserve-release.test.ts`, `lib/__tests__/{wmsReservationService,inventoryDisplayUi}.test.ts`, `components/backend/__tests__/WmsInventoryConsolePage.checkoutRowActions.test.tsx`, `__integration__/TC-WMS-CHECKOUT-SOURCE-001-system-only.spec.ts`.
- `upgrade-notes/unreleased/2026-12-16-wms-checkout-reservation-source.md`; spec §18 entry.

## Non-goals

- `availabilityReserveInputSchema`, `availabilityReleaseInputSchema`, `duplicateLine`, `availability.reserve`/`.release` (AV2a); `availabilityCommitInputSchema`, `inventoryReservationCreateCommandSchema`, `sourceTargetQuantity`, `convertInTransaction`, the automation change (AV2b); jobs, schedules, the upgrade action (AV3).
- A `'checkout'` option in `ReserveInventoryDialog.tsx` (never).
- `isLotEligible` and soft-deleted lots on the reserve path; availability cache invalidation on a lot status or location type change (plan §7.6).
- The `wms_sales` re-hold on order delete or revive (WS1). No file under `wms_sales/` changes.
- The existing de/ko `sourceTypes` mistranslations.
- `.github/workflows/ci.yml`, `UPGRADE_NOTES.md`, `external/official-modules`.

## Card vs spec vs main — differences (rule R4)

1. **Entity per §5.3.** Status gains the terminal `stock_lost`; `expires_at` is `timestamptz NOT NULL` (reference nullable); new `warehouse_ids jsonb NULL` (`string[] | null`) and `shortfall jsonb NULL` (`AvailabilityShortfallLine[]`). No `deleted_at`.
2. **Indexes per §5.3: exactly three.** The unique `(tenant_id, organization_id, idempotency_key)` over all statuses (`@Unique`), the partial `(expires_at) WHERE status = 'active'`, the `(tenant_id, organization_id, source_type, source_id)` index. The reference's `availability_reservations_scope_idx` is dropped. The migration has a `down()` (reference has none).
3. **Decimal snapshot quantities (§4.1 "Validation", I17).** `requested` (positive), `heldQuantity` and `backorderQuantity` (non-negative) are decimals with at most 4 places; the reference uses `positiveInt`/`nonNegativeInt`. One exported helper in `availability/data/validators.ts` for AV2a to reuse.
4. **`availabilityShortfallLineSchema` is new** (`catalogProductId`, `catalogVariantId` nullable, `requested`, `available`), stored in the `shortfall` column; AV2a's `lib/reservationCommands.ts` re-exports the type where §4.1 places it.
5. **Allocate guard (§4.4, §8, §12, D-R5-AV5).** `wms.inventory.allocate` refuses a `'checkout'` row with the same 400; the reference never had it.
6. **Check order.** Release: the `rejectSourceTypes` check runs inside `releaseInTransaction` right after `requireReservation` takes the row lock, before W1b's `alreadyReleased` branch. Allocate: right after `requireReservation`, before the `status !== 'active'` 409. A `'checkout'` row answers 400 whatever its status, never 409.
7. **Console UI (card said "UI: no").** `WmsInventoryConsolePage` offers no Allocate and no Release on a `'checkout'` row (§4.4, §12 "UI paths", §13 AV1).
8. **OpenAPI.** Request schemas stay widened (the shared enum includes `'checkout'` for listings and filters). The OpenAPI docs of `POST /api/wms/inventory/reserve`, `/release` and `/allocate` mark `'checkout'` system-only in each description and document `checkout_reservation_is_system_only` under 400. The card's "the route schema narrows" plus its drift line are obsolete since the 2026-11-19 revision (I10, B4); no drift line is added. Implementation detail: the OpenAPI generator keys responses by status (`buildResponses` in `shared/lib/openapi/generator.ts`), so a second 400 entry would overwrite "Validation failed"; the existing 400 entry is extended instead of adding a duplicate.
9. **Privacy.** `availability_reservations` is declared in `exemptTables` (ids, quantities and reason codes only, §5.3); otherwise `privacy-table-coverage.test.ts` fails. No encryption map and no `buildEncryptionMapBackfillSql` migration (§5.3, N6); RL-1 does not apply.
10. **Upgrade note.** A fragment `upgrade-notes/unreleased/2026-12-16-wms-checkout-reservation-source.md` (R9), not an `UPGRADE_NOTES.md` edit.
11. **Paths.** `availability` lives in `packages/availability/src/modules/availability` (#11938); the reference is read from `packages/core/src/modules/availability/...`.
12. **Tests beyond the reference.** A real-Postgres migration suite (spec gate "the migration applies and reverts", RL-2) and a Playwright spec (§12 API-level cases for all three routes). The reference has neither. The migration suite asserts all 16 physical columns: the brief's "14 columns" counts the rows of the §5.3 table, where `tenant_id`/`organization_id` and `created_at`/`updated_at` share a row.
13. **Polish label** "Realizacja zamówienia" (the reference's "Zamówienie" collides with order's "Zamówienie sprzedaży"); en "Checkout"; de "Kasse"; es "Pago"; ko "체크아웃".
14. **Reference comments** citing `#8268`, "Step X.Y", "A16 cosmetic", review rounds or QA are dropped (R11).

## Spec-level audit findings for this step (`.ai/analysis/pre-implement-2026-08-14-availability-contract-release-5.md`) — all resolved

- **B4 (Warning, category 7):** route schema narrowing vs the command guard; release rejection undocumented. Resolved by the 2026-11-19 revision (I10, O5, D-R5-AV5): §4.4 "'checkout' is a system-only source", §8 "Phase 3 adds no routes", §15 "'checkout' is system-only" — one command guard on reserve, release and allocate; OpenAPI marks the value system-only.
- **B5 (Warning, label):** the union is category 2, not 8. Resolved in §15 (category 2 bullet) and §4.4 (N1).
- **N2:** `status_reason` `ttl`, `expires_at` not null, no extra scope index, `down()`. Resolved in §5.3 (column table, Indexes, "The migration has a `down()`").
- **N5:** the hold stores `warehouseIds`. Resolved in §5.3 (`warehouse_ids` column) and §4.1 commit recovery step 4.
- **N6:** no personal data, no encryption map. Resolved in §5.3 ("No `deleted_at`…" paragraph).
- **§5.3 drift row (row 17):** `status_reason` `expired` vs `ttl`; `expires_at` nullable; extra scope index. Resolved in §5.3 by N2.
- No step audit `.ai/analysis/pre-implement-r5-av1.md` exists. Nothing in the spec-level audit is a no-go for AV1.

## Hand-offs read

- W1b run (`.ai/runs/2026-12-11-r5-w1b-harden-reservation-commands/PLAN.md`): `rejectSourceTypes` (REF_HEAD L945, L950–952) handed to AV1.
- W2 run (`.ai/runs/2026-12-14-r5-w2-sellable-builder-alignment/PLAN.md`): no AV1 file touched; the soft-deleted-lot gap stays with a later card.

## Prerequisites on main (verified 2026-12-16 at 60340bed37)

- W1 (#10020): `wmsReservationService: asFunction(() => new WmsReservationService())` in `wms/di.ts`.
- W1b (#12308): `alreadyReleased: true` in `wms/lib/wmsReservationService.ts`; `if (result.alreadyReleased)` → `409 invalid_reservation_state` in the `wms.inventory.release` command.
- W2 (#12585): `export function computeSellableQuantities(` in `wms/lib/availabilityCalculation.ts`.
- `availability/migrations/.snapshot-open-mercato.json` holds only `availability_policies`.

## Already on main (proved, not re-added)

- RL-12: the service's `alreadyReleased` no-op and the command/route 409 (W1b). AV1 keeps both; a repeated release of a non-checkout row still answers 409 (TC-WMS-028, and a unit case).
- `wms_sales` never touches a `'checkout'` row: `releaseInventoryForCancelledOrder` loads `'order'` rows only, the confirm path reserves with `sourceType: 'order'`, and the enricher loads `'order'` rows only.
- `ReserveInventoryDialog.tsx` offers only `['manual', 'order', 'transfer']`.
- No exhaustive switch over `InventoryReservationSourceType`; the only per-value map is `RESERVATION_SOURCE_TYPE_FALLBACKS`. Proved by `yarn typecheck`.

## Implementation Plan

### Phase 1 — Code

- **1.1 AvailabilityReservation entity, snapshot validators and privacy declaration.** `data/entities.ts` per §5.3 (difference 1); `data/validators.ts` with `availabilityQuantitySchema`-style 4-place decimal helpers (positive / non-negative), the snapshot schemas and `availabilityShortfallLineSchema`; `privacy.ts` exemption. Tests: `data/__tests__/reservation.test.ts` — the reference's 7 cases on decimal quantities and five statuses, plus stock_lost, 4-place round-trip / 5-place rejection (0.0001, 2.5 accepted; 1.23456, 1e-7, negatives, non-finite rejected), warehouseIds null and string[], a shortfall line, items [] rejected.
- **1.2 availability_reservations migration, snapshot and real-Postgres migration suite.** `yarn generate` (entity id `availability:availability_reservation`), `yarn db:generate` reduced to this table (fresh timestamp), hand-added `down()`; SQL compared with the reference `Migration20261026185450_availability.ts`. Suite `migrations/__tests__/Migration<ts>_availability.integration.test.ts`: columns and nullability, three indexes with the partial predicate, unique key across statuses, same key in another organization accepted, `down` drops the table.
- **1.3 'checkout' wms reservation source type with a translated label.** Union + shared enum; `RESERVATION_SOURCE_TYPE_FALLBACKS.checkout`; five locale keys; `inventoryDisplayUi.test.ts` assertion.
- **1.4 System-only guard on wms reserve, release and allocate, with OpenAPI notes.** `ReleaseInTransactionOptions` + 4th parameter + check before `alreadyReleased`; reserve guard after the zod parse; release passes `{ rejectSourceTypes: ['checkout'] }`; allocate guard after `requireReservation`, before the 409. OpenAPI 400 entry and description sentence on the three routes. Tests: four command cases, two service cases. Confirm `buildLog` is not reached on a refused call.
- **1.5 Inventory console hides allocate and release on 'checkout' rows.** `rowActions` skips both when `row.source_type?.trim() === 'checkout'`. Test `WmsInventoryConsolePage.checkoutRowActions.test.tsx`.

### Phase 2 — Integration coverage and docs

- **2.1 Playwright TC-WMS-CHECKOUT-SOURCE-001 system-only source.** API: reserve with `'checkout'` → 400 and nothing written; a manual reservation flipped to `'checkout'` via `withClient` → 400 on `/release` and `/allocate`, row unchanged. UI: the reservations table shows "Checkout" with no Allocate or Release. Cleanup in `finally`.
- **2.2 Spec changelog entry and upgrade-notes fragment.** §18 "AV1: hold table and system-only 'checkout' source"; the fragment with the §15 AV1 line in full.

## Gate

- `yarn workspace @open-mercato/availability test`, `yarn workspace @open-mercato/availability typecheck`.
- `yarn workspace @open-mercato/core test src/modules/wms`, `yarn workspace @open-mercato/core test src/__tests__/privacy-table-coverage.test.ts`.
- `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/availability test:pg-integration` plus `jest --listTests` evidence.
- `yarn generate`; `yarn db:generate` reduced to this migration; never `yarn db:migrate`.
- `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn typecheck`, `yarn lint`, `yarn check:module-coupling --fail`, `yarn build:packages`.
- `packages/cli/src/lib/generators/__tests__/module-facts.bc-guard.test.ts` (raise a cap only if it fails).
- Playwright TC-WMS-CHECKOUT-SOURCE-001; TC-WMS-001, -002, -019, -026, -027, -028-reservation-release-replay, TC-WMS-P2-INT-07-sales-reeval unchanged.
- Shared machine (other wave-4 cards build in parallel): package-scoped test runs instead of the monorepo-wide `yarn test`.

## Risks

- Category 7 behaviour on three public routes: a `'checkout'` value never existed before, so no existing request changes; covered by the upgrade note.
- Additive union member (category 2): third-party exhaustive switches fail to compile; documented.
- New table (category 8) stays empty until AV2a.
- Open PRs touching the same files (#11084, #11294, #12644, #10896, #10724, wms i18n PRs): mechanical rebases.

## External References

None (no `--skill-url`).
