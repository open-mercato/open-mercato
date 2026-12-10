# Execution plan — data-exit-gdpr-subject-export

**Date:** 2026-12-07
**Branch:** feat/data-exit-gdpr-subject-export
**Source doc:** .ai/specs/enterprise/GDPR/2026-11-25-data-exit-gdpr-subject-export.md
**Source spec:** .ai/specs/enterprise/GDPR/2026-11-25-data-exit-gdpr-subject-export.md (spec PR #10669)
**Issue:** #10673
**Claim run id:** eac0af71-a85f-4a2e-bff1-5eeb4c89163c
**Engine:** om-auto-create-pr-loop (steps: 21, --loop: no)

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Shared privacy data-class contract, identifiers, countSubject and normalization | inline | done | 0efdcd40ac |
| 1 | 1.2 | Module.privacy registry collector and CLI auto-discovery generators | inline | done | 4d42864b10 |
| 1 | 1.3 | Privacy table coverage checker, identifierKinds rule and baseline test | inline | done | 5723259bb4 |
| 1 | 1.4 | Module decoupling test for inert privacy declarations without data_exit | inline | done | cdf4c97bac |
| 2 | 2.1 | Attachments readByIds and listByRecordRefs seam plus attachments privacy handler | inline | done | 2977c35385 |
| 2 | 2.2 | Entities privacyIdentifierKind schema, entitiesPrivacyService and decrypting identifier resolver | inline | done | 8cb139c7d4 |
| 2 | 2.3 | Auth module privacy declaration and authPrivacyHandler | inline | done | d38f5c2ac2 |
| 2 | 2.4 | Customers module privacy declaration and customersPrivacyHandler | inline | done | 1802ee6305 |
| 2 | 2.5 | Customer accounts module privacy declaration and customerAccountsPrivacyHandler | inline | done | 9a38743f37 |
| 3 | 3.1 | Data exit subject run schema, migration, encryption map and data_exit privacy handler | inline | done | 95b82eb2f0 |
| 3 | 3.2 | Subject masking, registry, resolver, estimator and DSR audit logging | inline | done | 85ea02751e |
| 3 | 3.3 | Subject export executor, subject.json archive layout and worker branch | inline | done | 2c2e408631 |
| 3 | 3.4 | Subject API routes: identifier-kinds, resolve and estimate | inline | done | 2df1641b93 |
| 3 | 3.5 | Extend data_exit runs, detail, resume and download routes for subject runs | inline | done | aa61812cb3 |
| 3 | 3.6 | Data exit list and detail page support for subject runs | inline | done | 2dd4d87073 |
| 4 | 4.1 | Entities FieldDefinitionsEditor injection spot for custom field definition fields | inline | done | 8f579b1d96 |
| 4 | 4.2 | Data exit injection widget for custom field privacyIdentifierKind | inline | done | 25df485344 |
| 4 | 4.3 | GDPR subject export page with identifier lookup, confirmation and dry run | inline | done | ebdc242a4c |
| 4 | 4.4 | Complete i18n translations across en, pl, de, es and ko locales | inline | done | bb24d72993 |
| 5 | 5.1 | Playwright integration tests TC-DXGDPR-001 through TC-DXGDPR-004 | inline | done | e87302c822 |
| 5 | 5.2 | Official documentation for GDPR subject export and privacy contract | inline | done | 12553f0643 |

## Goal

Ship Enterprise GDPR subject export inside `data_exit` together with the OSS `privacy.ts` data-class contract, root module exporters (`auth`, `customers`, `customer_accounts`), `entities` custom-field identifier resolution (`privacyIdentifierKind`), `attachments` read seam, interactive dry-run & confirmation UI, Playwright integration tests, and official documentation.

## Scope

- **OSS Contract & Discovery (Phase 1):** `@open-mercato/shared/modules/privacy` types/zod/normalization, `Module.privacy` + `getPrivacyDeclarations`, CLI `privacy.ts` auto-discovery across all registry emitters, `@open-mercato/shared/modules/privacy-coverage` + monorepo coverage test with baseline and `identifierKinds` rule, decoupling test asserting OSS boots without `data_exit` and never resolves `data_exit*` DI keys.
- **Root Modules, Entities & Attachments (Phase 2):** additive `readByIds` + `listByRecordRefs` on `attachmentService` + `attachments/privacy.ts`; `entities` `privacyIdentifierKind` config schema/DSL + `entitiesPrivacyService` + `entitiesPrivacyHandler` (bounded keyset decrypting scan with 30s budget and `scanIncomplete`); `auth`, `customers`, and `customer_accounts` `privacy.ts` declarations and `PrivacyHandler`s (`findSubjects`, `countSubject`, `exportSubject`).
- **Enterprise Runner in `data_exit` (Phase 3):** migration adding `subject_request` column (`kind = 'subject'`), `data_exit/encryption.ts` encrypting `subject_request`, `data_exit/privacy.ts` + handler, masking/registry/resolver/estimator/DSR audit helpers, worker `kind = 'subject'` executor writing `subject.json` + `modules/<module>/<section>.jsonl` + `files/<attachmentId>`, API routes under `/api/data_exit/subjects/*` and extended `/api/data_exit/runs*` (exempting subject runs from `data_exit.export_plain`).
- **UI, Widget Injection & i18n (Phase 4):** additive `crud-form:entities:custom_field_definition:fields` injection spot in `FieldDefinitionsEditor` + `entities/extension-points.ts`, `data_exit` injection widget for `privacyIdentifierKind`, `/backend/config/data-exit/subject` page matching the approved mockup, `Subject` kind badges on list/detail pages, complete translations across all 5 locales.
- **Integration Tests & Official Docs (Phase 5):** self-contained Playwright integration tests `TC-DXGDPR-001`..`004` with UI verification screenshots, and official docs in `apps/docs/docs/enterprise/gdpr-subject-export.mdx` + `apps/docs/docs/enterprise/data-exit.mdx` + `apps/docs/sidebars.ts`.

## Non-goals

- Phase 5 of the spec (per-module-group rollout across the remaining ~30 modules — sales/checkout/payments, communication, staff/planner, enterprise overlays — which the spec explicitly scopes to separate module-group PRs).
- Erasure engine (`eraseSubject`, `anonymized_at` columns on `customers`/`customer_accounts`, retention pruners) — those belong to the separate GDPR erasure specs.
- Admin-panel backups (#10672).

## Decisions under ⚠ NEEDS HUMAN CONFIRMATION (implemented with recommended defaults)

- **Q1:** Reuse `privacy.ts` + `PrivacyHandler.exportSubject` extended additively (`identifierKinds`, `countSubject`, `identifiers`) rather than creating a second registry.
- **Q2:** `data_exit` runs GDPR subject exports; the future `privacy` module keeps erasure/retention/purge and links to `data_exit`.

## Implementation Plan

### Phase 1 — Privacy contract & discovery (OSS)

- **1.1 Shared privacy data-class contract, identifiers, countSubject and normalization** — `packages/shared/src/modules/privacy.ts` with types, zod schemas, platform identifier kinds, `normalizePrivacyIdentifier` (`email`, `phone_e164`, `trim`, `upper_alnum`), `validatePrivacyDeclaration`, `collectPrivacyDeclarations`, `getPrivacyDeclarations`, and unit tests.
- **1.2 Module.privacy registry collector and CLI auto-discovery generators** — add `privacy?` to `Module` in `packages/shared/src/modules/registry.ts`, wire `privacy.ts` in all 3 emitters of `packages/cli/src/lib/generators/module-registry.ts`, `generate-watch-structure.ts`, `module-package.ts`, plus structural and parity generator tests.
- **1.3 Privacy table coverage checker, identifierKinds rule and baseline test** — `packages/shared/src/modules/privacy-coverage.ts` (`checkPrivacyCoverage`), `packages/core/src/__tests__/privacy-table-coverage.test.ts` + `privacy-coverage-baseline.json` enforcing table coverage and requiring classes with `subjectKinds` to declare at least one `identifierKinds` entry.
- **1.4 Module decoupling test for inert privacy declarations without data_exit** — extend `packages/core/src/__tests__/module-decoupling.test.ts` asserting OSS modules boot with `privacy.ts` when `data_exit` is absent and no OSS module resolves `data_exit*` DI keys.

### Phase 2 — Roots, entities & attachments (OSS)

- **2.1 Attachments readByIds and listByRecordRefs seam plus attachments privacy handler** — additive `readByIds` and `listByRecordRefs` on `DefaultAttachmentService`, `attachments/privacy.ts` + `attachmentsPrivacyHandler` in `attachments/di.ts`, unit tests.
- **2.2 Entities privacyIdentifierKind schema, entitiesPrivacyService and decrypting identifier resolver** — add optional `privacyIdentifierKind` to `CustomFieldDefinition` and `upsertCustomFieldDefSchema`, add `entities/di.ts`, `entities/privacy.ts`, `entitiesPrivacyService` (`exportValues`, `countValues`), and `entitiesPrivacyHandler` (bounded keyset decrypting scan with 30s budget + `scanIncomplete`), unit tests including encrypted values.
- **2.3 Auth module privacy declaration and authPrivacyHandler** — `auth/privacy.ts`, `auth/lib/privacy.ts`, DI registration; `findSubjects` (`email`, `user_id`), `countSubject`, `exportSubject` (no passwordHash/lookup hashes/tokens); unit tests.
- **2.4 Customers module privacy declaration and customersPrivacyHandler** — `customers/privacy.ts`, `customers/lib/privacy.ts`, DI registration; `findSubjects` (`email`, `phone`, `person_id`, `tax_id`), `countSubject`, `exportSubject` (including custom field values & attachments); unit tests.
- **2.5 Customer accounts module privacy declaration and customerAccountsPrivacyHandler** — `customer_accounts/privacy.ts`, `customer_accounts/lib/privacy.ts`, DI registration; `findSubjects` (`email`, `portal_user_id`), `countSubject`, `exportSubject` (no passwordHash/tokens, populates `related: [{ kind: 'customers:person', id }]`); unit tests.

### Phase 3 — Enterprise runner (`data_exit`)

- **3.1 Data exit subject run schema, migration, encryption map and data_exit privacy handler** — extend `DataExitRun` (`kind: 'scope' | 'subject'`, `subjectRequest`), add SQL migration + snapshot update, `data_exit/encryption.ts`, `data_exit/privacy.ts` + `data_exit/di.ts` (`dataExitPrivacyHandler`), update `privacy-coverage-baseline.json` to drop newly covered tables.
- **3.2 Subject masking, registry, resolver, estimator and DSR audit logging** — `lib/subjectMasking.ts`, `lib/subjectRegistry.ts`, `lib/subjectResolver.ts`, `lib/subjectEstimator.ts`, `lib/subjectAudit.ts` (never logs raw identifier values), unit tests.
- **3.3 Subject export executor, subject.json archive layout and worker branch** — `lib/subjectExecutor.ts` writing `subject.json`, `modules/<module>/<section>.jsonl`, `files/<attachmentId>` via `attachmentService.readByIds` deduped via `data_exit_part_files`, integrated into `lib/runWorker.ts` for `kind === 'subject'`, unit tests (including failing class -> `incomplete`).
- **3.4 Subject API routes: identifier-kinds, resolve and estimate** — `GET /api/data_exit/subjects/identifier-kinds`, `POST /api/data_exit/subjects/resolve`, `POST /api/data_exit/subjects/estimate` with `requireFeatures: ['data_exit.subject_export']`, zod, `openApi`, org-scope authorization, and unit tests.
- **3.5 Extend data_exit runs, detail, resume and download routes for subject runs** — accept `kind: 'subject'` on `POST /api/data_exit/runs` (gated on `data_exit.subject_export`, exempt from `data_exit.export_plain`, always `mode: 'plain'`, encrypts `subjectRequest`), allow `data_exit.subject_export` to view/resume/download subject runs without `data_exit.export_plain`, never leak raw identifier values; unit tests.
- **3.6 Data exit list and detail page support for subject runs** — display `Subject` kind badge and masked subject summary on `/backend/config/data-exit` and `/backend/config/data-exit/[id]`, add quick navigation button to GDPR subject export when permitted.

### Phase 4 — UI, widget injection & i18n

- **4.1 Entities FieldDefinitionsEditor injection spot for custom field definition fields** — declare `fieldDefinitionFields` (`crud-form:entities:custom_field_definition:fields`) in `entities/extension-points.ts`, pass `renderFieldExtras` with `{ entityId, definition, onChange }` through `FieldDefinitionsEditor` and `user/[entityId]/page.tsx`.
- **4.2 Data exit injection widget for custom field privacyIdentifierKind** — add injection widget under `data_exit/widgets/injection/custom-field-privacy-identifier/` and `widgets/injection-table.ts` targeting `crud-form:entities:custom_field_definition:fields`, unit tests.
- **4.3 GDPR subject export page with identifier lookup, confirmation and dry run** — `/backend/config/data-exit/subject` (`page.meta.ts` + `page.tsx`) + components implementing identifier kind select, validated value input, organization select, dry run, matched-people confirmation table (unexpected matches unchecked by default), per-module dry-run counts & method notes, `notCovered` notice, `scanIncomplete` notice, empty state, and `Export N people` action; unit tests.
- **4.4 Complete i18n translations across en, pl, de, es and ko locales** — add all new translation keys to `en.json`, `pl.json`, `de.json`, `es.json`, `ko.json` and pass `i18n:check-sync` + `i18n:check-usage`.

### Phase 5 — Integration tests & official docs

- **5.1 Playwright integration tests TC-DXGDPR-001 through TC-DXGDPR-004** — self-contained Playwright specs in `packages/enterprise/src/modules/data_exit/__integration__/` covering email resolution + dry-run/archive parity + files + UI flow (`TC-DXGDPR-001`), encrypted `national_id` custom-field resolution + widget (`TC-DXGDPR-002`), RBAC 403 & `export_plain` exemption (`TC-DXGDPR-003`), and no-match audit log + UI empty state (`TC-DXGDPR-004`).
- **5.2 Official documentation for GDPR subject export and privacy contract** — add `apps/docs/docs/enterprise/gdpr-subject-export.mdx`, update `apps/docs/docs/enterprise/data-exit.mdx` and `apps/docs/sidebars.ts`.

## Risks

- Identifier values are sensitive PII: must be encrypted on `data_exit_runs.subject_request` via `data_exit/encryption.ts` and never logged in application logs, events, or DSR audit records.
- Large-tenant decrypting scan for custom-field identifiers (`national_id`) is bounded to 30 s with keyset batches and returns `scanIncomplete: true` when cut short.
- Cross-module coupling: zero imports from `@open-mercato/enterprise` in OSS modules; widget injection and DI keys only.

## External References

None.
