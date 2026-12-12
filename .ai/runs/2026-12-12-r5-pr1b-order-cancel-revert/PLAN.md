# Execution plan — r5-pr1b-order-cancel-revert

**Date:** 2026-12-12
**Branch:** `feat/r5-pr1b-order-cancel-revert`
**Mode:** Spec-implementation run (step PR1b of the eComm Release 5 re-landing plan)
**Claim run id:** `2b581271-2c32-4ffe-b2ac-f9ee7dd3843b`
**Source spec:** `.ai/specs/SPEC-055-2026-02-23-promotions-module.md` — §Order Lifecycle Usage Subscribers (common rules + PR1b block), §Code Lifecycle, §Release 5 Re-landing, §Release 5 acceptance RB1–RB3 and RC8, §Release 5 Lifecycle Risks RR1, RR5, RR8, decisions D-R5-PR3, D-R5-PR7, D-R5-PR9
**Plan card:** `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` §9 "PR1b" (untracked, primary checkout) + wave-2 prompt pack §7
**Reference:** closed PR #8268 at `bdb747c36a` (diff base `b7b5309ccc`), old layout `packages/core/src/modules/promotions/**`

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Optional post-commit effects collector for revertUsage and revertCodeUse | inline | done | 0309af4977 |
| 1 | 1.2 | revertUsage re-reads its rows under a row lock | inline | done | dd4d070a47 |
| 1 | 1.3 | Revert subscribers on sales.order.cancelled and sales.order.deleted | inline | done | ce764704c7 |
| 2 | 2.1 | Real-Postgres revert lifecycle cases | inline | done | 52dbc834de |
| 2 | 2.2 | TC-PROM-091 order cancel frees the code and the budget | inline | done | 2d3501f0f3 |
| 3 | 3.1 | SPEC-055 changelog line and upgrade-notes fragment | inline | done | a58ba513c3 |
| 3 | 3.2-review-fix | Scope from one trusted source; drop an inline comment | inline | done | f05dcbc3be |

`Exec` is `inline` throughout: each Step depends on the main session's reading of the spec, the reference and the SA2a state on `main`; the run is six Steps.

## Goal

Cancelling or deleting a sales order reverts the order's promotion usage (`PromotionUsage.reverted_at`) and code usage (`CodeUsage.reverted_at`, `Code.used`, `GeneratedCode.active`), so the code is usable again and the promotion budget is freed (SPEC-055 RB1–RB3).

## Scope

- `packages/promotions/src/modules/promotions/lib/post-commit-effects.ts` (new): a small collector (`createPostCommitEffects()` → `{ defer, flush }`) that services accept as an optional trailing argument.
- `lib/promotion-usage-service.ts`: `revertUsage(em, input, scope, options?)` — optional `{ postCommit }` defers the `promotions.usage.reverted` emits; rows re-read under `PESSIMISTIC_WRITE` in ascending id order with `revertedAt: null`; only rows this call reverted are counted and emitted.
- `lib/code-service.ts`: `revertCodeUse(em, input, scope, options?)` — optional `{ postCommit }` defers the CRUD cache invalidations.
- `subscribers/order-cancelled-usage-revert.ts` (new, exports `handleOrderUsageRevert`), `subscribers/order-deleted-usage-revert.ts` (new): ported from the reference, adapted (below).
- Tests: `subscribers/__tests__/order-cancelled-usage-revert.test.ts`, `order-deleted-usage-revert.test.ts`, service unit tests, `subscribers/__tests__/order-usage-lifecycle-undo-redelivery.integration.test.ts` (revert-only cases), `__integration__/TC-PROM-091-order-cancel-reverts-usage.spec.ts`.
- `yarn generate`; dated SPEC-055 changelog line "PR1b implemented"; `upgrade-notes/unreleased/2026-12-12-promotions-order-cancel-reverts-usage.md`.

## Non-goals

