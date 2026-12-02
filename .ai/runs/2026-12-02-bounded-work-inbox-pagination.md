# Execution Plan: Bounded Work Inbox Pagination

Source doc: .ai/specs/2026-11-22-bounded-work-inbox-pagination.md
Enterprise addendum: .ai/specs/enterprise/2026-11-22-agent-disposition-bounded-pagination.md
Spec PR: #10300
Issue: #8165
Engine: om-auto-create-pr (steps: 11, --loop: no)

## Goal

Implement bounded, globally ordered PostgreSQL key-projection pagination for the unified Work Inbox (`GET /api/workflows/work-inbox` and `POST /api/workflows/work-inbox/next`) across core (`user_task`) and enterprise (`agent_disposition`) providers so materialized rows stay proportional to page size and admitted source count regardless of offset, backed by unit, PostgreSQL, and Playwright API/UI integration tests plus browser screenshot verification.

## Scope

- **Core workflows (`packages/core/src/modules/workflows/`):**
  - Optional `bounded` capability contract (`WorkInboxKeyRelation`, `WorkInboxBoundedPreparation`, `WorkInboxBoundedSource`, `WorkInboxSourceIssue`) and canonical finite/UTF-8 comparator in `lib/work-inbox/provider.ts`.
  - PostgreSQL `sqlWorkInboxReadSession` (`lib/work-inbox/read-session.ts`) with repeatable-read read-only transaction, nested savepoints, aggregate count/duplicate validation, and `UNION ALL` canonical key page selection; DI registration in `di.ts`.
  - Bounded adapter on `userTaskWorkInboxSource` (`lib/work-inbox/user-task-source.ts`) reusing `buildUserTaskWorkInboxWhere`, `findWithDecryption`, and `partitionTaskPage`, keeping `@deprecated` `list`.
  - Bounded coordinator in `lib/work-inbox/service.ts` with monotonic exclusion on hydration failure, explicit `bounded-pagination-unsupported` disclosure without invoking legacy `list`, and telemetry `reportError`.
  - Route & OpenAPI updates (`api/work-inbox/route.ts`, `api/openapi.ts`) for `candidateCount`-based `hasMore`, optional `meta.sourceIssues`, and page-scoped `diagnostics` (`scope: 'page'`, `candidateCount`).
- **Enterprise agent orchestrator (`packages/enterprise/src/modules/agent_orchestrator/`):**
  - Bounded adapter on `agentDispositionWorkInboxSource` (`lib/workInbox/agentDispositionSource.ts`) reusing `agentDispositionSourceMatchesQuery`, `buildAgentDispositionWhere`, `findWithDecryption`, and selected-page-only label resolution, keeping `@deprecated` `list`.
- **Tests & verification:**
  - Characterization tests (Delta freeze), unit tests, real PostgreSQL database-backed tests (`work-inbox-bounded.pg.test.ts`), enterprise adapter tests, and Playwright integration tests (`TC-WF-039`, `TC-WF-040`, `TC-WF-8165-bounded-work-inbox-pagination.spec.ts`).
  - Live-app browser UI QA on `/backend/work-inbox` with screenshots published to the PR.
- **Docs & Delta archive:**
  - `BACKWARD_COMPATIBILITY.md`, `UPGRADE_NOTES.md`, `packages/core/src/modules/workflows/AGENTS.md`, and `.ai/specs/capabilities/work-inbox.md`.

## Non-goals

- No new persisted `Task` table, database migration, worker, queue, or env configuration.
- No changes to legacy `/api/workflows/tasks` or `taskListDiagnosticsSchema`.
- No changes to shared command authorization, `dispositionService`, or UI redesign beyond verifying existing Work Inbox behavior.

## Risks

- MikroORM v7 `QueryBuilder` SQL composition and nested savepoints must be verified directly against real PostgreSQL (`work-inbox-bounded.pg.test.ts`).
- `BACKWARD_COMPATIBILITY.md` and `AGENTS.md` instruction-budget checks (`yarn agents:check-budget`) must remain green.
- Legacy list-only providers are reported as `bounded-pagination-unsupported` and not invoked (per spec Q2 and Emergency Security Exception); documented in `BACKWARD_COMPATIBILITY.md` and `UPGRADE_NOTES.md`.

## Implementation Plan

