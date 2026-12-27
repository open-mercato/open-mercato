# Execution Plan — r5-ca5-cart-abandonment-codes

**Date:** 2026-12-18
**Slug:** r5-ca5-cart-abandonment-codes
**Branch:** feat/r5-ca5-cart-abandonment-codes
**Base:** `origin/main` at `9dfad48fdc` (CA4a #13020 and CA3 #12950 merged)
**Source spec:** .ai/specs/2026-08-14-cart-module.md (rev 10.15) — §6 (per-cart code reservations), §7.2, §7.4, §9 (`active → abandoned`, `abandoned → active`, `active → expired`, `* → merged`), §9.1 "Codes on conversion (V9)", §11 (scope on every payload, lifecycle payload table), §12 (mark-abandoned-carts, expire-carts, "(rev 10.1 — V9, N11)"), §13 R8, §14 (`TC-CART-SWP-01`, `-02`, `-05`, `TC-CART-PROM-03`, `-04`, `TC-CART-LOCK-08`, I15), §15 (CA5 row, Gates), §16a (Event payloads), §18 (rev 10.1, 10.13, 10.15)
**Re-landing plan:** step CA5 of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; rules R1–R14; §7.3 RL-34, RL-41; wave-6 pack section 4)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`: the sweeper/worker slice of `7443c78d16`, the absorbed-cart release of `b43d5bd6a1`, the S3 scope lines on `cart.cart.merged` / `.adopted`
**Tracking issue:** #13099 (wave 6)
**Claim run id:** b69d20d5-a79c-4106-8865-d692b84bb790

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Sweepers: K9 abandonment payload, batched page reads, code release before emit (`CartSweepOptions`) | inline | done | fa252f9ffc |
| 1 | 1.2 | Workers: resolve `promotionCodeService` and pass it to both sweeps | inline | done | 9f44718153 |
| 1 | 1.3 | Merge: release the absorbed cart's codes after commit; scope on `cart.cart.merged` / `.adopted` | inline | done | fa33af235e |
| 2 | 2.1 | Real PostgreSQL: SWP-01, SWP-02 release, cross-tenant, PROM-04 end to end, SWP-05 cart half and merge release | inline | done | 893c68ee0b |
| 2 | 2.2 | Upgrade fragment and spec changelog (rev 10.16) | inline | done | 62ea537912 |
| 2 | 2.2-review-fix | Review: best-effort line count in the abandon sweep; worker resolves inside its try | inline | done | 4446c8ac17 |

`Exec` is `inline` for every Step: the run is itself a delegated session, and the Steps share `lib/sweepers.ts`.

## Goal

`cart.cart.abandoned` carries the twelve-field K9 recovery payload. A basket that is abandoned, expires, or is absorbed by a login merge releases its promotion-code reservations by `cartId`, best effort, after its transition commits. `cart.cart.merged` and `cart.cart.adopted` carry `tenantId` and `organizationId` (S3).

## Owner decisions (2026-12-18, plan §7.3 RL-41)

- **D-CA5-1 = A.** `sweepAbandonedCarts` / `sweepExpiredCarts` keep `(em, scope, now = new Date())` and take a trailing optional `options: CartSweepOptions = {}` with `codeService?: CartCodeServiceLike | null`. Without it they transition and emit as on main and release nothing. CA7 adds `approvalService` to the same type; CA8's `sweepExpiredProposals` takes it too.
- **Confirmed:** `TC-CART-SWP-05`'s cart half moves from CA8 to CA5 (spec §15 gate), so `cart.cart.merged` (`clientBroadcast: true`) now reaches staff SSE clients of that tenant and organization; undoing a merge does not re-reserve released codes.
- **Confirmed:** sweeps and merge release through `promotionCodeService` (explicit scope); CA3's conversion path keeps the `promotionsService` facade. Release before emit; `lastActivityAt` as ISO-8601.

## Differences from the card and the reference (spec wins, R4)

| # | Card / reference | This PR |
|---|---|---|
| 1 | `packages/core/src/modules/cart`; core test gate | `packages/cart/src/modules/cart`; `yarn workspace @open-mercato/cart test` |
| 2 | `commands/lock.ts` hunk and "(K11)" lock tests | Dropped: CA3 (#12950) ships `releaseConvertedCartCodes` after commit (lock.test.ts "releases the codes even when emitting the converted event fails" and the three cases after it) |
| 3 | `tryResolveCartCodeService` in `lib/adminCartScope.ts` | `tryResolve` from `@open-mercato/shared/lib/di/tryResolve` in `commands/merge.ts`, inside the best-effort try/catch (it rethrows a construction error of a registered service) |
| 4 | — | `promotionCodeService.releaseCode(em, codeId, cartId, scope)` (frozen DI token, scoped `nativeDelete` of the one `(code, cart)` reservation). Not `promotionsService.releaseCode(codeId, cartId)`: that facade needs `auth` in the container (`resolvePromotionsServiceAuthAndScope`); a worker has none and a tenant-wide sweep over many organizations must not `container.register({ auth })` per cart |
| 5 | Positional `(em, scope, codeService, now)` | D-CA5-1 = A: trailing optional `options` |
| 6 | One `CartPromotionApplication` read per swept cart | One read per page (`cartId $in`), like the line count; `releaseCartCodeReservations` stays exported for single-cart callers (merge now, CA8 later); both paths share one release loop |
| 7 | A failed release is only logged | Logged and reported: `reportTelemetryError(error, { module: 'cart', code: 'cart.code_reservation_release_failed' })` (spec §12 N11) |
| 8 | Emit, then release | Release, then emit, per cart (CA3's order on conversion, rev 10.13) |
| 9 | `lastActivityAt: Date` | ISO-8601 string: persistent subscribers receive JSON, so in-process and queued consumers see one type |
| 10 | Scope on merged/adopted in CA8 | Here (spec §15 CA5 gate, SWP-05 cart half). The `cart.proposal.*` half completes with CA8 |
| 11 | Jest only | Plus a real-PostgreSQL suite (I15) |

## Audit findings that concern this step

From `.ai/analysis/pre-implement-2026-08-14-cart-module-release-5.md`:
- **D5 / V27** — K11 on return: `extendReservation` is a no-op once the reservation is gone, so the code is dropped with `cart.promotion.no_longer_valid` and a warning; no re-reservation in Release 5. Already on main (`lib/promotionContext.ts` lapse check, `commands/cart.ts` emit after commit). This PR adds the end-to-end PostgreSQL proof (Step 2.1).
- **V9** — code release on convert (CA3, on main) and on the merge source (Step 1.3).
- **V21** — `grandTotalGrossAmount` is the generated column's decimal string (CA4a). Proven against the stored row in Step 2.1.
- **N11** — sweeper best-effort catches report the error (Step 1.1, 1.3).
- Coverage table: K9 abandonment payload (§11) → Step 1.1; K11 release on expire/abandon (§12) → Steps 1.1–1.2; "catch must reportError" → Steps 1.1, 1.3.
- No step audit `.ai/analysis/pre-implement-r5-ca5.md` exists in the primary checkout.

From the run folders: CA3 (`2026-12-17-r5-ca3-checkout-seam`, deviation 6) shipped the release on conversion; CA4a (`2026-12-17-r5-ca4a-cart-admin-api`) landed the generated `grand_total_gross_amount` column (RL-34: the column stays a decimal string).

## Already on main (proved, not re-added)

- Release on `markConverted`, after commit, best effort with reportError (lock.ts `releaseConvertedCartCodes`).
- Release on `cart.promotions.remove` and on a failed apply (commands/promotions.ts).
- D-R5-CA5 drop-on-return (`lib/promotionContext.ts` lapse check; `commands/cart.ts` emits `cart.promotion.no_longer_valid` after commit).
- Independent per-cart reservations (TC-CART-PROM-03): `CodeReservation` keyed `(code_id, cart_id)`.
- The abandon/expire race guard (re-select on this call's `resolvedAt: now`).
- Scope in the emit options of `emitCartLifecycleEvent`.
- No encryption map change (R14 n/a), no migration, no new table (privacy.ts / data-exit.ts unchanged), no new event id, ACL feature, i18n key, route or DI registration.

## Implementation Plan

### Phase 1
- **1.1** `lib/sweepers.ts`: `CartCodeServiceLike`, `CartSweepOptions`, exported `releaseCartCodeReservations(em, codeService, cart, label)`; one internal release loop (log + report, never throw); per page one `CartLine` query (`cartId $in`, tenantId, deletedAt null) and one `CartPromotionApplication` query; per transitioned cart release (when `options.codeService`) then emit. K9 payload with exactly twelve keys. `sweepExpiredCarts` gets the same page read and release; its payload stays `{ cartId }`. Tests in `lib/__tests__/sweepers.test.ts`.
- **1.2** `workers/mark-abandoned.worker.ts`, `workers/expire.worker.ts`: `ctx.resolve<CartCodeServiceLike>('promotionCodeService')` before the sweep (unguarded: cart requires promotions; a failed resolution fails the tick before any transition). Worker tests.
- **1.3** `commands/merge.ts`: after `withCartLineMutationLock` returns and before the emissions, `tryResolve(ctx.container, 'promotionCodeService')` + `releaseCartCodeReservations(em, codeService, absorbedCart, 'cart.merge')` inside a try/catch that logs and reports; skip when unregistered. `tenantId`/`organizationId` on `cart.cart.merged` and `.adopted`. `mergeUndo` unchanged. Tests in `commands/__tests__/merge.test.ts`.

### Phase 2
- **2.1** `lib/__tests__/sweepers.realCommands.integration.test.ts` on the CA0b harness; harness gains an optional `promotionCodeService` registration in `HarnessContextServices`; the suite registers `cart.merge` by importing `../../commands/merge` and passes a real `new PromotionCodeService(container)` (test-only value import).
- **2.2** `upgrade-notes/unreleased/2026-12-18-cart-abandonment-payload.md`; spec rev 10.16 entry (next free number at merge time).

## Non-goals

- awaitingApprovalSince, stale-flag rule, approval withdrawals, `approvalService`, `purgeExpiredCarts` and `purge-expired.worker.ts` (CA7).
- `sweepExpiredProposals`, `cart.proposal.expired`, proposal branches, scope on `cart.cart.purged` and `cart.proposal.*` (CA8).
- Any change to `commands/lock.ts`, `lib/promotionContext.ts` or promotions.
- Re-reserving a code when a basket returns or a merge is undone.
- A release inside `purgeExpiredCarts`.
- `reportError` on a failed lifecycle emit (spec N11 names only code release and approval withdrawal).

## Risks

- Open PR #10806 adds `requiredFeatures: []` next to `id: 'cart.merge'` in `commands/merge.ts`: one-line conflict, keep both.
- `build:app` OOM under parallel load: retry with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`.
- Real-PG suites: run only against their own testcontainers database (`OM_PG_INTEGRATION=1`); otherwise CI is their first run.
- Visible behaviour change only for `CART_INACTIVITY_WINDOW_HOURS` < 24 and merge-absorbed carts (the promotions reservation TTL is about 24 h).
