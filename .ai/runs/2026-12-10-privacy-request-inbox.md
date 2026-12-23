# Execution Plan — Enterprise Privacy Request Intake & Review

Source doc: .ai/specs/enterprise/GDPR/2026-12-09-data-exit-privacy-request-inbox.md
Refs #12034
Refs #8593
Refs #10107
Refs #11885
Refs #11961

## Goal

Implement the Enterprise `privacy` request intake and review module (`packages/enterprise/src/modules/privacy/`) and the additive `dataExitSubjectService` DI contract seam in `packages/enterprise/src/lib/data-exit-subject-contract.ts` and `packages/enterprise/src/modules/data_exit/` without duplicating `#11961`'s erasure/anonymization runner implementation.

## Scope

- **Shared Enterprise Contract (`packages/enterprise/src/lib/data-exit-subject-contract.ts`)**: typed `DataExitSubjectService` and optional `DataExitSubjectErasureDelegate` seam so `privacy` and `data_exit` stay decoupled and `#11961` can plug in anonymize/hard_delete/approve/retry without modifying `privacy`.
- **Additive Data Exit Seam (`packages/enterprise/src/modules/data_exit/`)**: additive `origin_key` + `origin_ref` columns & migration on `data_exit_runs`, idempotent `createRunRecord`, `lib/subjectService.ts`, and `dataExitSubjectService` DI registration in `di.ts`.
- **Enterprise `privacy` Module (`packages/enterprise/src/modules/privacy/`)**:
  - Entities (`privacy_requests`, `privacy_request_actions`, `privacy_request_events`), MikroORM migration + snapshot, `encryption.ts`, `privacy.ts`, `acl.ts`, `setup.ts`, `events.ts`, `di.ts`, `i18n/{en,de,es,ko,pl}.json`.
  - Module registration in `packages/enterprise/src/index.ts`, `apps/mercato/src/modules.ts`, `packages/create-app/template/src/modules.ts`, and `.env.example` (template-synced).
  - Scoped service, optimistic-locked commands (`commands/requests.ts`), durable dispatch worker (`workers/dispatch-request-actions.ts`), and retention/expiry sweep (`workers/retention-sweep.ts`).
  - Staff HTTP APIs (`/api/privacy/requests`, `[id]`, `[id]/evidence`, `[id]/resolve`, `[id]/verify`, `[id]/actions/{preview,review,confirm,approve,retry}`, `[id]/close`) and portal HTTP APIs (`/api/privacy/portal/requests`, `[receipt]`).
  - Operator HTTP CLI (`cli.ts`: `mercato privacy requests ...`) and intake-only MCP mutation tool (`ai-tools.ts`: `privacy.record_request`).
  - Server-root backend pages (`/backend/config/privacy/requests`, `/backend/config/privacy/requests/[id]`) + client islands (`PrivacyRequestInboxClient`, `PrivacyRequestDetailClient`, on-demand `PrivacyRequestConfirmDialog`), and portal page (`/[orgSlug]/portal/privacy-requests` + `PortalPrivacyRequestClient`), all respecting `<= 300 LOC` client-boundary budgets.
- **Tests, Docs & Delta Archive**: unit/service/API/CLI/MCP/UI tests, PostgreSQL & HTTP integration tests, Playwright E2E + screenshot evidence, deployment/help docs update, and Delta capability archive.

## Risks

- Concurrent `#11961` edits in `packages/enterprise/src/modules/data_exit/`: keep `data_exit` edits strictly additive (only `origin_key`/`origin_ref` on `DataExitRun`, new `lib/subjectService.ts`, and DI registration).
- Client boundary and i18n checks: keep `page.tsx` roots server-only, keep client islands `<= 300 LOC`, and keep all 5 i18n locale files synchronized.
- Security boundaries: never accept caller-supplied IP/actor/identity on portal or MCP, enforce optimistic locking & consume-once review tokens, enforce `Cache-Control: no-store` on evidence/inbox APIs.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Contract Seam, Ledger, and Staff Intake

- [x] 1.1 Define shared `dataExitSubjectService` contract and register additive Data Exit seam + migration — 84e540a4ee, 8ef15f7e65
- [x] 1.2 Scaffold Enterprise `privacy` module metadata, entities, migration, encryption, ACL, setup, events, i18n, and optional module registration — 84e540a4ee, 8ef15f7e65
- [x] 1.3 Implement scoped privacy request service, commands, rate-limited intake, staff list/detail/evidence APIs, and retention sweep — 84e540a4ee, 1bb6dab162

### Phase 2: Runner Handoff, Workers, CLI, and Staff UI

- [x] 2.1 Implement verify, resolve, preview, review, confirm, approve, retry, close APIs and durable dispatch worker — 84e540a4ee, 1bb6dab162
- [x] 2.2 Implement `mercato privacy requests` HTTP CLI group — 84e540a4ee, 50de41ff70
- [x] 2.3 Build server-root staff inbox & detail pages with `PrivacyRequestInboxClient`, `PrivacyRequestDetailClient`, and dynamic `PrivacyRequestConfirmDialog` — 84e540a4ee

### Phase 3: Portal Intake, MCP Tool, and Docs

- [x] 3.1 Implement portal intake/status APIs, server-root portal page, and mobile-first `PortalPrivacyRequestClient` — 84e540a4ee, d08dc498c2
- [x] 3.2 Implement `privacy.record_request` intake-only MCP mutation tool — 84e540a4ee
- [x] 3.3 Update GDPR deployment/help docs and archive Delta capability specification — 84e540a4ee

### Phase 4: Regression Coverage, Validation, Review, and Browser QA

- [x] 4.1 Add comprehensive unit, API, CLI, MCP, worker, and UI component tests — 6d6c66a298, 1bb6dab162, d08dc498c2
- [x] 4.2 Run full validation gate (`build:packages`, `generate`, `i18n`, `check:client-boundaries`, `typecheck`, `test`, `build:app`) and self-review — 8ef15f7e65
- [x] 4.3 Run Playwright browser QA on live app, capture screenshots, open/finalize PR, and post verification evidence — d08dc498c2

### Phase 5: Spec Completeness Audit & Hardening (Continuation)

- [x] 5.1 Harden MCP RBAC scope resolution, planReference verification, deferred-dispatch freeze invariant, API-key actor column (`text`), trusted-proxy IP depth (`RATE_LIMIT_TRUST_PROXY_DEPTH`, default `0`), portal origin/strict-JSON/Idempotency-Key checks, cross-scope `404` masking, `retryLinkedRun`/`closeRequest`/`approveLinkedRun`/`privacyHandler.eraseSubject`, `secretsDenylist` (`plan_reference`), `serializeRun` origin projection, and CLI protected-file permissions — 99b9541f92
- [x] 5.2 Complete staff detail/inbox/confirm-dialog/portal UI gaps (live expiry timer, focus restoration, scope & linked run status, affected modules/retained categories, retry & delivery-expired actions, resolver lookup, `surfaceRecordConflict`, closed portal request allowing new submissions, tenant privacy contact config, localized strings across all 5 locales, `<= 300 LOC` per client island), Docusaurus sidebar/links, upgrade note, and Delta scenario split — 99b9541f92
- [x] 5.3 Re-run code review (`om-auto-review-pr`) and fresh current-head UI QA (`om-auto-qa-pr`) on updated head — 6e046365f2, ef28f2f09b
