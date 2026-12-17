# CRM company identifiers

Source doc: .ai/specs/2026-10-22-crm-company-identifiers.md

## Goal

Give companies multiple tax and registration identifiers and warn about other accessible companies using the same identifier. Preserve the existing VAT ID through a primary tax identifier.

## Scope

This is the sixth independent foundation from #7820, tracked by #7700. It covers the customers module, existing company create and detail flows, upgrade and rollback guidance, and automated coverage. External providers, enrichment, lead conversion, consent, contact points and country-specific integrations remain separate.

## Implementation Plan

1. Reconcile the October identifier design with the November VAT bridge. Add normalized descriptors, scoped storage, encryption, migration and upgrade tests.
2. Implement company lifecycle integration, versioned child commands and private duplicate checks. Exercise transactional behavior and authorization.
3. Integrate the company create and detail flows, translations and tests. Verify the app, document the public surfaces and review the complete change.

## Risks

Keep original data intact when the country or lookup key is unavailable. Authorize companies before matching or counting, serialize writes on the company, and reject stale edits and unsafe undo. Test migrations only on disposable databases.

## Progress

PR: #12656

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Storage and validation

- [x] 1.1 Resolve spec review findings and define normalization and validation — f7a13cedee
- [x] 1.2 Add the company identifier entity, migration, privacy rules and VAT upgrade — 7c064ab423

### Phase 2: Commands and API

- [x] 2.1 Preserve identifiers through company writes and replay — f7e0cdf42c
- [x] 2.2 Implement serialized identifier commands, optimistic locking and effects — 8c9a7fc019
- [x] 2.3 Expose scoped CRUD and duplicate preview with OpenAPI — a10d09d9ca

### Phase 3: User experience and verification

- [x] 3.1 Add localized company drafts and the identifiers detail tab — 04ea494270
- [x] 3.2 Cover API, storage and browser paths and document the upgrade — 15432c3540
- [x] 3.3 Run validation and resolve independent review findings — e0ada29604

### Validation handoff, 2026-12-17

All 130 package builds and 367 tests in 22 changed unit suites passed locally. The regenerated shared inventory passed its consistency check. No independent review findings had been submitted at handoff. Independent review, hosted CI, database and browser integration, and human QA remain outstanding. The checkboxes record implementation and local validation only.
