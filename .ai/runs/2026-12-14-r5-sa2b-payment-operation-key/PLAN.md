# Execution plan — r5-sa2b-payment-operation-key

**Date:** 2026-12-14
**Branch:** `feat/r5-sa2b-payment-operation-key`
**Mode:** Spec-implementation run (step SA2b of the eComm Release 5 re-landing plan)
**Claim run id:** `affefad6-cf8b-4d1b-a3cc-1c46a5f3d57d`
**Source spec:** `.ai/specs/2026-03-19-checkout-simple-checkout.md` (v2.4.15): §7.2 "Payment recording", "Payment operation key", "Fencing at the write boundary" row 1; §14a row 6 and upgrade step 1; §15 R21, R25, R28, R34; §16 "Fencing after takeover" and "Payment operation key compatibility (R28)"; §16 cross-module `sales` row (operationKey part); §17 CH5a prerequisites; changelog v2.4.3, v2.4.4
**Plan card:** `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` §9 "SA2b" (untracked, primary checkout) + wave-3 prompt pack §4; owner decision RL-6 (plan §7.3): opt-in key

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Schema: operation_key column, partial unique index, ledger entity, migration and privacy entry | inline | done | 57f58aac97 |
| 1 | 1.2 | Ledger helpers: read, retire and re-link a payment operation key | inline | done | 72f3422f98 |
| 1 | 1.3 | Keyed sales.payments.create: fast-path read, ledger insert, duplicate and 409 answers | inline | done | 11f3d017f5 |
| 1 | 1.4 | Keep the ledger in step on undo, redo, delete and the order-graph paths | inline | done | 3050ab712b |
| 2 | 2.1 | Real-Postgres proof of the operation key (parallel creates, undo, redo, delete) | inline | done | ea044f33cd |
| 2 | 2.2 | Playwright API spec TC-SALES-R5-SA2b | inline | done | d3de290676 |
| 2 | 2.3 | Upgrade note fragment and spec changelog line | inline | done | 05b646a602 |
| 3 | 3.1-review-fix | Review fixes: order-graph restore outside the identity map, currency check order, moved keyed payments, null key | inline | done | 97497ab31e |

## Goal

`sales.payments.create` and `POST /api/sales/payments` accept an optional `operationKey`. With a key, the command records at most one payment per `(order, operationKey)`, enforced atomically by two unique indexes, and reserves the key for life in a never-deleted ledger, so checkout (CH5a) can record one gateway payment once. Without a key the command behaves exactly as on `main`.

## Scope

- `data/validators.ts`: `operationKey: z.string().trim().min(1).max(191).optional()` on `paymentCreateSchema`; `paymentUpdateSchema` built from `paymentCreateSchema.omit({ operationKey: true }).partial()`.
- `data/entities.ts`: `SalesPayment.operationKey` (`operation_key text null`) and the partial unique index `sales_payments_order_operation_key_unique` on `(order_id, operation_key) where operation_key is not null` (declared with `expression`, eudr pattern); new `SalesPaymentOperationKey` → `sales_payment_operation_keys` (`id`, `tenant_id`, `organization_id`, `order_id`, `operation_key`, `payment_id` null, `amount` as embedded `MoneyColumns` with prefix `amount_`, `created_at`, `updated_at`), unique `sales_payment_operation_keys_order_key_unique` on `(order_id, operation_key)`, scope index on `(tenant_id, organization_id, order_id)`; plain uuid columns, no foreign keys.
- Migration `Migration<ts>_sales_payment_operation_key.ts` + module snapshot; no data migration, no backfill.
- `privacy.ts`: `exemptTables` entry for `sales_payment_operation_keys`.
- `lib/paymentOperationKeys.ts` (new): scoped ledger read, retire (payment ids → `payment_id = null`), retire for an order's payments, re-link on restore, the two constraint names.
- `commands/payments.ts`: key read under the order lock right after the `deletedAt` check; ledger insert in the payment's transaction; 23505 caught outside the transaction with `isUniqueViolation(err, <constraint>)`, re-read on a fresh fork; `{ paymentId, duplicate: true }` with no writes, no effects, no notification, no lifecycle emit and `skipLog`; `409 payment_operation_key_conflict` (reported with `reportTelemetryError`) and `409 payment_operation_key_retired`; `statusTransition` cleared on every non-create path; undo of a keyed create and `sales.payments.delete` retire the key; `PaymentSnapshot`/`loadPaymentSnapshot`/`restorePaymentSnapshot` carry `operationKey` and re-link the ledger.
- `commands/documents.ts`: retire helper next to the three `nativeDelete(SalesPayment, { order })` sites (`sales.orders.delete`, `restoreOrderGraph`, `revertConversion`).
- `api/payments/route.ts`: `duplicate: true` in the create response and `paymentActionResponseSchema`.
- `i18n/{de,en,es,ko,pl}.json`: `sales.payments.operation_key_conflict`, `sales.payments.operation_key_retired`, `sales.payments.operation_key_currency_unresolved`.
- Tests: `commands/__tests__/payments.operation-key.test.ts` (unit), `commands/__tests__/payments.create.operation-key.integration.test.ts` (real PG), `migrations/__tests__/Migration<ts>_sales_payment_operation_key.integration.test.ts` (real PG), `__integration__/TC-SALES-R5-SA2b-payment-operation-key.spec.ts` (Playwright API).
- `upgrade-notes/unreleased/2026-12-14-sales-payment-operation-key.md`; dated changelog line in the checkout spec §21.

