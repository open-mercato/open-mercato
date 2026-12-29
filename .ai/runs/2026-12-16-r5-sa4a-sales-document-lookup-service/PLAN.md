# Execution plan — r5-sa4a-sales-document-lookup-service

**Date:** 2026-12-16
**Branch:** `feat/r5-sa4a-sales-document-lookup-service`
**Mode:** Spec-implementation run (step SA4a of the eComm Release 5 re-landing plan, a new card)
**Claim run id:** `3f1d2d65-2dc6-4ebf-91e3-59a3dd3e5da9`
**Source spec:** `.ai/specs/2026-03-19-checkout-simple-checkout.md` (v2.4.16): §3.3 "Peer reads go through services" (the four `salesDocumentLookupService` rows other than `findDocumentByCreationKey`); §3.4 `sales` row; §7.2 step 5 `statusEntryId` row, "Payment recording", "Payment operation key"; §14a row 6; §16 `sales` row; changelog "SA2b implemented", "SA2b review: restore ledger provenance", "SA2b review: a replay never re-validates the payment status"
**Plan card:** `.ai/plans/wave4-parts/SA4a.md` "Card (for plan §9.5)" (untracked, primary checkout); plan `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` §5, §6 R1–R14, §7.5 (first bullet), §7.6 (first and fourth bullets); D-R5-CH5, D-R5-CH1, D-R5-30, RL-6

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | salesDocumentLookupService: status entry ids, documents by external reference, payment by operation key, DI key and unit tests | inline | done | bfeb01532a |
| 1 | 1.2 | Real-Postgres proof of the lookup against the real command bus | inline | done | ab283d3833 |
| 1 | 1.3 | Upgrade note fragment and spec changelog entry | inline | done | b023e744b1 |
| 2 | 2.1-review-fix | Review fixes: a missing amount column throws instead of reading as zero; a soft-deleted line proven absent on real PG | inline | done | 1d0c725969 |

## Goal

Checkout must read `sales` data through a `sales` service, never by querying `sales` tables (D-R5-CH5). This step adds the read-only DI service `salesDocumentLookupService` with four of the five §3.3 methods: `resolveOrderStatusEntryId`, `findOrderByExternalReference`, `findQuoteByExternalReference` and `findPaymentByOperationKey`. No schema, HTTP, UI or i18n change. Nothing on `main` resolves the key yet; CH4 is the first caller, then CH5a/CH5b; SA4b extends the service with `findDocumentByCreationKey`.

## Scope

