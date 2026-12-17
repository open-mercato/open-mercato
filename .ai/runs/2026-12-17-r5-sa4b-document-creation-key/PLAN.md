# Execution plan — r5-sa4b-document-creation-key

**Date:** 2026-12-17
**Branch:** `feat/r5-sa4b-document-creation-key`
**Mode:** Spec-implementation run (step SA4b of the eComm Release 5 re-landing plan, a new card)
**Claim run id:** `780526f1-a7d9-4b85-9fb9-b80c5eefdb03`
**Source spec:** `.ai/specs/2026-03-19-checkout-simple-checkout.md` (v2.4.16): §3.2 "→ sales", §3.3 `findDocumentByCreationKey`, §7.2 step 5 and "Document creation key", §7.3 "5a/5b with no order", §9.2, §12.1 rows `null`/`locked`/`stock_reserved`/`credit_reserved` and "Reopen fence", §14a row 26 and upgrade step 1, §15 R12/R38, §16 "Create in flight overlapping the sweeper", "Document restoration vs. retirement", "Pre-existing quote with the same external reference" (their `sales` half), §16 cross-module `sales` row; changelog v2.4.6, v2.4.7
**Plan card:** `.ai/plans/wave5-parts/SA4b.md` "Card (for plan §9.5)" (primary checkout, untracked); plan §7.5/§7.6 first bullet. Model: SA2b #12584 (`bd8f11b66b`). Tracking issue #12949.

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Schema: creationKey input, ledger entity, migration, snapshot, privacy and RLS inventory | inline | done | fa2c1da98f |
| 1 | 1.2 | Ledger helpers for the document creation key, with i18n | inline | done | aa5cdcd812 |
| 1 | 1.3 | Keyed sales.orders.create and sales.quotes.create: fast path, ledger insert, duplicate and 409 answers | inline | done | ff05ab6a03 |
| 1 | 1.4 | Keep the key in step on undo, redo, delete, undo of delete, convert-to-order and the GDPR erase | inline | done | e96a66bc59 |
| 1 | 1.5 | Command sales.documents.retire_creation_key | inline | done | 33becb8a16 |
| 2 | 2.1 | salesDocumentLookupService.findDocumentByCreationKey | inline | done | 80f3b181f2 |
| 2 | 2.2 | Real-Postgres proofs: races, undo/redo/delete, convert, erase, scope, migration, lookup | inline | done | c77e3e1463 |
| 2 | 2.3 | Playwright API spec TC-SALES-R5-SA4b | inline | done | 01a7723930 |
| 2 | 2.4 | Upgrade note fragment and spec changelog entry | inline | done | b100fabbcb |
| 2 | 2.4-review-fix | Review fix: tenant and organization scope checks in the retire command | inline | done | this commit |

## Goal

`sales.orders.create` and `sales.quotes.create` (and `POST /api/sales/orders|quotes`) accept an optional `creationKey`. With a key, at most one document is ever created per `(tenant, organization, key)`, enforced by the never-deleted ledger `sales_document_creation_keys`; a replay answers `{ id, duplicate: true }`; a removed or retired key answers `409 document_creation_key_retired`; another kind answers `409 document_creation_key_conflict`. Undo, redo, delete, undo of delete, quote conversion and the GDPR erase keep the ledger state (`created | removed | retired`) in step. The new command `sales.documents.retire_creation_key` and the read `findDocumentByCreationKey` complete the contract checkout (CH4, CH5b, CH6a) needs. Without a key nothing changes.

## Scope (paths under `packages/core/src/modules/sales/` unless stated)

- `data/validators.ts`: `creationKey` on `orderCreateSchema` / `quoteCreateSchema`, omitted from `orderUpdateSchema` / `quoteUpdateSchema`; `documentCreationKeyRetireSchema`; quote comment fixed.
- `data/entities.ts`: `SalesDocumentCreationKey` (unique scope key, partial unique by document via `expression`); `sales_orders_external_reference_hash_idx` / quote comments fixed.
- Migration `Migration<ts>_sales_document_creation_keys.ts` + snapshot (this table only); `privacy.ts` exemptTables; `packages/shared/src/lib/db/tableInventory.generated.ts` regenerated.
- `lib/documentCreationKeys.ts` (new): constraint names, violation test, scoped read, replay mapping, mark-removed, restore, conflict/retired errors.
- `commands/documents.ts`: keyed creates, `duplicate` result, removal/restoration on every path.
- `commands/documentCreationKeys.ts` (new) + `commands/index.ts` import.
- `services/salesDocumentLookupService.ts`: `findDocumentByCreationKey`.
- `api/documents/factory.ts`: `duplicate` in the create response and OpenAPI.
- `lib/privacy.ts`: erase marks keys removed.
- i18n (5 locales): `sales.documents.errors.creation_key_retired`, `sales.documents.errors.creation_key_conflict`.
- Tests (unit, real-PG, Playwright), upgrade-note fragment, checkout spec §21 entry.

