# Notify — 2026-12-17-r5-sa4b-document-creation-key

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-17T12:05:00Z — run started
- Brief: step SA4b — opt-in `creationKey` makes `sales.orders.create` and `sales.quotes.create` idempotent, reserved for life by the never-deleted `sales_document_creation_keys` ledger; retire command and `findDocumentByCreationKey` (wave-5 pack §7).
- External skill URLs: none
- Prerequisites on main verified: `SalesPaymentOperationKey`, `retireOrderPaymentOperationKeys`, the ledger in privacy.ts and tableInventory.generated.ts, `loadSalesLookupDocument`, `salesDocumentLookupService` in di.ts, `isUniqueViolation`, `withAtomicFlush`, `reportTelemetryError`, `sales` in core's `test:pg-integration` regex. `git grep creationKey|creation_key origin/main -- packages`: nothing.
- No step audit `.ai/analysis/pre-implement-r5-sa4b.md` exists.

## 2026-12-17T12:20:00Z — draft PR opened and claimed
- PR #12969 (draft) on `feat/r5-sa4b-document-creation-key`; three-signal lock: `refs/om-locks/pr-12969`, assignee, `in-progress`, claim comment.

## 2026-12-17T13:25:00Z — decision: where the ledger is written
- The ledger insert runs in phase 1 of the create's `withAtomicFlush` transaction, right after `em.persist(header)` and a flush, before lines, totals and the totals event. A redo (create replay context) restores the existing row instead of inserting. The fast-path read runs after the scope checks and before a document number is allocated.
- Removal uses `nativeUpdate` on the non-encrypted ledger only; restoration locks the ledger row (`PESSIMISTIC_WRITE`) after the document row is written and refuses `retired` with 409.

## 2026-12-17T13:30:00Z — checkpoint 1 (Steps 1.1–2.2)
- Targeted validation green; see `checkpoint-1-checks.md`. Real-PG suites ran against own testcontainers `postgres:16`. No UI, UI pass skipped.

## 2026-12-17T15:00:00Z — final gate run
- Gate commands ran sequentially in local mode (no compose app container). Results in `final-gate-checks.md`. `yarn test` failures are the known pre-existing set plus one load flake (`PriceEditorOmnibusRow`) that passed on rerun.

## 2026-12-17T17:00:00Z — review pass
- `om-auto-review-pr 12969 --autofix` (inherited claim). One Medium finding: `sales.documents.retire_creation_key` did not check the caller's tenant/organization. Fixed in `ef1e80b928` (2.4-review-fix) with a 403 unit test. Inline comments became JSDoc. The verdict was posted as a comment review because self-approval is blocked.

## 2026-12-17T17:30:00Z — run end
- PR https://github.com/open-mercato/open-mercato/pull/12969 flipped to ready; Status: complete. Lock released after this commit.
