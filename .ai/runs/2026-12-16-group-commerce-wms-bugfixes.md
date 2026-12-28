# Execution Plan: Group Commerce & WMS Bug Fixes

## Goal

Consolidate 12 validated older `open-mercato-maintenance[bot]` Commerce & WMS bugfix PRs (closing 12 open issues) into a single clean, conflict-free, fully verified PR against `origin/main` while honoring current `main` architecture (`packages/availability`, `packages/cart`, `wms`/`wms_sales` decoupling, `#12488` tenant/org scoping, `#12307`/`#12308`/`#12584` durability/idempotency).

## Scope

- **Phase 1 — Checkout, Sales, Availability & Catalog/Cart (6 PRs, 6 issues):**
  1. `#9546` (`Closes #7749`) — `checkout`: preserve payer fields and translate invalid publish errors.
  2. `#11005` (`Closes #7903`) — `sales`: enforce order address policy on customer changes (including `addressCustomValues` cleared on `origin/main`).
  3. `#11124` (`Closes #9248`) — `availability`: validate catalog target on policy update undo (ported to `packages/availability`).
  4. `#11363` (`Closes #11352`) + `#11364` (`Closes #11353`) — `catalog` + `cart`: refuse negative tax rates and overflowing cart price calculations (cart tests ported to `packages/cart`).
  5. `#11914` (`Closes #4699`) — `sales`: restore type checking for payment commands and preserve `canManagePayments` UI gating (reconciled with `#12307` and `#12584`).
- **Phase 2 — WMS Core Inventory, Availability & Cycle Count (4 PRs, 4 issues):**
  6. `#11920` (`Closes #11605`) — `wms`: validate inventory profile product scope.
  7. `#12412` (`Closes #11336`) — `wms`: exclude archived warehouses from availability.
  8. `#11294` (`Closes #11148`) — `wms`: reserve explicit lots and serials independently (reconciled with `#12308`, `#12488`, `#12103`; document compatibility lookup rollout/rollback).
  9. `#12506` (`Closes #12068`) — `wms`: require confirmation of the reviewed cycle-count balance (aligned with `#12488` `tenantId` scoping).
- **Phase 3 — WMS / WMS Sales Order Warehouse Assignment (2 PRs, 2 issues):**
  10. `#11077` (`Closes #11047`) + `#11991` (`Closes #11979`) — `wms` + `wms_sales`: scope sales order warehouse assignments and require a scoped sales order via an optional DI token registered in `wms_sales/di.ts` (preserving `wms` / `wms_sales` module decoupling).

### Non-goals

- Do NOT port original PRs' `.ai/runs/*`, `.ai/lessons.md`, `UPGRADE_NOTES.md`, or stray `BACKWARD_COMPATIBILITY.md` edits.
- Do NOT modify database schema or add migrations.
- Do NOT touch design-system governance files or enterprise packages.
- Do NOT close the 12 superseded PRs in this run (handled separately after live QA).

## Implementation Plan

### Phase 1: Checkout, Sales, Availability & Catalog/Cart

- **Step 1.1**: Port `#9546` (`Closes #7749`) — `checkout` payer fields preservation and translated invalid publish errors + tests.
- **Step 1.2**: Port `#11005` (`Closes #7903`) — `sales` order address policy enforcement on customer changes (including `addressCustomValues`) + tests.
- **Step 1.3**: Port `#11124` (`Closes #9248`) — `availability` catalog target validation on policy update undo in `packages/availability` + tests.
- **Step 1.4**: Port `#11363` (`Closes #11352`) + `#11364` (`Closes #11353`) — `catalog` + `cart` refusal of negative tax rates and overflowing price calculations + tests in `packages/core` and `packages/cart`.
- **Step 1.5**: Port `#11914` (`Closes #4699`) — `sales` payment command type checking (removing `// @ts-nocheck`, reconciled with `#12307` and `#12584`) and `canManagePayments` UI gating + tests.

### Phase 2: WMS Core Inventory, Availability & Cycle Count

- **Step 2.1**: Port `#11920` (`Closes #11605`) — `wms` inventory profile product scope validation, i18n keys, and tests.
- **Step 2.2**: Port `#12412` (`Closes #11336`) — `wms` archived warehouse exclusion from availability + tests and spec update.
- **Step 2.3**: Port `#11294` (`Closes #11148`) — `wms` independent reservation of explicit lots and serials reconciled with `#12308`, `#12488`, `#12103` + rollout/rollback note + tests.
- **Step 2.4**: Port `#12506` (`Closes #12068`) — `wms` cycle-count balance confirmation across API, command, wizard dialog, i18n, tests, and spec.

### Phase 3: WMS & WMS Sales Order Warehouse Assignment + Full Validation

- **Step 3.1**: Port `#11077` (`Closes #11047`) + `#11991` (`Closes #11979`) — `wms` + `wms_sales` scoped sales order warehouse assignments and DI-injected scoped sales order existence check + tests (verified against `module-decoupling.test.ts`).
- **Step 3.2**: Run full validation gate (`validation.commands`), finalize PR body/labels, run `om-auto-review-pr --autofix`, and complete handoff.

## Risks

- Reconciling `#11294` and `#12506` with recent WMS commits (`#12308`, `#12488`, `#12103`) — preserve `#12488`'s documented tenant-only vs org-scoped lookup decisions.
- Keeping `wms` decoupled from `wms_sales` for `#11077` + `#11991` — enforce via DI token in `wms_sales/di.ts` and verify with `module-decoupling.test.ts`.
- Ensuring `packages/core/src/modules/sales/commands/payments.ts` typechecks cleanly without `// @ts-nocheck` alongside `#12307` and `#12584`.
- Ensuring all new i18n keys pass `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, and `yarn i18n:check-usage`.

## Progress

PR: #12772

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Checkout, Sales, Availability & Catalog/Cart

- [x] 1.1 Port #9546 checkout payer fields and publish error translation — f0df1b3eae
- [x] 1.2 Port #11005 sales order address policy on customer changes — 8f345989b5
- [x] 1.3 Port #11124 availability catalog target validation on policy update undo — ba8844a25b
- [x] 1.4 Port #11363 and #11364 catalog and cart negative tax rate and overflow guards — 4c27290407
- [x] 1.5 Port #11914 sales payment commands type checking and UI gating — 50563b2d57

### Phase 2: WMS Core Inventory, Availability & Cycle Count

- [x] 2.1 Port #11920 wms inventory profile product scope validation — 53a0ff8b11
- [x] 2.2 Port #12412 wms exclude archived warehouses from availability — 8522805785
- [x] 2.3 Port #11294 wms reserve explicit lots and serials independently — 841a7c9df0
- [x] 2.4 Port #12506 wms require cycle-count balance confirmation — 0eea368305

### Phase 3: WMS & WMS Sales Order Warehouse Assignment + Full Validation

- [x] 3.1 Port #11077 and #11991 wms and wms_sales scoped sales order warehouse assignments — 01658f1d72
- [x] 3.2 Run full validation gate and review pass — fe0f524020