## Non-goals

- SA4c items: `expectedStatusEntryId` / `409 order_status_conflict`, `transitionId`, awaited cancel enqueue (`503`), `suppressStaffNotification`.
- `sales.order.deleted` on the undo of `sales.orders.create` (#12943 note 5, SA4c candidate).
- A key on the order `convert_to_order` creates; any `packages/checkout` change; HTTP route / ACL feature / UI for the retire command; order-by-id lookup; separate order/quote totals types.

## Implementation Plan

### Phase 1 — contract and commands

- **1.1 Schema: creationKey input, ledger entity, migration, snapshot, privacy and RLS inventory.** Validators, entity, `yarn db:generate` (keep only this table), snapshot, `privacy.ts`, RLS inventory regenerated; migration integration test file comes in 2.2.
- **1.2 Ledger helpers for the document creation key, with i18n.** `lib/documentCreationKeys.ts` and its unit test; the two i18n keys in five locales.
- **1.3 Keyed sales.orders.create and sales.quotes.create: fast path, ledger insert, duplicate and 409 answers.** Fast-path read before number allocation; ledger insert right after the header flush inside the document transaction; 23505 answered from the ledger on a fresh fork; `duplicate: true` with no effects and `skipLog`; output schema; factory response + OpenAPI; redo restores instead of inserting. Unit test `commands/__tests__/documents.creation-key.test.ts`.
- **1.4 Keep the key in step on undo, redo, delete, undo of delete, convert-to-order and the GDPR erase.** Mark removed on create undo, both deletes, convert, erase; restore on undo of delete (only when the document did not exist), convert undo. Unit tests extended.
- **1.5 Command sales.documents.retire_creation_key.** Own transactions on a fresh fork; unit test `commands/__tests__/documentCreationKeys.retire.test.ts`.

### Phase 2 — read, proofs, docs

- **2.1 salesDocumentLookupService.findDocumentByCreationKey.** Reuses `loadSalesLookupDocument`; unit tests.
- **2.2 Real-Postgres proofs.** `commands/__tests__/documents.creation-key.integration.test.ts` (cases a–m of the card), `migrations/__tests__/Migration<ts>_sales_document_creation_keys.integration.test.ts`, additions to `services/__tests__/salesDocumentLookupService.integration.test.ts`.
- **2.3 Playwright API spec TC-SALES-R5-SA4b.**
- **2.4 Upgrade note fragment and spec changelog entry.**

## Card vs spec differences (rule R4 — the spec wins)

- Spec says the kind conflict is "reported with `reportError`"; the card says `reportTelemetryError` (what SA2b used). Using `reportTelemetryError` (the shared telemetry reporter behind `reportError`), as SA2b did.

## Clarifications (spec silent; logged for the reviewer)

- `sales.quotes.convert_to_order` hard-deletes its source quote → the quote's key goes `removed`; the convert undo restores it like an undo of a delete.
- The GDPR erase in `lib/privacy.ts` hard-deletes orders/quotes → their keys go `removed` in the erase transaction.
- The undo of a document update (`restoreOrderGraph`/`restoreQuoteGraph` over a live document) leaves the key untouched.
- A redo whose log entry has no `after` snapshot runs a fresh create and answers `409 document_creation_key_retired` for a removed key.
- `findDocumentByCreationKey`: a `created` row whose document cannot be loaded returns `document: null`.
- `orderUpdateSchema` / `quoteUpdateSchema` (built from the create schemas) omit `creationKey`, as SA2b did for `paymentUpdateSchema`.

## Decisions

- The ledger insert runs in phase 1 of the create's `withAtomicFlush` transaction, right after the header is persisted and flushed, before lines, totals and the totals event; a redo restores the existing row instead of inserting.
- The fast-path read runs after the scope checks and before a document number is allocated; it is a shortcut only, the unique index is the guard.
- A create that loses the unique insert re-reads the ledger on a fresh fork outside the rolled-back transaction and answers from it; an unrelated unique violation is rethrown.
- Removal uses `nativeUpdate` on the ledger only (no encrypted columns); restoration takes a `PESSIMISTIC_WRITE` read of the ledger row after the document row is written.
- The sales migration snapshot was rebuilt from main's snapshot plus only the new table, so it carries no unrelated column-order churn.

## Risks

- `commands/documents.ts` is shared with open PRs #12879, #10806, #12772, #12934, #12790 — textual overlap only.
- Split line (R2): if the code diff passes ~1,100 lines, stop and split into SA4b-1 / SA4b-2.

## External References

- none (`--skill-url` not used)