## Non-goals

- `salesDocumentLookupService.findPaymentByOperationKey` (§3.3) → new sales lookup card SA4a.
- Checkout's `recordGatewayPayment` (CH5a); `repair-gateway-payments` and the end-to-end undo → repair retry → redo (R34, CH5b). This step proves only the sales half.
- Any rule on `paymentReference`; recording a later capture on an authorised payment (CH5a spec gap, plan §7.6).
- `expectedStatusEntryId`, `suppressStaffNotification`, `creationKey`, `transitionId` (SA4a–SA4c).
- UI: `PaymentDialog` never sends a key.
- `sales.payments.update` moving a keyed payment to another order: unchanged (see Decisions).

## Card vs spec differences (rule R4 — the spec wins)

| Card (plan §9 "SA2b") | Spec on main / prompt pack | Followed |
|---|---|---|
| Idempotent on `(order, paymentReference)`: reuse the first payment, monotonic reconcile of `capturedAmount`/status | RL-6, spec §7.2 "Payment operation key", R28: opt-in `operationKey`; `paymentReference` unchanged and repeatable | spec |
| Migration: none; "no unique constraint" | `sales_payments.operation_key`, partial unique index, never-deleted ledger table | spec |
| Result gains `reused?`/`reconciled?` (in-process only); HTTP response unchanged | Result gains `duplicate?: true`; route adds optional `duplicate: true` | spec |
| Update-kind undo payload, `prepareSnapshotInsideTransaction` + `prepare()`, `beforeTransactionalWrite` in create, currency check moved ahead of the cancel guard | None of it (no reconcile, R2); main's validation order kept | spec |
| `sales` added to core's `test:pg-integration` regex | Already on main | main |
| `payments.create.authorizationCaptureUndo.integration.test.ts` | Replaced by the ledger undo/redo/delete cases | prompt |
| `Fixes #8423` | No caller until CH5a → `Refs #8423` | prompt |

Kept from the reference (`git diff b7b5309ccc bdb747c36a -- …/commands/payments.ts`): `skipLog` on a replay; no `created` side effects and no notification on a replay; the testcontainers harness and parallel-create shape of `payments.create.paymentReference-race.integration.test.ts`; the `*Exact` totals assertions (`03bf695530`).

## Audit findings carried

- Spec-level audit `.ai/analysis/pre-implement-2026-03-19-checkout-simple-checkout-release-5.md`, G4 row ("idempotent per `(order, paymentReference = GatewayTransaction.id)`"): predates spec v2.4.3 and is superseded by the opt-in `operationKey`.
- SA2a run `.ai/runs/2026-12-11-r5-sa2a-order-lifecycle-events/PLAN.md`: non-goal "`operationKey` (SA2b)"; Step 1.4's status-path emits in `payments.ts` must not fire on a replay, conflict or retired answer.
- Step audit `.ai/analysis/pre-implement-r5-sa2b.md`: absent in the primary checkout (checked 2026-12-14).

## Decisions