- Reinstatement (`order-confirmed-usage-reinstate.ts`, `order-revived-usage-reinstate.ts`, `reinstateUsage`, `reinstateCodeUse`), the refusal policy, notifications, the reinstate cases of the real-Postgres suite → PR1c.
- Any `sales` change (emits, re-exports) — SA2a, merged as #12307.
- `isCancelledOrderStatus` itself: already on `main` (`packages/shared/src/lib/sales/orderStatus.ts`, from SA2a #12307); imported, not copied.
- `ci.yml`, `package.json` scripts (RL-2), `UPGRADE_NOTES.md` itself, generated files by hand, `external/official-modules`.

## Differences from the card (spec wins, R4) and from the wave-2 prompt

| # | Card / reference | This PR | Source |
|---|---|---|---|
| D1 | Scope read from the payload first, `ctx` as fallback | `ctx.tenantId`/`ctx.organizationId` first, payload only when they are null; incomplete → debug log + skip | SPEC-055 common rules; `packages/events/AGENTS.md` |
| D2 | Literal `'canceled'`/`'cancelled'` comparison | `isCancelledOrderStatus` from `@open-mercato/shared/lib/sales/orderStatus` (already on `main` via SA2a #12307 — no copy added) | D-R5-PR7, D-R5-CG10; coordinator update 2026-12-12 |
| D3 | Cache invalidations and `usage.reverted` emits fire inside the subscriber transaction | Deferred via an optional post-commit collector, flushed after `em.transactional` resolves | SPEC-055 common rules "Post-commit effects"; audit S13 |
| D4 | `revertUsage` filters `revertedAt: null` without a lock | Locked re-check (ascending id); emit/count only rows this call reverted | SPEC-055 common rules "Idempotency" |
| D5 | Card: "real-Postgres proof → PR1c"; RC8 names `@open-mercato/core` | Revert-only cases ship here (RC8 names PR1b and PR1c); run with `yarn workspace @open-mercato/promotions test:pg-integration` | SPEC-055 RC8; RL-2 |
| D6 | Card: `order-deleted-usage-revert` idle until SA2a; durable delivery only after SA2a; "no retry claims" | SA2a (#12307) merged 2026-12-11: `sales.order.cancelled`/`.deleted` are persistent with trusted scope, so the delete path is live and a rethrown error is retried by the queue. The "until SA2a" caveats are dropped | SPEC-055 changelog 2026-12-11 (SA2a); coordinator update |
| D7 | Card: `Fixes #8406` | `Refs #8406` (CG5b owns the credit half) | wave-2 prompt |
| D8 | Card: no Playwright | `TC-PROM-091` (RB1 + per-customer reuse closing #8426) | SPEC-055 RB1; wave-2 prompt |
| D9 | Card: `UPGRADE_NOTES.md` entry | Fragment under `upgrade-notes/unreleased/` | R9 (2026-12) |

## Audit items for PR1b (`.ai/analysis/pre-implement-SPEC-055-2026-02-23-promotions-module-release-5.md`)

- S4/S5 — the subscriber reads `sales_orders` (status, existence) under the advisory lock; the delete twin exists. Now in the spec (§Order Lifecycle Usage Subscribers).
- S12/D3 — retry on failure: persistent emits landed with SA2a, so report-and-rethrow now yields a queue retry.
- S13 — post-commit cache invalidation (D3 above).
- S14 — scope source: `ctx` first (D1 above).
- "During implementation": prefer trusted `ctx` scope; do not claim retry unless D3 lands (it has); one upgrade note.
- R5/RR5 — PR1c merges right after this PR, before any release.
- R8/RR8 — cancel then delete: the cancel handler skips (no row), the delete handler reverts; `sales.order.deleted` is emitted on `main` since SA2a.

## Implementation Plan

### Phase 1 — services and subscribers

#### Step 1.1 — Optional post-commit effects collector for revertUsage and revertCodeUse
- New `lib/post-commit-effects.ts`: `PostCommitEffects` type (`defer(effect)`), `createPostCommitEffects()` returning `{ effects, flush }`; `flush` runs every deferred effect in order, then rethrows the first failure.
- `revertUsage` and `revertCodeUse` accept an optional trailing `options?: { postCommit?: PostCommitEffects }`; when present, emits/invalidations are deferred, otherwise unchanged behaviour (existing callers untouched).
- Unit tests: collector order + error propagation; each service defers when given a collector and still fires inline without one.

#### Step 1.2 — revertUsage re-reads its rows under a row lock
- Inside `withAtomicFlush`, re-fetch each candidate row by id with `revertedAt: null`, scoped, under `LockMode.PESSIMISTIC_WRITE`, ascending id; set `revertedAt` only on rows re-read; return/emit only those.
- Unit test: a row reverted concurrently between the lookup and the lock is not overwritten and emits nothing.

#### Step 1.3 — Revert subscribers on sales.order.cancelled and sales.order.deleted
- Port `subscribers/order-cancelled-usage-revert.ts` (`handleOrderUsageRevert`) and `subscribers/order-deleted-usage-revert.ts` with D1–D3; `tx.execute(...)` for the order read; `revertUsage` before `revertCodeUse`; report + rethrow; comments cleaned (R11).
- Port both unit test files onto a shared fake-EM helper; add the cross-organization (same tenant) case, the `ctx`-over-payload case and a "flushes post-commit only after commit" case; the fake's `getConnection()` throws so a second-connection read fails the test.
- `yarn generate` (subscriber registry).

### Phase 2 — proofs

#### Step 2.1 — Real-Postgres revert lifecycle cases
- `subscribers/__tests__/order-usage-lifecycle-undo-redelivery.integration.test.ts`, revert-only: delete reverts; delete redelivered after the order exists again is skipped; stale cancel after revival is skipped; cancel delivered twice and concurrently reverts once; a concurrent `revertUsage` racing the handler reverts each row once; N concurrent delete reverts complete on a pool of N connections. Stand-in `sales_orders` table.

#### Step 2.2 — TC-PROM-091 order cancel frees the code and the budget
- Playwright: promotion with a budget; register usage and use a per-customer-limited code over HTTP with the real `orderId`; the same customer is refused a second use; cancel the order through `PUT /api/sales/orders`; poll until both ledgers are reverted; the budget sum drops and the same customer can use the code again (#8426). Own fixtures, cleanup in `finally`.

### Phase 3 — docs

#### Step 3.1 — SPEC-055 changelog line and upgrade-notes fragment
- Dated changelog row "Release 5 re-landing step PR1b implemented" listing D1–D6.
- `upgrade-notes/unreleased/2026-12-12-promotions-order-cancel-reverts-usage.md`.

## Risks

- PR1c must merge right after this PR, before any release (RR5): a revived order keeps its code free until then.
- An order cancelled under a status value other than `canceled`/`cancelled` is not reverted (by design).
- TC-PROM-091 depends on the events worker delivering the persistent `sales.order.cancelled`; it polls with a bounded timeout.

## External References

- None (`--skill-url` not passed).
