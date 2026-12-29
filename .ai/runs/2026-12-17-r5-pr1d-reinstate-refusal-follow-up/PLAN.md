# Execution plan — r5-pr1d-reinstate-refusal-follow-up

**Date:** 2026-12-17
**Branch:** `fix/r5-pr1d-reinstate-refusal-follow-up`
**Mode:** Spec-implementation run (step PR1d of the eComm Release 5 re-landing plan, a PR1c follow-up)
**Claim run id:** `d5e2b5b1-8443-4290-b277-bc6f6022d592`
**Source spec:** `.ai/specs/SPEC-055-2026-02-23-promotions-module.md` — §Order Lifecycle Usage Subscribers ("Usage reinstatement (PR1c)", "Refusal policy" → Fence, the `promotions.usage.reinstate_blocked` table), §Data Models "PromotionUsage", §Release 5 acceptance RC6–RC8, decision D-R5-PR1
**Plan card:** `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout) §7.3 RL-20, RL-21, RL-32, §7.6; card text in `.ai/plans/wave5-parts/PR1d.md` ("Card (for plan §9.4)")
**Reference:** none to port (the reference `bdb747c36a` had the same fence); the fix comes from the #12564 review
**Tracking issue:** #12949

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | SPEC-055 amendments for RL-20, RL-21, the delete-undo revival and the order index | inline | done | 723605f38a |
| 2 | 2.1 | Refusal fence supersedes only an order that is gone or no longer live | inline | done | 3f1df4635c |
| 2 | 2.2 | One reinstate-blocked notification group per order | inline | done | c665658205 |
| 2 | 2.3 | Real-Postgres cases for the live-status fence | inline | done | fdf65113bd |
| 3 | 3.1 | promotion_usages order_id index with migration, snapshot and upgrade note | inline | done | 15d0e4377a |
| 3 | 3.2 | Mirror the promotions snapshot into the core compat copy | inline | done | af637b5e6a |
| 4 | 4.1-review-fix | Reflow the refuseRevival docblock | inline | done | ed5c971ede |

`Exec` is `inline` throughout: five small Steps that share one reading of the PR1c code, the spec and the owner decisions.

## Goal

Close the two #12564 review findings PR1c left open, before the release that ships PR1c (0.12.0): (RL-20) a move between two live statuses after the reinstate pass no longer drops the system re-cancel, so a revived order whose usage could not be reinstated never stays live with an unbacked discount and no notification; (RL-21) both refusal outcomes share one notification group per order, so a later outcome replaces an earlier one. Also: the spec text after #12644, and an index on `promotion_usages (order_id)` (RL-32).

## Scope

Paths relative to `packages/promotions/src/modules/promotions/` unless stated.

- `subscribers/order-confirmed-usage-reinstate.ts`: helper `isLiveOrderRow` shared by `reinstateUnderLock` and `assertRefusalStillWarranted`; reasons `order_not_live` | `usage_backed`; `observedStatus` removed from `ReinstateOutcome`, `refuseRevival` and the fence; docblocks.
- `subscribers/order-revived-usage-reinstate.ts`: docblock (undo of a delete).
- `lib/usageAccountingNotifications.ts`: `groupKey` `promotions.usage.reinstate_blocked:<orderId>`; docblock.
- `data/entities.ts`, `migrations/Migration<ts>_promotions.ts`, `migrations/.snapshot-open-mercato.json`: `promotion_usages_order_idx`.
- Tests: `subscribers/__tests__/order-confirmed-usage-reinstate.test.ts`, `lib/__tests__/usageAccountingNotifications.test.ts`, `subscribers/__tests__/order-usage-lifecycle-undo-redelivery.integration.test.ts`.
- `.ai/specs/SPEC-055-2026-02-23-promotions-module.md` (first commit; changelog row gets the PR number once the draft exists).
- `upgrade-notes/unreleased/2026-12-14-promotions-order-revival-reinstates-usage.md` (one sentence), new `upgrade-notes/unreleased/2026-12-17-promotions-usage-order-index.md`.

## Non-goals

- Any file under `packages/core/src/modules/sales` (cancel-guard order; the undo of `sales.orders.create` emitting no `sales.order.deleted`, #12943 note 5, SA4c candidate).
- New events, retries or schedules for live→live moves.
- Rewriting notification rows with the old `…:<outcome>` key (PR1c is unreleased; rows expire after 168 h).
- i18n keys, copy, the notification type definition, Playwright specs.
- Other §7.6 items.

## Owner decisions applied

- RL-20 (2026-12-17): the refusal is superseded only when the order is gone or no longer live; a live→live move still re-cancels and notifies.
- RL-21 (2026-12-17): `groupKey` without the outcome.
- RL-32 (2026-12-17): the `promotion_usages (order_id)` index is in this PR; `priority-high`, merge before the 0.12.0 cut.

## Implementation Plan

### Phase 1 — spec

#### Step 1.1 — SPEC-055 amendments for RL-20, RL-21, the delete-undo revival and the order index
- Apply "Docs prerequisites" 1–6 of the part file verbatim (with item 4 and changelog item (4), the index is in). Changelog row PR number filled after the draft PR opens.

### Phase 2 — behaviour

#### Step 2.1 — Refusal fence supersedes only an order that is gone or no longer live
- `isLiveOrderRow`; fence reads lock → row → `order_not_live` / `usage_backed`; drop `observedStatus`; docblocks (header, fence, refuseRevival, revived subscriber).
- Unit: flip the status-change case; new cancelled/canceled supersede case; new 409-after-live-move case; new transient-then-retry case.

#### Step 2.2 — One reinstate-blocked notification group per order
- `groupKey` without outcome; docblock; unit expectations + the one-group test; sentence in the PR1c upgrade-note fragment.

#### Step 2.3 — Real-Postgres cases for the live-status fence
- Flip the status-change case; new cancelled-before-cancel case; new sales-refuses-after-live-move case; header comment.

### Phase 3 — schema

#### Step 3.1 — promotion_usages order_id index with migration, snapshot and upgrade note
- `@Index` on `PromotionUsage`; `yarn db:generate`, keep only the index migration; snapshot; new fragment.

#### Step 3.2 — Mirror the promotions snapshot into the core compat copy
- Added at the final gate: `packages/core/src/__tests__/moved-ecommerce-modules-compat.test.ts` requires `packages/core/src/compat/migration-snapshots/promotions/.snapshot-open-mercato.json` to stay byte-identical to the promotions snapshot (precedent #12745). New migrations get no compat shim (precedent: cart, customer_groups, checkout, availability).

## Risks

- The real-Postgres suite needs a throwaway database; if none is available locally, CI is its first run (stated in the PR body).
- `yarn db:generate` may emit unrelated output from other modules; delete it (R5).
- Textual overlap with open PR #12895 in SPEC-055 (different lines).

## Differences from the plan text (R4)

- RL-20 says "gone or already cancelled"; the fence also treats a null status as not live, matching `reinstateUnderLock` (prompt "Known differences").
