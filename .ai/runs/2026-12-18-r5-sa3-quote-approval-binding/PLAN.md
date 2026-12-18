# Execution plan — r5-sa3-quote-approval-binding

**Date:** 2026-12-18
**Branch:** `feat/r5-sa3-quote-approval-binding`
**Mode:** Spec-implementation run (step SA3 of the eComm Release 5 re-landing plan)
**Claim run id:** `b079695b-42d4-46fd-87e2-2cf9261bb3fe`
**Consumer specs:** `.ai/specs/2026-03-19-checkout-simple-checkout.md` §8.2 item 5, §8.6, §21; `.ai/specs/2026-08-14-customer-groups-and-b2b-terms.md` §5.6, §6, §18; `.ai/specs/2026-08-14-cart-module.md` §9a.1, §9a.4, §9a.6 (read only).
**Plan card:** `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` §9.5 "SA3" and `.ai/plans/wave6-parts/SA3.md` (primary checkout, untracked).
**Reference:** closed PR #8268 at `bdb747c36a`, diff base `b7b5309ccc`; commits `9bc406208d` (gate), `4a4309ff66` (page message), `2efd2b45b8` (protected column, trusted creator, transaction EM, legacy fail-closed), `f60f629db5` (goods-only basis, #8818).
**Owner decisions (2026-12-18):**
- DEC-SA3-1 / RL-10 = **B, total ceiling**. A quote that requires approval is acceptable while its grand total gross is at or below the approved `amountGross` plus the delivery charge the quote was created with (`quotedShippingGross`, null counts as 0). Otherwise `409 quote_requires_approval`. `Fixes #9084`.
- DEC-SA3-2 / RL-37 = **reference for now, overridable later**. The cart withdraws the pending approval when it converts to a quote (cart §9a.4 "Converted"), so such a quote fails closed at the buyer link and staff convert it. CA7 adds a DI-replaceable withdrawal policy (default withdraw) so an app can keep the approval alive. Nothing changes in this PR: the gate reads the approval live under both answers.

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Spec amendments: checkout §8.6 and §21, customer-groups §5.6 and §18 | inline | done | 375f63bfa5 |
| 1 | 1.2 | Schema: SalesQuote.approvalRequirement, migration, snapshot | inline | done | 8ac84612b2 |
| 1 | 1.3 | lib/quoteApprovalRequirement.ts and lib/quoteApprovalLookup.ts with unit tests | inline | done | aec67dc7e4 |
| 1 | 1.4 | sales.quotes.create binds the requirement; update strips the claim; snapshot, restore, redo and duplicate | inline | done | 5508a1fc44 |
| 2 | 2.1 | The gate in POST /api/sales/quotes/accept: 409 quote_requires_approval, OpenAPI, i18n | inline | done | 1c97f62d87 |
| 2 | 2.2 | Public quote page shows the server's refusal message | inline | done | 87d67e4967 |
| 2 | 2.3 | Playwright spec TC-SALES-R5-SA3 | inline | done | ccf78e2448 |
| 2 | 2.4 | Upgrade-note fragment | inline | done | 2a97eb1de7 |
| 2 | 2.5 | Checkpoint fix: resolve the approval reader only for a quote that carries a requirement | inline | done | 7bfa64e1a1 |
| 3 | 3.1-review-fix | Review fixes: page refusal only for 4xx, legacy flag kept gated across updates, lookup-throw test, drop inline comment and cast | inline | done | e2f6bb8cbf |

## Goal

`sales.quotes.create` takes `metadata.pendingApproval = { required, approvalId }` only from a trusted system caller (`systemActor === true && !auth`) and records it, with the approval's subject, the approval's company, the quote's buyer and the quote's delivery charge at creation, in the new protected column `sales_quotes.approval_requirement`. `pendingApproval` is never stored in `metadata` (create and update strip it). `POST /api/sales/quotes/accept` re-reads the approval through its own locked transaction and refuses with `409 quote_requires_approval` unless the approval qualifies. The public quote page shows the server's refusal text. Inert until CH6a writes the claim.

## Scope (paths under `packages/core/src/modules/sales/` unless stated)

- `data/entities.ts`: `SalesQuote.approvalRequirement` (`approval_requirement`, jsonb, nullable); migration + snapshot (the column only).
- `lib/quoteApprovalRequirement.ts` (new): `quoteApprovalRequirementSchema` (+ optional `quotedShippingGross: MoneySnapshot | null`), `extractPendingApprovalClaim`, `omitPendingApprovalMetadata`, `isTrustedSystemCommandContext`, `buildQuoteApprovalRequirement`, `parseQuoteApprovalRequirement`, `evaluateQuoteApprovalGate`.
- `lib/quoteApprovalLookup.ts` (new): `createQuoteApprovalLookup(container, scope, transactionEm?)` with `tryResolve` and a local structural type.
- `commands/documents.ts`: reference hunks 1–5, 8, 10 (imports, `QuoteGraphSnapshot.quote.approvalRequirement`, `loadQuoteSnapshot`, `restoreQuoteGraph`, update strip, create binding, create metadata strip) plus K4 (redo replay) and K5 (duplicate).
- `api/quotes/accept/route.ts`: the gate and the OpenAPI 409.
- `frontend/quote/[token]/page.tsx`: the refusal message (K6).
- i18n (5 locales): `sales.quotes.accept.requiresApproval`.
- Tests: `api/__tests__/quotes.acceptance.test.ts` (extended), `commands/__tests__/documents.quote-approval-requirement.test.ts` (new), `lib/__tests__/quoteApprovalRequirement.test.ts` (new), `frontend/quote/[token]/__tests__/page.test.tsx` (extended), `__integration__/TC-SALES-R5-SA3-quote-approval-claim.spec.ts` (new).
- `upgrade-notes/unreleased/2026-12-18-sales-quote-approval-requirement.md`; the two spec amendments.