Paths relative to `packages/core/src/modules/sales/`:
- `services/salesDocumentLookupService.ts` (new): `createSalesDocumentLookupService({ em })`, exported types `SalesDocumentLookupService`, `SalesLookupDocument`, `SalesPaymentOperationKeyLookup`; one internal document projection helper (header by id, then its lines) that SA4b reuses.
- `lib/paymentOperationKeys.ts`: `findPaymentOperationKey` gains an optional third argument (find options) so the lookup can bypass the identity map. Additive; existing callers unchanged.
- `di.ts`: `salesDocumentLookupService` registered next to `paymentOrderTotalResolver`, `.scoped().proxy()`.
- Tests: `services/__tests__/salesDocumentLookupService.test.ts` (unit, mocked em) and `services/__tests__/salesDocumentLookupService.integration.test.ts` (real PG, selected by core's `test:pg-integration` regex `sales/.+\.integration`).
- `upgrade-notes/unreleased/2026-12-16-sales-document-lookup-service.md`; dated changelog entry in the checkout spec §21.

## Non-goals

- `findDocumentByCreationKey`, the `sales_document_creation_keys` ledger, `creationKey` on the create schemas, `sales.documents.retire_creation_key` → SA4b.
- `expectedStatusEntryId` / `409 order_status_conflict`, `transitionId`, the awaited cancel enqueue (`503 order_event_not_enqueued`), `suppressStaffNotification` → SA4c.
- Any change in `packages/checkout`: replacing the reference's raw reads and the §3.4 `sales` gate → CH4, CH5a, CH5b.
- Any HTTP route, ACL feature, UI or i18n key.
- A recorded amount or currency on `findPaymentByOperationKey` (owner decision 1, option (a)).

## Card vs spec differences (rule R4 — the spec wins)

| Card / prompt | Spec on main | Followed |
|---|---|---|
| Document shape adds `currencyCode` beside `totals` | §3.3: `{ id, number, statusValue, totals, lines }` | Prompt, as an additive clarification logged in the spec changelog (owner decision 2: decimal strings plus `currencyCode`, so a caller can build `Money`) |
| `canceled` falls back to a `cancelled` entry | §3.3 names `draft`, `confirmed`, `canceled` | Prompt (clarification; `isCancelledOrderStatus` accepts both) |
| By-reference read returns the newest live document | §3.3 silent on multiple matches | Prompt (clarification; `external_reference` is not unique) |
| `paymentId` of a `removed` key = ledger `original_payment_id` | §3.3 `{ paymentId, state }` | Prompt (clarification; #12584 provenance column) |
| Only four of five methods | §3.3 lists five | Prompt; `findDocumentByCreationKey` needs SA4b's ledger |
| §7.6 "four SA2b answers" | — | Only `live` and `removed` are representable on a read; `400 payment_operation_key_currency_unresolved` is create-only, the lookup answers null |
| §7.6 optional `retired_payment_id` follow-up | — | Obsolete: `original_payment_id` landed with #12584 |

No reference to port (R1 does not apply): #8268 read `sales` tables from checkout with raw Kysely (`commands/submit.ts` at `bdb747c36a`: `findExistingQuoteByExternalReference`, `resolveSalesOrderStatusEntryId`, `findRecordedGatewayPayment`, `buildOrderLineMap`, `buildQuoteLineMap`). Only their query semantics carry over. `findRecordedGatewayPayment` (by `paymentReference`) is not ported: RL-6 replaced it with the operation-key ledger.

## Audit findings carried

- Spec-level audit `.ai/analysis/pre-implement-2026-03-19-checkout-simple-checkout-release-5.md`, D5 (peer reads through DI): origin of this step.
- SA2b run `.ai/runs/2026-12-14-r5-sa2b-payment-operation-key/PLAN.md`: non-goal "`salesDocumentLookupService.findPaymentByOperationKey` → SA4a"; Decisions on retire, re-link and moved payments (a moved keyed payment stays under the creating order's ledger row).
- Step audit `.ai/analysis/pre-implement-r5-sa4a.md`: absent in the primary checkout (checked 2026-12-16).

## Decisions

- **Owner decision 1 (applied, owner may override):** `findPaymentByOperationKey` keeps the spec shape `{ paymentId, state }`. Amount and currency can be added later, additively, with the CH5a capture rule.
- **Owner decision 2 (applied, owner may override):** `totals` are decimal strings under the `SALES_DOCUMENT_AMOUNT_FIELDS` names (12 order keys, 6 quote keys), plus `currencyCode` on the document.
- **Identity map.** Every entity read passes `disableIdentityMap: true`. `findPaymentOperationKey` gets an optional options argument for it (additive). Dictionary reads stay inside `resolveStatusEntryIdByValue` (dictionaries have no encryption map).
- **Missing scope.** Every method throws an `[internal]` error when `tenantId` or `organizationId` is empty, before any read.
- **No join on `sales_payments`.** The payment lookup reads only the ledger; `orderId` is the creating order.

## Risks

- Open PRs #10305 (sales `di.ts`) and #11588 (sales quotes) overlap only textually.
- Size: ~170 code / ~520 test lines planned; stop and propose a split above ~350 code.

## Implementation Plan

### Phase 1 — service, proof, docs

#### Step 1.1 — salesDocumentLookupService: status entry ids, documents by external reference, payment by operation key, DI key and unit tests
- Service file, `findPaymentOperationKey` options argument, `di.ts` registration.
- Unit tests (mocked `findWithDecryption`/`findOneWithDecryption`/`resolveStatusEntryIdByValue`): missing scope throws; scope in every where clause; `canceled` → `cancelled` fallback only for `canceled`; unknown value → null; empty reference / non-UUID order id / blank key → null with no query; `cartLineId` null for missing or non-string; `live`/`removed` mapping with `paymentId = originalPaymentId`; key trimmed.

#### Step 1.2 — Real-Postgres proof of the lookup against the real command bus
- Status ids (seeded entries, `cancelled`-only dictionary, other org's dictionary ignored).
- Orders and quotes created with `sales.orders.create` / `sales.quotes.create`: number, status, currency, exact totals vs the create's `*Exact` totals, `cartLineId`; soft-deleted not returned; newest of two live orders; other org and other tenant → null.
- Payments: keyed create → `live`; undo → `removed` and a second create answers `409 payment_operation_key_retired`; redo → `live` with the same id; delete → `removed`; same key on another order → null until created there; other org → null; unkeyed payment never appears.

#### Step 1.3 — Upgrade note fragment and spec changelog entry
- `upgrade-notes/unreleased/2026-12-16-sales-document-lookup-service.md`; checkout spec §21 "2026-12-16 — SA4a implemented" (wording from the part file's Docs prerequisites).

### Phase 2 — review fixes

#### Step 2.1-review-fix — Review fixes: a missing amount column throws instead of reading as zero; a soft-deleted line proven absent on real PG
- Independent review (COMMENT, nits only): `toDecimalString` mapped a missing amount to `'0'`, which CH4's totals comparison would read as a real zero; it now throws an `[internal]` error naming the field (unit case added). The real-PG order case soft-deletes one line and expects the two live lines.
- Not taken: separate order/quote totals types (nit; additive narrowing, can land with SA4b); the decimal-string money waiver stays as owner decision 2.
