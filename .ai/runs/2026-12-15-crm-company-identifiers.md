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

### Review fixes and regression checks

- [x] Post-review fix — retain draft state during initial organization selection and isolate company tabs by organization and company — 5e2af65e2c
- [x] Post-review fix — publish the corresponding identifier and index changes after a company transaction commits — 8057cba4a4
- [x] Post-review fix — recheck approved company changes under the row lock and test VAT updates on PostgreSQL — 1e19aa2b62
- [x] Post-review fix — discard delayed previews and stale submissions after cross-tab organization changes — f57cc06434
- [x] Post-review fix — exercise grants with shared role and multi-organization fixtures — f44ce4dc05
- [x] Post-review fix — keep edited drafts in their original organization and permit initial tenant resolution before entry — 3660598296, 5777ca9107, 81172a2585
- [x] Repair the customer facts fixture and keep the first typed character on creation — ed6f346116
- [x] Keep long localized type names visible and test narrow layouts — 5a618cad7b, 616218e400
- [x] Test startup input, company lookup cost and VAT freshness — 0aeb5fb4f6
- [x] Put the identifier actions in the table header and load the form, editor and hierarchy tab on demand with retry — 15a2b3bf75, 6cc312cf32, d55a4bc2ff
- [x] Remove the experimental query-index changes after measuring no improvement on warm requests — f369030016
- [x] Fetch company profiles and relationship types together. Check ownership before exposing either and keep the 20-statement list limit — de8055e333, 336bbeddf0
- [x] Preserve the first edit and keyboard focus while loading the selected organization and identifier controls — 87a6db1e15
- [x] Use the hierarchy suite’s account fixture timeout for cross-organization tests and update the creator fixture for joined results — fba2e976e1, 21ca47c9ad
- [x] Apply organization checks when resolving list filters before pagination and export — 156b8b45b6
- [x] Preserve stored parent links and scope advanced company filters across organizations in both query engines — ff5abc7b60
- [x] Apply profile read policies to direct and advanced hierarchy filters, including mixed empty conditions — a2262c625c
- [x] Apply the page wrapper during lazy loading and declare the create form as a client component — 0f73c2d156
- [x] Enforce profile read and field policies in the company list and exports without exposing masked parent IDs — 2e9e3e268c

### Validation record, 2026-12-17

All 514 tests in 33 changed suites passed locally after the last profile policy correction. Tests reproduced denied profile reads, hidden lookup keys and masked parent IDs in both PostgreSQL query engines before the fixes. The 210 focused form and authorization tests passed after the client component correction. The generated table inventory passed its consistency check. The upgrade, digest repair and integration checks used disposable databases. See [PR #12656](https://github.com/open-mercato/open-mercato/pull/12656) for build, browser, review and QA results.
