# Execution plan — r5-pr1c-usage-reinstate

**Date:** 2026-12-14
**Branch:** `feat/r5-pr1c-usage-reinstate`
**Mode:** Spec-implementation run (step PR1c of the eComm Release 5 re-landing plan)
**Claim run id:** `fae8d999-3318-4da2-96f2-8c4e9348e228`
**Source spec:** `.ai/specs/SPEC-055-2026-02-23-promotions-module.md` — §Order Lifecycle Usage Subscribers (common rules, "Usage reinstatement (PR1c)", "Refusal policy", the `promotions.usage.reinstate_blocked` table and the paragraph after it), §Code Lifecycle (`reinstateCodeUse`, "Per-customer quota"), §Promotion Usage Lifecycle (`reinstateUsage`), §Commands & Events, §Public TypeScript Contract, §Migration & Compatibility "Release 5", §Release 5 Re-landing, §Release 5 acceptance RC1–RC8, §Release 5 Lifecycle Risks RR2–RR6 and RR9, decisions D-R5-PR1, PR2, PR3, PR4, PR7, PR9
**Plan card:** `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` §9.4 "PR1c" (untracked, primary checkout) + wave-3 prompt pack §1; owner decision RL-16 (plan §7.3, 2026-12-14)
**Reference:** closed PR #8268 at `bdb747c36a` (diff base `b7b5309ccc`), old layout `packages/core/src/modules/promotions/**`

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | reinstateUsage with a locked budget re-read and origin on budget_exhausted | inline | done | 48c5a88a83 |
| 1 | 1.2 | reinstateCodeUse with cap refusals and the code.exhausted emit | inline | done | 0ef83759a5 |
| 2 | 2.1 | Notification type promotions.usage.reinstate_blocked with copy and docs | inline | done | 7b6b46f68f |
| 2 | 2.2 | Reinstate subscribers on sales.order.confirmed and sales.order.revived with the refusal policy | inline | done | a170e0cfda |
| 3 | 3.1 | Real-Postgres reinstate and refusal lifecycle cases | inline | done | 9522738d1c |
| 3 | 3.2 | TC-PROM-092 revival reinstates promotion and code usage | inline | done | 60236a4a29 |
| 3 | 3.3 | TC-PROM-093 blocked revival is cancelled again with one notification | inline | done | 250167ceb0 |
| 4 | 4.1 | SPEC-055 changelog line and upgrade-notes fragment | inline | done | fd5a59cd55 |
| 5 | 5.1-review-fix | Batch reinstate row locks, refuse only a voucher another live use holds, repair the code cache on redelivery | inline | done | ee17ce4499 |
| 5 | 5.2-review-fix | A re-cancel answered 404 counts as superseded; narrow the revival docblock; review nits | inline | done | 7ae8a87b61 |

`Exec` is `inline` throughout: every Step builds on the main session's reading of the spec, the reference, PR1b's code on `main` and RL-16; the run is eight Steps.

## Goal

When a cancelled order leaves its cancelled status (revival to any live status, or the undo of a delete), its reverted promotion usage (`PromotionUsage`) and code usage (`CodeUsage`, `Code.used`, `GeneratedCode.active`) count again. When a cap or a budget refuses that, the order is cancelled again by a system actor and staff with `promotions.usage.manage` in the order's organization are notified with an outcome-specific body. This closes RR5, which PR1b (#12387) opened.

## Scope

Paths relative to `packages/promotions/src/modules/promotions/` unless stated.

- `lib/promotion-usage-service.ts`: `reinstateUsage(em, { orderId }, scope, options?)` → `{ ok, reinstatedCount, blockedCount }`; `origin: 'register' | 'reinstate'` on `budget_exhausted`.
- `lib/code-service.ts`: `reinstateCodeUse(em, { orderId }, scope, options?)`; logger, telemetry and `emitPromotionsEvent` imports; the `promotions.code.exhausted` emit with `codeName`. `lib/types.ts`: `ReinstateCodeUseInput`, `ReinstateCodeUseResult`, `CodeExhaustedPayload`.
- `notifications.ts` (new), `lib/usageAccountingNotifications.ts` (new); i18n keys in five locales plus the byte-identical copies in `packages/core/src/compat/locales/promotions/`; `apps/docs/docs/framework/modules/notification-delivery.mdx` (promotions table, count 95 → 96).
- `subscribers/order-confirmed-usage-reinstate.ts` (new, exports `handleOrderUsageReinstate` and `OrderUsageReinstateContext`), `subscribers/order-revived-usage-reinstate.ts` (new); `yarn generate`.
- Tests: service `describe` blocks, subscriber unit suites, `lib/__tests__/usageAccountingNotifications.test.ts`, the reinstate half of `subscribers/__tests__/order-usage-lifecycle-undo-redelivery.integration.test.ts`, Playwright `TC-PROM-092`, `TC-PROM-093`.
- SPEC-055 dated changelog line; `upgrade-notes/unreleased/2026-12-14-promotions-order-revival-reinstates-usage.md`.