- **Money (AGENTS.md, RL-13 precedent).** The ledger amount is an embedded `MoneyColumns` (`amount_amount`, `amount_currency_code`, `amount_currency_decimal_places`), the prefix customer_groups uses. The currency is resolved with `resolveCurrency` before the transaction, only for a keyed create, so no extra pooled connection is taken while the order row lock is held. A replay never needs it. A keyed fresh create whose currency the tenant cannot resolve is refused with `400 payment_operation_key_currency_unresolved` before any write; unkeyed creates never resolve. No `.ai/money-allowlist.json` entry is needed.
- **Replay comparison.** Decimal equality of the request's exact amount with `amount_amount` (`'10'` equals `'10.00'`) and case-insensitive currency code.
- **Where the key is read.** Right after the order lock and the `deletedAt` check, before the optimistic-lock check and every other validation or write. The read is a fast path; the two unique indexes are the guard.
- **Retire and re-link.** Retire nulls `payment_id` by payment id (scoped by tenant and organization, on the transaction's em). Re-link (in `restorePaymentSnapshot`) sets `payment_id` back on the row with the snapshot's key and order whose `payment_id` is null. Old snapshots without `operationKey` leave the column untouched.
- **Order-graph paths (spec silent, clarification).** `sales.orders.delete`, `restoreOrderGraph` (delete, then recreate) and `revertConversion` hard-delete payments with `nativeDelete(SalesPayment, { order })`; each now retires the keys of the payments it deletes, and `restorePaymentSnapshot` re-links the ones it restores.
- **`sales.payments.update` moving a payment (spec silent).** Unchanged: the row keeps its key, the ledger keeps the creating order. No new refusal.
- **Unique violation without a ledger row.** Rethrown unchanged (only reachable if a keyed payment was moved by update and its target already holds the key).

## Risks

- Overlap with open PR #11914 (sales payment command typing, `payments.ts`), #11674 (wms pick/pack/ship) and #11588 (sales quotes) — textual only; build on `main`, merge `main` in if one merges first.
- Size: ~300 code / ~900 test lines planned; split line at ~600 code (SA2b-1 schema + keyed create, SA2b-2 ledger upkeep on undo/redo/delete/order graph).

## Implementation Plan

### Phase 1 — schema and command

#### Step 1.1 — Schema: operation_key column, partial unique index, ledger entity, migration and privacy entry
- validators, entities, migration + snapshot (`yarn db:generate` compared; unrelated output dropped), privacy exemption.
- Tests: validators (update strips the key, empty key rejected); migration integration test (legacy repeated references migrate; index and table exist; `down()` removes them); privacy coverage test passes.

#### Step 1.2 — Ledger helpers: read, retire and re-link a payment operation key
- `lib/paymentOperationKeys.ts` + unit test.

#### Step 1.3 — Keyed sales.payments.create: fast-path read, ledger insert, duplicate and 409 answers
- `commands/payments.ts` create path, result type, captureAfter/buildLog; route `duplicate`; i18n keys.
- Unit tests in `payments.operation-key.test.ts` (unkeyed unchanged; keyed ledger row; replay `'10.00'` after `'10'`; conflict amount/currency reported; retired; simulated 23505; no effects/notification/lifecycle emit; skipLog).

#### Step 1.4 — Keep the ledger in step on undo, redo, delete and the order-graph paths
- Snapshot type/load/restore carry `operationKey`; undo of create and delete retire; restore re-links; documents.ts three sites.
- Unit tests: undo/delete null `payment_id`; redo/undo-of-delete re-link; order-delete retire.

### Phase 2 — proofs and docs

#### Step 2.1 — Real-Postgres proof of the operation key (parallel creates, undo, redo, delete)
- `payments.create.operation-key.integration.test.ts` through the real command bus.

#### Step 2.2 — Playwright API spec TC-SALES-R5-SA2b
- Unkeyed repeated reference → two payments; keyed replay → same id + `duplicate: true`, paid total once; PUT with a key leaves it unchanged.

#### Step 2.3 — Upgrade note fragment and spec changelog line
- `upgrade-notes/unreleased/2026-12-14-sales-payment-operation-key.md`; checkout spec §21 "SA2b implemented" with the clarifications above.

### Phase 3 — review fixes

#### Step 3.1-review-fix — Review fixes: order-graph restore outside the identity map, currency check order, moved keyed payments, null key
- Blocker (independent review, confirmed on real PG): `retireOrderPaymentOperationKeys` loaded the keyed payments into the identity map after `tx.clear()`, so `restoreOrderGraph` re-created them as UPDATEs of a stale entity and the undo of an order edit failed with a 500 on any order with a keyed payment. The read now uses `disableIdentityMap: true`; a real-PG case (keyed payment → `sales.orders.update` → undo) fails without it.
- Minor: the currency 400 is checked after `currency_mismatch`, and a failed lookup (an error with a `cause`) is rethrown instead of turning into a 400.
- Minor: a keyed payment moved to another order: a 23505 on the payments index without a ledger row answers `409 payment_operation_key_conflict` (was a 500); `relinkPaymentOperationKey` falls back to the one retired row with the key. Real-PG case added (index violation recognised by constraint name on real PG).
- Nit: `operationKey: null` reads as no key (`.nullish()`).
