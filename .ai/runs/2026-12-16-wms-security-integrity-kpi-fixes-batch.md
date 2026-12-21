# Execution Plan: WMS Security, Location Integrity, KPI & UI Fixes Batch (15 PRs)

## Goal

Consolidate 15 verified, still-relevant open WMS bug-fix and security-fix PRs into a single clean, conflict-free PR against `main`, preserving full original author credits, resolving all cross-PR and `main` conflicts, passing the full validation gate, CI, automated review (`om-auto-review-pr` with autofix), and automated browser QA (`om-auto-qa-pr`), and then closing the superseded PRs.

## Scope

All 15 consolidated PRs are scoped to `packages/core/src/modules/wms/` (plus `.ai/specs/2026-04-15-wms-phase-1-core-inventory.md` and generated module registries):

- **Phase 1 — Security & Permission Hardening (4 PRs):**
  - `#12760` (`open-mercato-maintenance[bot]`, closes #12727): refresh the putaway queue on organization switch (`security`)
  - `#11294` (`open-mercato-maintenance[bot]`, closes #11148): reserve explicit lots and serials independently (`security`, reconciled with `main` #12308 savepoint and #12488 tenant-only bucket lookup)
  - `#9768` (`RafalDev4You`, closes #9766): hide configuration row actions without manage permissions
  - `#9858` (`pcbeingused33`, closes #9769): keep lot and SKU views usable when catalog variant access is forbidden
- **Phase 2 — Location Hierarchy & Stock-Protection Invariants (7 PRs):**
  - `#12703` (`AHKSammich`, closes #12510): translate parent-location wrong-warehouse error and return stable code
  - `#12509` (`AHKSammich`, closes #12508): refuse location parent cycles
  - `#11631` (`AHKSammich`, closes #11630): refuse archiving a location that still holds stock
  - `#11624` (`AHKSammich`, closes #11608): refuse moving a stocked location to another warehouse
  - `#11617` (`AHKSammich`, closes #11609): refuse moving a location with child locations to another warehouse
  - `#11681` (`AHKSammich`, closes #11680): stop receive, move, adjust, and cycle count from adding stock to an inactive location
  - `#11811` (`AHKSammich`, closes #11787): refuse deleting a catalog variant or product that still has warehouse stock
- **Phase 3 — KPI Accuracy & Balance Export UI Fixes (4 PRs):**
  - `#12708` (`AHKSammich`, closes #12198): count variants at or below safety stock in the Reorder critical KPI
  - `#11814` (`AHKSammich`, closes #11781): stop counting never-stocked warehouses in the low-stock KPI
  - `#11481` (`AHKSammich`, closes #11452): leave staging and dock stock out of the low-stock list and dashboard count (reconciled semantically with #11814)
  - `#12717` (`AHKSammich`, closes #12716): export every balance row from location, SKU, and lot detail pages (reconciled with #9858 and `main` #9453)

### Non-goals

- Database schema changes or new migrations (none of the 15 PRs alter DB schema).
- Design-system governance files or unrelated modules outside `packages/core/src/modules/wms`.

## Risks

- Semantic conflict between `#11481` (staging/dock balances contribute 0) and `#11814` (never-stocked warehouses skipped) in `computeLowStockCounts` — mitigated by keeping dock/staging keys present with `0` while keeping absent warehouses `undefined`.
- `#11294` overlaps `main` `#12308` (savepoint replay) and `#12488` (tenant-only `findExactBalanceForUpdate`) — mitigated by preserving both `main` invariants and dropping the stale `shared.ts` hunk.
- `#11631` interacts with `#11624`'s `delete.undo` test — mitigated by updating the test fixture to seed/restore cleanly without violating `#11631`.
- `#11811` adds `commands/interceptors.ts` (auto-discovered) — mitigated by running `yarn generate`.

## Implementation Plan

### Phase 1: Security & Permission Hardening (#12760, #11294, #9768, #9858)
Integrate the 4 security/RBAC PRs with conflict resolution against `main` (`#12308`, `#12488`, `#9453`), preserving co-author credits and targeted unit tests.

### Phase 2: Location Hierarchy & Stock-Protection Invariants (#12703, #12509, #11631, #11624, #11617, #11681, #11811)
Integrate the 7 location/stock-protection PRs across `configuration.ts`, `api/locations/route.ts`, `inventory-actions.ts`, `interceptors.ts`, `i18n/*.json`, and spec docs; run `yarn generate` and targeted unit tests.

### Phase 3: KPI Accuracy & Balance Export UI Fixes (#12708, #11814, #11481, #12717)
Integrate the 4 KPI/export PRs with semantic reconciliation between `#11481` and `#11814` and clean import reconciliation with `#9858`/`#9453`; run targeted unit tests.

### Phase 4: Full Validation, Code Review & Browser QA Rounds
Run the full `validation.commands` gate, run `om-auto-review-pr --autofix` and `om-auto-qa-pr` rounds (including Playwright integration/UI checks), resolve any findings or CI failures, and finalize the PR before closing the 15 superseded PRs.

## Progress

PR: #12771

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Security & Permission Hardening

- [x] 1.1 Integrate #12760 (putaway queue org-switch refresh) and #9768 (hide config row actions without manage permissions) — fe7b3a812c
- [x] 1.2 Integrate #11294 (independent explicit lot/serial reservations, preserving main #12308 and #12488) — 70b4c2e9cc
- [x] 1.3 Integrate #9858 (lot and SKU views when catalog variant access is forbidden) — 24b30337c6

### Phase 2: Location Hierarchy & Stock-Protection Invariants

- [x] 2.1 Integrate #12703, #12509, #11631, #11624, and #11617 (location parent, archive, and cross-warehouse move guards + OpenAPI + i18n) — f7e4c8f8ed
- [x] 2.2 Integrate #11681 (inactive location stock guard) and #11811 (catalog variant/product delete stock interceptor + yarn generate) — 3f48ca7be5

### Phase 3: KPI Accuracy & Balance Export UI Fixes

- [x] 3.1 Integrate #12708, #11814, and #11481 (reconciled low-stock and reorder-critical KPI calculations) — 3ca3a2f410
- [x] 3.2 Integrate #12717 (full balance CSV export on location, SKU, and lot detail pages) — 5c370a10eb

### Phase 4: Validation, Review, QA & CI

- [x] 4.1 Run full validation gate and WMS integration tests — 3a67ecc560
- [x] 4.2 Run om-auto-review-pr and om-auto-qa-pr rounds with autofix and resolve CI — 3a67ecc560