## Non-goals

- The writer of `metadata.pendingApproval` (checkout submit, quote branch) → CH6a.
- Keeping a pending cart approval alive after a quote conversion (DEC-SA3-2) → CA7 / CH6a.
- A `subject_type: 'quote'` approval or a re-approval flow for quotes (outside Release 5).
- A back-office indicator of a quote's approval requirement (plan gap, see the part file).
- Gating staff conversion (`api/quotes/convert/route.ts`): the merchant converts (checkout §8.6).
- Portal quote pages (#11589).
- Any change in `packages/customer-groups` or `packages/checkout`; no change to sales `index.ts` `requires`/`optionalRequires`.

## Known differences from the card and the reference (K1–K9)

- **K1. No import from `@open-mercato/customer-groups`.** `lib/quoteApprovalLookup.ts` declares a local `ApprovalReader` type and resolves `customerPurchaseApprovalServiceFactory` (with the transaction EM) or `customerPurchaseApprovalService` (request root, create time) with `tryResolve`. An unregistered key gives a null lookup and a required quote fails closed; a registered peer that fails to build propagates. The reference's catch-all `softResolve` is not ported.
- **K2. Money and exact decimals (RL-13).** The proof view keeps `amountGross: Money`; the gate compares `serializeMoney(amountGross)` as exact decimals (`compareDecimals`, `addDecimals`), currency code must equal the quote's. No `Number()` anywhere.
- **K3. Basis = DEC-SA3-1 B.** At create the requirement records `quotedShippingGross`, a `MoneySnapshot` of the create calculation's shipping gross (`resolveExactDecimal(totals.shippingGrossAmountExact, totals.shippingGrossAmount)`) in the quote currency, built with `resolveMoney` + `snapshotMoney`; null when there is no shipping. At acceptance: `grandTotalGrossAmount ≤ approval.amountGross + quotedShippingGross`. The totals-snapshot subtraction of option A (`f60f629db5`) is not ported.
- **K4. Redo keeps the requirement.** `DocumentCreateReplay.approvalRequirement` is filled from `after.quote.approvalRequirement`; with a replay, execute uses it verbatim and never re-evaluates the claim. A redo without an `after` snapshot runs a fresh create (no trusted caller → null): known limitation, only logs written before this PR lack the field.
- **K5. Keyed duplicate.** The requirement is built after the `findRecordedDocumentCreation` fast path, so a duplicate never reads an approval. It is built after the create calculation (it needs the shipping gross) and assigned to the quote before the transactional persist; the card's "before em.create" is met in substance (built before anything is written).
- **K6. Public page.** `acceptError` becomes `{ kind: 'started' } | { kind: 'failed'; message }`; the message is `err.message` unless empty or `[internal]`-prefixed, else `sales.quotes.public.acceptFailed`; telemetry reported for the fallback case only; 404 load path unchanged.
- **K7. Tests into existing files** (acceptance suite extended, never replaced).
- **K8. Upgrade note is a fragment.**
- **K9. Issues.** `Fixes #8818` (an approved 615.00 cart, a 620.00 quote with 5.00 shipping, accepted). `Fixes #9084` (shipping raised past the ceiling → 409; lowered → 200; goods lowered and shipping raised within the ceiling → 200). #8665 already fixed by #10141 (proved by `page.test.tsx` "…(#8665)").

## Caller audit (Step 1.4)

Every caller of `sales.quotes.create` on `11061c44e4` (`grep -rn "sales.quotes.create"` over `packages/` and `apps/`, tests excluded):
- `api/quotes/route.ts` (POST /api/sales/quotes): an authenticated staff request; `ctx.auth` is set, so the claim is never trusted and is stripped (Playwright case a/b).
- `inbox-actions.ts` (inbox_ops `create_quote`): builds `metadata` server-side with `buildSourceMetadata(action.id, action.proposalId)`, never from the proposal payload, and `executeCommand` (`inbox_ops/lib/executionHelpers.ts`) always sets `auth` (falls back to the action's user). It never runs as `systemActor` and never forwards `pendingApproval`.
- `commands/documents.ts`: only the redo path, which replays the logged requirement (K4).
- No caller builds `buildTrustedCommandContext({ actorType: 'system' })` for `sales.quotes.create` yet; CH6a is the first.

## Decisions

- K6 detail: `raiseCrudError` turns a response without an `error` body into `Request failed (<status>)`. That text is treated like an `[internal]` one (generic copy + telemetry), so the page never shows untranslated client fallback text.
- data-exit: `approval_requirement` is not added to the `sales:sales_quote` GDPR-return allowlist (an internal verdict of IDs, like `metadata`, which is not exported either).

## Risks

- `#12879`, `#12772`, `#10110`, `#10806`, `#11588`, `#11589` touch the same files; the textual overlap is resolved by whichever merges second (snapshot regenerated with `yarn db:generate`).
- Unlocked approval read (review finding, declined): the gate reads the approval through the acceptance transaction without a row lock. `approved` is terminal in customer_groups (decide and withdraw only move a `pending` row; approved rows never expire), so a concurrent change can only turn a `pending` read into `approved` later. That race fails closed (409, the buyer retries); it cannot let an unapproved quote through.
- No real-Postgres suite: the step adds no lock or CAS. The approval read joins the accept route's existing locked transaction (asserted by the unit test: the factory is called with `trx`); CG6's own suite proves the service.
