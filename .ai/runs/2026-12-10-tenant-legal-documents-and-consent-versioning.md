# Execution Plan — Tenant Legal Documents and Consent Versioning

Source doc: .ai/specs/2026-08-18-tenant-legal-documents-and-consent-versioning.md
Issue: #5423
Spec PR: #5364

## Goal

Implement all four phases of the Tenant Legal Documents and Consent Versioning specification: tenant-scoped versioned publishable legal documents with neutral fallback and content-owned public host classification (`content`), tenant-scoped data-controller identity configuration (`directory`), append-only salted-pseudonym consent evidence ledger with versioned integrity hashes and Art. 17 erasure (`auth`), and consumer integration across `onboarding`, `checkout`, and `create-app` templates.

## Scope

- **Shared hostname helpers** (`@open-mercato/shared/lib/hostname`): move `normalizeHostname`, `tryNormalizeHostname`, `HostnameNormalizationError`, `platformDomains`, and `readForcedHost` from `customer_accounts/lib` with re-export bridges.
- **Phase 1 (`content`, `onboarding`, `apps/mercato`, `create-app`, `config/legal/openmercato`)**: `legal_documents` + `legal_document_domains` entities, migrations, `privacy.ts`, `acl.ts`, `setup.ts`, `events.ts`, `di.ts`, CRUD + publish + current + public-access + domain-bindings routes, `import-legal-documents` CLI, server-resolved `/privacy` & `/terms` with neutral sample + banner, admin UI (list, Public access card, editor), extracted `config/legal/openmercato/` files, onboarding/template neutralization, neutral-default lock tests, `packages/content/AGENTS.md`, `UPGRADE_NOTES.md`, operator docs.
- **Phase 2 (`directory` + consumers)**: `legal_entity` config key + scope-exact `legalEntityService` (direct `ModuleConfig` repo read, own 60s DI cache, dual invalidation), `GET/PUT /api/directory/legal-entity`, Settings → Legal entity UI, `set-legal-entity` CLI, root `legal:import` script, consumer wiring in `content` token baking, `onboarding` labels/disclosure, and `checkout` pay-page footer.
- **Phase 3 (`auth` + `onboarding`)**: `consent_events` + `consent_subjects` entities, migrations, encryption map entries, `privacy.ts` updates, versioned consent integrity hashes (`v1` frozen + `@deprecated`, `v2:`, `cev1:` sealing `subject_ref`), static consent-type registry, `consentLogService` (transactional dual-write, DB-unique idempotency, `eraseConsentSubject`), `erase-consent-subject` CLI, onboarding submit snapshot + verify `consentLogService.record` with stable idempotency keys, `GET /api/auth/users/consents` additive fields + `GET /api/auth/users/consents/events` strict scoped route, `UserConsentsPanel` lazy History section + i18n labels.
- **Phase 4 (`checkout`)**: `GET /api/checkout/legal-document-defaults` (`checkout.create` guard, soft-optional DI resolve of `legalDocumentService`) and create-mode prefill in `LinkTemplateForm`.
- **Integration coverage & QA**: Playwright integration tests (`TC-CONTENT-001`–`007`, `TC-DIR-LEGAL-001`, `TC-ONB-001`, `TC-AUTH-046`–`049`, `TC-CHKT-040`–`041`), full validation gate, automated review/autofix, and live browser QA screenshots attached to the PR.

## Non-goals

- GDPR Art. 17 cross-module erasure orchestration (enterprise `data_exit` owns it).
- Portal/end-user self-service consent UI, withdraw UI, or consent export/reporting.
- Splitting pre-existing `LinkTemplateForm.tsx` beyond the <30 LOC prefill hook.
- Modifying `ModuleConfigService` (`ConfigScope`) or `auth.users.delete` undo payload.

## Risks

- Consent-integrity hash payload regressions: mitigated by frozen v1 golden vectors, prefix dispatch, and unit tests for `v1`/`v2:`/`cev1:`.
- Instance-scope leakage to unconfigured tenants or unknown hosts: mitigated by scope-exact queries and ordered platform-first host classification tested across all consumers.
- Privacy table coverage gate (`privacy-table-coverage.test.ts`): mitigated by declaring `legal_documents`/`legal_document_domains` in `content/privacy.ts` and `consent_events`/`consent_subjects` in `auth/privacy.ts`.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 0: Shared Hostname Extraction

- [x] 0.1 Move hostname helpers, platformDomains, and forced-host reader to `@open-mercato/shared/lib/hostname` with `customer_accounts` re-exports — 4f85bbd9ab

### Phase 1: Legal Documents as Data & Neutral Defaults

- [x] 1.1 Content entities, migrations, privacy/ACL/setup/events/DI, CRUD, publish, current, domain-bindings, and public-access APIs — 13f546e485
- [x] 1.2 Public `/privacy` & `/terms` host classification, neutral samples, admin UI pages, `import-legal-documents` CLI, extracted `config/legal/openmercato/`, and neutral-lock tests — 015fae410d
- [x] 1.3 Onboarding & template neutralization (`OnboardingPageClient`, `DemoFeedbackWidget`, all 5 locales incl. `ko`, template sync, neutral locale lock) — 23272e25aa

### Phase 2: Data-Controller Identity Configuration

- [x] 2.1 Directory `legalEntityService` (scope-exact + own cache), settings API (`GET/PUT /api/directory/legal-entity`), settings UI, and `set-legal-entity` CLI — 638fa23eda
- [x] 2.2 Consumer wiring across content token baking, onboarding labels/disclosure, checkout pay-page footer, and root `legal:import` script — 0fda1832e8

### Phase 3: Append-Only Consent Evidence

- [x] 3.1 Auth versioned consent-integrity hashes (`v1` frozen + `v2:` + `cev1:`), `consent_events` & `consent_subjects` entities/migrations/encryption/privacy, `consentLogService`, and `erase-consent-subject` CLI — 17f92ccf51
- [x] 3.2 Auth consent events API, additive consents fields, `UserConsentsPanel` lazy History section, and onboarding submit snapshot + verify `consentLogService.record` — 68bf2b2366

### Phase 4: Checkout Defaults

- [x] 4.1 Checkout `GET /api/checkout/legal-document-defaults` route and `LinkTemplateForm` create-mode prefill — c9511ec130

### Phase 5: Integration, Documentation, Validation & QA

- [x] 5.1 Root scripts, `.hardcoded-allowlist.json`, `packages/content/AGENTS.md`, `UPGRADE_NOTES.md`, operator docs, `yarn generate`, and full validation gate — daae892ccb
- [x] 5.2 Integration test suite (`TC-CONTENT-001`–`007`, `TC-DIR-LEGAL-001`, `TC-ONB-001`, `TC-AUTH-046`–`049`, `TC-CHKT-040`–`041`) — 4138dfc729
- [x] 5.3 Code review autofix pass, live browser QA with screenshot evidence comments on PR, and PR finalization — 2d7a9c1d37
