# Execution Plan — r5-ch4a-submit-saga-order-creation

**Date:** 2026-12-31
**Slug:** r5-ch4a-submit-saga-order-creation
**Branch:** feat/r5-ch4a-submit-saga-order-creation
**Base:** `origin/main` at `4d77d77764` (CH3 #14193 merged as `b399284cd4`, AS3 #14570 `4d77d77764`; CH2b #14020, CH1a #12586, CH1b #13102, CA3 #12950, CA7 #13852, SA4a–SA4d, AV2a/AV2b/AV3, PR1a/PR1b on main)
**Source spec:** .ai/specs/2026-03-19-checkout-simple-checkout.md (v2.4.21) — §3.3, §3.4, §4.1, §4.3, §4.5, §6, §7.1–§7.5, §9.2, §10, §10.1, §11, §12.1 (slot / reopen paragraphs), §14a, §15 R40, §16, §17 CH4, §21; cart spec §3.1a and §9.1; SPEC-055 Release 5 C5; availability contract
**Re-landing plan:** step CH4a of `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` (untracked, primary checkout; R1–R14; §7.3 RL-80…RL-83, RL-86; §7.8); wave-9 pack part `.ai/plans/wave9-parts/CH4.md` (primary checkout)
**Reference implementation:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc` (`commands/submit.ts`, `lib/payLinkCartSeed.ts`, `commands/__tests__/submit.test.ts`)
**Tracking issue:** #14189 (wave 9)

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec text: wave-9 pack CH4 docs prerequisites 1–8 | inline | done | 6e66eea78d |
| 1 | 1.2 | Schema and plumbing: attempt entity + migration, privacy/data-exit, table inventory, submit input schema, session-event allowlist, §3.4 sales gate | inline | done | aad9f773e6 |
| 1 | 1.3 | Libraries: checkpoints, pending-event delivery, pay-link slot + RL-86 recount, stale-holder release, ops notification | inline | done | d9ae7fb9d2 |
| 2 | 2.1 | checkout.session.lock: preconditions, step 0, step 1, step 2 with the D-CH4-3 evaluation | inline | done | aebb5f8414 |
| 2 | 2.2 | checkout.session.reserveStock: step 3 | inline | done | 29f09d7515 |
| 2 | 2.3 | checkout.session.createDocument: step 5a–5e | inline | done | 5f790d5440 |
| 2 | 2.4 | checkout.session.finalize: step 6a and 6c | inline | done | f59959d55d |
| 2 | 2.5 | checkout.session.compensate / fail and the lib/submitSaga.ts orchestrator | inline | done | 8fd0d86b6a |
| 2 | 2.6 | Checkpoint 1 fix: `isModuleEnabled('sales')` guard on the ops-notification order link (coupling R2) | inline | done | 80b1a60082 |
| 3 | 3.1 | Real-Postgres suites: checkout submit saga and promotions outer transaction | inline | done | af88d40eac |
| 3 | 3.2 | Guards, generate, upgrade-notes fragment | inline | done | fb71d06887 |
| 3 | 3.3 | Checkout spec §21 entry (CH4a implemented) | inline | done | 426d152f86 |
| 3 | 3.4-review-fix | Review fixes: the order-create payload sales accepts, an exhausted resume cancels the found order, cancel conflicts, the slot-pin guard | inline | done | 0ec602d7f0 |
| 3 | 3.5-gate-fix | Final gate: register the checkout dispatchers of `sales.orders.create` / `.update` in the command-replay coverage inventory | inline | done | (this commit) |

Prompt Step N maps to row N in table order (prompt Step 1 = 1.1 … Step 11 = 3.3).

## Goal

The B.4 submit saga up to the `finalized` checkpoint as the §11 step commands plus one orchestrator: lock the cart, check the snapshot and the sales-computed payable, reserve stock, create the order directly with `sales.orders.create` under the attempt's creation key, check the persisted totals, commit the stock, register promotion usage and consume codes in one transaction, and compensate every failure through §7.3. Inert until the CH5a route.

## Scope

Package `checkout` (new entity + migration, validators, step commands, `lib/submitSaga.ts`, checkpoint/pending-event/slot/stale-holder/ops-notification libs, the RL-86 recount in `commands/links.ts`, the §3.4 sales gate, notification type + renderer + i18n ×5), a test-only real-Postgres suite in `packages/promotions` (D-CH4-4 = A), the shared table inventory row, the notification docs page, the checkout spec, one upgrade-notes fragment, R8 guard rows only if they fail.

## Non-goals

Step 7 (payment session, lock extension, `awaiting_payment`), the lost-lock reversal, the §4.4 `checkout_transactions` columns, link-less `transactions.ts`, #8821 (CH4b); the submit route, replay, return URLs, payment dispatch and recording (CH5a); recovery workers and the pending-events sweep (CH5b); checks 8–10, credit, quote and on-account step 8 (CH6a); approvals (CH6b); any source change in `packages/cart`, `packages/core/src/modules/sales`, `packages/availability` or `packages/promotions` (only the D-CH4-4 test file).

## Owner decisions

- **D-CH4-1 = A (RL-80):** CH4a only; step 7 and the §4.4 columns are CH4b.
- **D-CH4-2 = A (RL-81):** the §11 step commands (`checkout.session.lock`, `.reserveStock`, `.createDocument`, `.finalize`, `.compensate`, `.fail`), `isUndoable: false`, run by one orchestrator in `lib/submitSaga.ts`.
- **D-CH4-3 = A (RL-82):** `appliedPromotions` for usage registration come from the submit-time `promotionsService.evaluate` (the step 2b delivery evaluation).
- **D-CH4-4 = A (RL-83):** the real promotions boundary proof is a test-only real-Postgres suite in `packages/promotions`.
- **RL-86 = A (2026-12-28):** `checkout.link.releaseReservations` recounts the session slot holds instead of zeroing the counter.
- **RL-87 = A (2026-12-31):** keep CH4a as one PR (~2,960 non-test code lines, ~2,430 tests); do not split, do not move the stale-holder release or the §3.4 sales gate to CH4b.

## Differences from the card / reference (R4, logged)

1. Direct order with `sales.orders.create` under the SA4b creation key; no quote, no `convert_to_order` (D-R5-CH1, #9390, #8413).
2. `customerSnapshot` uses the sales shape `{ customer: { displayName, primaryEmail, primaryPhone } }` (Docs prerequisite 2, #8413).
3. Totals compared as exact Money; no float, no epsilon; the reference helpers are not ported (D-R5-CH6, #9389).
4. No raw peer reads: cart, sales and promotions through their services (D-R5-CH5).
5. Per-step §11 commands + an orchestrator instead of one `checkout.session.submit` (D-CH4-2).
6. Attempt row `checkout_session_attempts` (§4.5).
7. Live-path refusals before an order exists end in `open` through the reopen claim, not in `failed` (Docs prerequisite 3).
8. Expired session → `409 session_not_open`; empty cart → `422 steps_incomplete` with `details.steps ['cart']` (Docs prerequisite 4).

9. `promotions.usage.register` / `promotions.code.use` read their scope from `ctx.auth`; the trusted system context has `auth: null`, so those two calls get a scope-only `auth` (`{ tenantId, orgId }`), the same child-scope shape `promotionsDeliveryEvaluation` already uses.
10. Step 6a (`availability.commit`) runs outside the 6c transaction; commit is keyed and idempotent, and 6c is the only transaction under the `finalized` predicate.
11. D-CH4-3 comparison scope: cart-level (`CART_DISCOUNT`) evaluated promotions missing from the snapshot are `promotion_newly_eligible`; snapshot promotion ids (adjustments ∪ appliedCodes) the evaluation no longer applies are too. Line-only effects carry no promotion id on the snapshot; the lock's re-price owns them. Compared only when the evaluation ran (`status: 'evaluated'`); a failed evaluation with snapshot promotions answers `review_required` (or `promotion_newly_eligible` when a quoted delivery discount is lost).
12. A deactivated pay link answers `409 link_usage_limit_reached` at step 0 (the slot UPDATE requires `status = 'active'`).
13. No encryption-map change: checkout encrypts nothing new; the order's buyer fields are encrypted by `sales`' own map.
14. Availability absent (`policyResolutionService` not registered): step 3 still writes the `stock_reserved` checkpoint with `skipped: true` (spec: "skipped when availability is absent: all not_tracked"); 6a is skipped too.
15. Terms acceptance: nothing configures "terms required" yet, so there is no terms precondition.
16. 5c compares the 12 amount keys from a local `Record<…, true>` list typed with `import type` from sales (`SUBMIT_AMOUNT_FIELDS`); a missing key is a mismatch. No value import of `SALES_DOCUMENT_AMOUNT_FIELDS`, so no module guard is needed for it.
17. `promotions.code.use` needs the code kind; it comes from the pricing input's `promotion.codes` (`codeTypes` on the lock result), default `static`.
18. A `document_creation_key_conflict` (a quote holds the key) is a defect: `reportError`, 500, ops notification; compensation reopens without retirement (no order of the attempt can exist).
19. An unmarked throw after step 0 (a peer bug) is still compensated, with the stage fallback (`3`, or `5a` with retirement first).
20. The ops-notification order link is guarded with `isModuleEnabled('sales')` (coupling rule R2; found at checkpoint 1, Step 2.6).
21. Nested commands get `ctx.transactionalEm` only, not `ctx.transactionLifetime` (Step 3.1). With a lifetime in `ctx` the real command bus runs them in its ambient mode, which requires handlers that call `ctx.beforeTransactionalWrite`; `availability.*` and `promotions.*` do not, so step 3 and step 6c failed with a 500 on the real bus. The availability contract §4.1b names `ctx.transactionalEm` as the caller-transaction contract; the peers read the active lifetime with `getTransactionLifetime`. Found by the real-Postgres suite (the unit harness stubs the bus).
22. Promotions boundary finding (D-CH4-4 suite): `promotions.usage.register` emits `promotions.usage.registered` and `promotions.code.use` invalidates the code's CRUD cache while the caller's transaction is still open, not after its commit (so a rolled-back 6c still emits). The suite proves the row-level guarantees (rollback: zero rows; commit: exactly one of each; budgetExceeded → caller rollback) and that the effects ran by the commit; it does not claim after-commit timing. Fixing the timing is a promotions source change (out of scope for CH4a); reported for a follow-up.
23. The existing real-Postgres suites `session.race` and `expire-checkout-sessions` gained the §3.4 `salesDocumentLookupService` stub (the same one-line gate stub the unit tests got in Step 1.2); they had not run locally before.
24. Review fix (step 5b payload): `sales.orders.create` refuses `null` on its header and adjustment keys and keeps an amount's exact digits only next to its number copy. `buildOrderCreateInput` now drops null keys (a guest cart, a missing address, delivery or payment code, a null adjustment `metadata` or `promotionId`) and gives the exact-only shipping and delivery-discount drafts their number copy (`toSalesCreatePayload`). Before, every guest order failed the sales parse and every paid delivery was persisted at 0 and failed 5c. Proved by `submit.orderPayload.test.ts`, which runs the real sales schemas and `withExactAmounts` and compares the totals; the unit and Postgres suites stub `sales.orders.create`, so the real create path end to end is still unproven here.
25. Review fix (§7.3): an order found under the creation key after the one 5c resume is now cancelled through `checkout.session.compensate` with that order id, instead of leaving the attempt `submitting` with its holds. A `409 order_status_conflict` with `cancelled` counts as done; one with any status other than `draft`/`confirmed` is not retried. The step-0 slot pin writes only a session with no slot (`link_slot_attempt IS NULL`); otherwise `500 link_slot_already_held` rolls step 0 back.
26. Known gap (review H1, spec §7.2 6c as written): 6c consumes only `snapshot.appliedCodes`. Cart leaves a code out of that list when its application row carries no amount (a delivery-only code), so such a code's usage is registered but the code is not consumed. Fixing it needs the code string of every entered code from cart (`CodeRef` lacks it), a cart change outside CH4a. Must be closed before CH5a exposes submit.
27. Not changed (review L2, L4–L6): an unlock bumps `cart.updatedAt`, so the first submit after a reopen answers `409 price_changed` once (the quote is re-checked, by design); the pending-events head removal, the recount's soft-deleted sessions and the `compensation` event after the fail transaction are recorded as follow-ups.

(More are appended as the Steps land.)

## Risks

- Size: card estimate ~1,750 code / ~2,450 tests; the prompt's R2 stop line is ~1,900 code lines after Step 8 (2.5). Hit at checkpoint 1: ~2,960 non-test code lines (excluding generated, i18n, snapshot) after 2.6; tests ~2,430. **Owner decision RL-87 = A (2026-12-31): CH4a stays ONE PR; no split; the stale-holder release and the §3.4 sales gate stay here. The run resumed at Step 3.1 and does not stop again on R2.**
- Real-Postgres suites need a throwaway database (testcontainers); Docker was available locally, so both suites ran on throwaway containers (no shared database touched).
- Shared files with open checkout PRs #14504 / #14575 (`data/validators.ts`): rebase-level only.

## External References

None (`--skill-url` not passed).