## Non-goals

- The reference's delivery hunks (`delivery_*` i18n keys, delivery test cases) → PR2.
- The customer_groups credit reinstate → CG5b.
- Any `sales` change (the hook, the emits, the cancel guards) — SA2a is merged (#12307).
- Re-holding stock on a revival (D-R5-RM3, unowned).
- An index on `promotion_usages.order_id` (plan §7.6 follow-up).
- `ci.yml`, `package.json` scripts (RL-2), `UPGRADE_NOTES.md` itself, generated files by hand, `external/official-modules`.

## Differences from the card (spec wins, R4)

| # | Card / reference | This PR | Source |
|---|---|---|---|
| D1 | One subscriber on `sales.order.confirmed` | Two persistent subscribers share one state-based handler: `promotions:order-confirmed-usage-reinstate` (`sales.order.confirmed`, also the undo of a delete) and `promotions:order-revived-usage-reinstate` (`sales.order.revived`, every exit from a cancelled status). Nothing on `sales.order.updated`. A revival to `confirmed` runs the handler twice; the second pass neither cancels nor notifies again | D-R5-PR4, D-R5-PR7 |
| D2 | `code-exhausted-notification.ts` and `budget-exhausted-notification.ts` raise the notification from the refusal events; single `.body` copy ("is being" returned to cancelled) | Not ported. The handler notifies after the refusal outcome: `bodyCancelled` when the cancel committed, `bodyNotCancelled` when `sales` refused it, another error failed it, or the "canceled" entry is missing; a superseded refusal notifies nobody. `restrictRecipientsToOrganization: true`, `groupKey` `promotions.usage.reinstate_blocked:<orderId>:<cancelled\|not_cancelled>` | SPEC-055 "Rules for the port"; RR4 |
| D3 | `code.exhausted` payload `{ orderId, codeId, generatedCodeId, reason, tenantId, organizationId }` | Superset `{ organizationId, tenantId, codeId, codeName, orderId, generatedCodeId, reason }`, `codeName` read from the parent `Code` | D-R5-PR2, RR6 |
| D4 | A missing `origin` on `budget_exhausted` counts as `reinstate` | A consumer treats a missing `origin` as `register`; `'register'` at the `registerUsage` call site, `'reinstate'` on a refusal | SPEC-055 §Commands & Events; audit R6 |
| D5 | Emits and cache invalidations fire inside the reinstate transaction | `reinstateUsage`/`reinstateCodeUse` take the optional trailing `{ postCommit }` of PR1b; the handler flushes after commit | SPEC-055 common rules |
| D6 | `reinstateCodeUse` locks the usage row before its `Code` | Parent `Code` rows first (ascending id), then each `CodeUsage` with `revertedAt` not null under `PESSIMISTIC_WRITE` (ascending id), then its `GeneratedCode`, as main's `revertCodeUse`. `reinstateUsage` locks the `Promotion` row, then re-reads the usage row locked with `revertedAt` not null. A row reinstated meanwhile is skipped, not refused | R10; SPEC-055 "Idempotency" |
| D7 | Scope from the payload first; literal `'canceled'`/`'cancelled'` | Trusted `ctx` pair first, payload pair only when the ctx tenant is null, never mixed; `isCancelledOrderStatus` from `@open-mercato/shared` | PR1b D1/D2; SPEC-055 common rules |
| D8 | Reinstate pass always takes the lock; the wave-3 prompt and SPEC-055 say "an order with no reverted usage returns before the lock" | An order with **no `PromotionUsage`/`CodeUsage` row at all** returns before the advisory lock (every confirmation reaches the handler). A check for *reverted* rows would skip a revival that races a revert still running under the lock (its `reverted_at` is not committed yet), leaving the usage reverted on a live order; the real-Postgres case "a revert still running when the undo lands" (reference `a27c333e8e`, a Must keep) caught it. SPEC-055 sentence amended with a dated line (Step 4.1) | R4 (Must keep wins); RC8 |
| D9 | Refusal call with `ctx.container ?? { resolve }` | `commandBus.execute('sales.orders.update', { input, ctx: { ...trustedCtx, container, beforeTransactionalWrite }, metadata: auditMetadata })`; `container` is `ctx.container`, else `buildScopedContainerFromResolve(ctx.resolve)`; a unit test pins that the real container is passed | F2 (#10018); D-R5-PR1 |
| D10 | Any refusal error rethrows | Every `409` from the re-cancel (`assertOrderCanBeCancelled`, and the recurring-order guard of #10141) = `sales` refuses: report, notify "not cancelled", acknowledge. Other errors: report, notify "not cancelled", rethrow. A notification that fails after a committed cancel is reported, not rethrown. `RefusalSupersededError` recognised by shape (`code`), not `instanceof` | RL-16 (plan §7.3, 2026-12-14); R10 |
| D11 | "Durability until SA2a", "only a manual status change triggers it" | SA2a is merged: `confirmed` and `revived` are persistent worker-delivered events with trusted scope; those caveats are dropped | SPEC-055 changelog 2026-12-11 |
| D12 | `packages/core/package.json` regex; RC8 command on `@open-mercato/core` | No `package.json`/`ci.yml` change; `yarn workspace @open-mercato/promotions test:pg-integration` already selects the suite | RL-2 |
| D13 | No Playwright | `TC-PROM-092` (RC1, RC2: `confirmed` and `on_hold`), `TC-PROM-093` (RC4) | SPEC-055 §Release 5 acceptance |
| D14 | `UPGRADE_NOTES.md` entry | Fragment under `upgrade-notes/unreleased/` | R9 |
| D15 | i18n in five locales only | Plus the byte-identical copies in `packages/core/src/compat/locales/promotions/` (#11938) | wave-3 prompt |
| D16 | Label `priority-medium` | `priority-high`: RR5 window open since PR1b (2026-12-12) | wave-3 prompt |

## Audit items for PR1c (`.ai/analysis/pre-implement-SPEC-055-2026-02-23-promotions-module-release-5.md`)

The audit's "no-go" for PR1c (Blocking 1–3, D1, D2) is resolved by SPEC-055 2.5.0 and D-R5-PR1…4; it no longer applies.

"During implementation → PR1c":
- `restrictRecipientsToOrganization: true` (D2 above).
- Emit the refusal events and the notification after the outcome, with two copies (D2, D5).
- Treat a missing `origin` as `register` (D4).
- Prove the nested command under the real container (F2) or show `resolve` is enough — F2 is merged; the real container is passed and pinned by a unit test (D9).
- Flush cache invalidations and events after the outer commit (D5).

Risks:
- R3 — a refusal cancel blocked by `assertOrderCanBeCancelled` (held payment or shipment), and since #10141 the recurring-order guard: the order stays live with an unbacked discount; the "not cancelled" notification tells staff (RL-16, D10).
- R4 — notification before the outcome / wrong copy: notify only after the outcome, one body per outcome, nobody for a superseded refusal (D2).
- R6 — `budget_exhausted` queued before the upgrade carries no `origin`: consumers treat it as `register`; no subscriber in this PR consumes it (D4).

## Implementation Plan

### Phase 1 — services

#### Step 1.1 — reinstateUsage with a locked budget re-read and origin on budget_exhausted
- `emitBudgetExhaustedEvent(..., origin)`; `'register'` at the existing call site.
- `reinstateUsage(em, input, scope, options?)`: unlocked lookup of rows with `revertedAt` not null (scoped), sorted by promotion id then id; phase 1 locks each `Promotion` (`deletedAt: null`) and re-reads the usage row locked with `revertedAt` not null (skip when gone), then re-reads `getBudgetConsumed` in `budget_currency` and refuses an overflow; phase 2 clears `revertedAt` on the accepted rows. Deferred `usage.registered` per distinct promotion and `budget_exhausted { origin: 'reinstate' }` per refused row.
- Unit tests in `promotion-usage-service.test.ts` (`$ne` in the fake's `matchesWhere`): reinstate, budget refusal, no-budget/other-currency/no-parent rows, a row reinstated meanwhile, scope, lock order, deferral, `origin: 'register'` on the register path.

#### Step 1.2 — reinstateCodeUse with cap refusals and the code.exhausted emit
- Types `ReinstateCodeUseInput`, `ReinstateCodeUseResult`, `CodeExhaustedPayload`.
- `reinstateCodeUse(em, input, scope, options?)`: lock parent `Code` rows (ascending id), re-read each `CodeUsage` locked with `revertedAt` not null (ascending id), then its `GeneratedCode`; refuse `generated_code_claimed` / `code_cap_exceeded` (counting uses reinstated earlier in the same call); phase 2 applies the flips; deferred cache invalidations and `code.exhausted` with `codeName`.
- `describe('PromotionCodeService.reinstateCodeUse')` with its `jest.mock('../../events')` header.

### Phase 2 — notification and subscribers

#### Step 2.1 — Notification type promotions.usage.reinstate_blocked with copy and docs
- `notifications.ts` (`in_app`, `warning`, `alert-triangle`, 168 h, no actions; `bodyKey` = `…bodyCancelled`).
- `lib/usageAccountingNotifications.ts`: `createUsageReinstateBlockedNotification(container, { tenantId, organizationId, orderId, outcome })` → `createForFeature` with `promotions.usage.manage`, link, source, `groupKey`, `restrictRecipientsToOrganization: true`, body override for `not_cancelled`.
- i18n: `notifications.categories.promotions`, `promotions.notifications.usageReinstateBlocked.{title,bodyCancelled,bodyNotCancelled}` in five locales + core compat copies.
- Docs map: `#### promotions` table, count 96.
- `lib/__tests__/usageAccountingNotifications.test.ts` (RC7).

#### Step 2.2 — Reinstate subscribers on sales.order.confirmed and sales.order.revived with the refusal policy
- `subscribers/order-confirmed-usage-reinstate.ts` (`handleOrderUsageReinstate`, `OrderUsageReinstateContext`, `RefusalSupersededError` with a `code` marker), `subscribers/order-revived-usage-reinstate.ts`.
- Unit tests: the reference suite adapted on `orderUsageFakeEm.ts`, plus ctx scope first, pre-check, post-commit flush, real container passed, 409 (both guards) no rethrow + "not cancelled", "cancelled" body, superseded = no notification, missing entry (notify + throw), other error (notify + rethrow), notification failure after commit (reported, not rethrown), cross-tenant and cross-organization; `order-revived-usage-reinstate.test.ts`.
- `yarn generate`.

### Phase 3 — proofs

#### Step 3.1 — Real-Postgres reinstate and refusal lifecycle cases
- Extend `order-usage-lifecycle-undo-redelivery.integration.test.ts`: the reference's eight reinstate and refusal cases and the tight-pool reinstate control, plus a `sales.order.revived` case and a both-events revival that cancels once and notifies once. Stand-in `sales_orders` and dictionary tables; stand-in `sales.orders.update` on the real `CommandBus`.

#### Step 3.2 — TC-PROM-092 revival reinstates promotion and code usage
- Register usage and use a code over HTTP for a real order, cancel it, revive it to `confirmed` (and an `on_hold` variant): usage and code count again. Own fixtures, cleanup in `finally`; `__integration__/helpers/db.ts`.

#### Step 3.3 — TC-PROM-093 blocked revival is cancelled again with one notification
- Cancel order A, redeem its single-use code on order B, revive A: A ends cancelled, one `promotions.usage.reinstate_blocked` notification linking to A.

### Phase 4 — docs

#### Step 4.1 — SPEC-055 changelog line and upgrade-notes fragment
- Dated changelog row "Release 5 re-landing step PR1c implemented" listing D1–D16 and the RL-16 rules.
- `upgrade-notes/unreleased/2026-12-14-promotions-order-revival-reinstates-usage.md`.

### Phase 5 — review fixes (`om-auto-review-pr`, review on 2026-12-14)

#### Step 5.1-review-fix — Batch reinstate row locks, refuse only a voucher another live use holds, repair the code cache on redelivery
- `reinstateUsage`: one ordered `SELECT … FOR UPDATE` for the `Promotion`s, then one for the usage rows (the PR1b review asked for this shape).
- `reinstateCodeUse`: one ordered locked query each for `Code`, `CodeUsage`, `GeneratedCode`; `generated_code_claimed` only when another live `CodeUsage` holds the voucher (a voucher left inactive by deleting its parent code is reinstated, D-R5-PR9); every call invalidates the cache of the order's codes, as `revertCodeUse` does.

#### Step 5.2-review-fix — A re-cancel answered 404 counts as superseded; narrow the revival docblock; review nits
- A `404` from `sales.orders.update` (order deleted before the re-cancel) is acknowledged like `RefusalSupersededError`: no notification.
- Handler docblock: the undo of a delete emits `sales.order.confirmed` only for a restored `confirmed` order (sales gap, follow-up).
- `code.exhausted` label, Korean copy, a unit-test name, `Promise<unknown>`.

## Risks

- Diff size: estimate ~750 code / ~2,100 tests; stop and split at ~1,500 code lines (PR1c-a services, PR1c-b the rest).
- A revival to `confirmed` delivers two events: a refused row emits `code.exhausted`/`budget_exhausted` once per pass (at-least-once), while cancel and notification happen once (fence + `groupKey`).
- `promotion_usages` has no index leading with `order_id`; the pre-check runs on every confirmation (plan §7.6 follow-up).
- Playwright needs a fresh ephemeral env; the persistent events run in the worker, so the specs poll with a bounded timeout.
- Open PR #12263 edits the same promotions i18n files and core compat copies; merge `main` in if it lands first.

## External References

- None (`--skill-url` not passed).