### Phase 1: Characterize current behavior (Delta freeze)

- 1.1 Add passing characterization tests freezing current Work Inbox prefix loading, comparator NaN tie behavior, diagnostic prefix scope, and claim-next ordering in `work-inbox-provider.test.ts` and `work-inbox.route.test.ts`.

### Phase 2: Optional bounded contract, SQL read session & adapters

- 2.1 Add optional `bounded` capability types and fix canonical `compareWorkInboxRows` (UTF-8 byte order, finite null/invalid date handling, `moduleId`/`kind` tie-breaks) in `provider.ts`.
- 2.2 Implement `sqlWorkInboxReadSession` in `read-session.ts` and register `workInboxReadSession` in `di.ts`.
- 2.3 Add `bounded` adapters to core `userTaskWorkInboxSource` and enterprise `agentDispositionWorkInboxSource`, keeping `@deprecated` `list`.

### Phase 3: Bounded coordinator, API route/OpenAPI & unit/PostgreSQL suites

- 3.1 Switch `listWorkInbox` to the bounded coordinator and update `api/work-inbox/route.ts` and `api/openapi.ts`.
- 3.2 Update existing Work Inbox tests and add comprehensive unit + real PostgreSQL database-backed tests (`work-inbox-bounded.test.ts`, `work-inbox-bounded.pg.test.ts`, `agent-disposition-work-inbox.test.ts`) covering A1–A8.

### Phase 4: Integration tests, docs/Delta archive, full validation, review & UI QA

- 4.1 Extend `TC-WF-039.spec.ts` / `TC-WF-040.spec.ts` and add `TC-WF-8165-bounded-work-inbox-pagination.spec.ts` covering API and UI flows (A9–A10).
- 4.2 Update `BACKWARD_COMPATIBILITY.md`, `UPGRADE_NOTES.md`, `packages/core/src/modules/workflows/AGENTS.md`, and archive the Delta into `.ai/specs/capabilities/work-inbox.md`.
- 4.3 Run the full configured validation gate (`yarn build:packages`, `yarn generate`, `yarn build:packages`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn typecheck`, `yarn test`, `yarn build:app`) plus PostgreSQL tests and repo guards.
- 4.4 Boot the live test app, execute Playwright integration tests, capture `/backend/work-inbox` screenshots, and attach visual evidence to the PR.
- 4.5 Run authoritative code review, address any findings, normalize PR metadata/labels/summary, link from spec PR #10300, and mark the PR ready.

## Progress

PR: #11550

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Characterize current behavior (Delta freeze)

- [x] 1.1 Add passing characterization tests freezing current Work Inbox prefix loading, comparator NaN tie behavior, diagnostic prefix scope, and claim-next ordering — 8faf1bceb0

### Phase 2: Optional bounded contract, SQL read session & adapters

- [x] 2.1 Add optional bounded capability types and canonical comparator in provider.ts — 8c8d6afd35
- [x] 2.2 Implement sqlWorkInboxReadSession and register workInboxReadSession in di.ts — f840bfe7cf
- [x] 2.3 Add bounded adapters to userTaskWorkInboxSource and agentDispositionWorkInboxSource — 5b9cf16cfd

### Phase 3: Bounded coordinator, API route/OpenAPI & unit/PostgreSQL suites

- [x] 3.1 Switch listWorkInbox to bounded coordinator and update API route and OpenAPI schema — 4b424bed85
- [x] 3.2 Update existing tests and add unit plus PostgreSQL suites covering A1-A8 — 0972bebcb0

### Phase 4: Integration tests, docs/Delta archive, full validation, review & UI QA

- [x] 4.1 Extend TC-WF-039/TC-WF-040 and add TC-WF-8165 API and UI Playwright integration tests — 20b90ba570
- [x] 4.2 Update compatibility docs, upgrade notes, module AGENTS.md, and archive Delta capability spec — b53880ead8, a266ca74cc
- [x] 4.3 Run full configured validation gate, PostgreSQL tests, and repo guards — 4215a39a6b
- [x] 4.4 Run live-app Playwright integration tests and attach Work Inbox UI screenshots to PR — 0284ced75a
- [x] 4.5 Run code review, apply fixes, finalize PR labels/summary, and mark ready — 4215a39a6b, 0284ced75a
