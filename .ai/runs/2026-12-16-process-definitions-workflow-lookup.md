# Execution Plan — Process Definitions Workflow Lookup Fix

## Goal

Fix the workflow lookup on Agent Orchestrator's Process Definitions page (`/backend/processes/definitions`) so the Create/Edit workflow combobox populates from `GET /api/workflows/definitions` (`{ data: [{ workflowId, workflowName, ... }] }`) instead of remaining empty.

## Context

Discovered during post-merge browser QA of PR #12842: `ProcessDefinitionsPage` called `/api/workflows/definitions?pageSize=100` and read `call.result?.items` and `item.name`, whereas `GET /api/workflows/definitions` (`packages/core/src/modules/workflows/api/definitions/route.ts`) accepts `limit` (1..100) and returns `{ data: [...], pagination: {...} }` with `workflowName`. As a result, workflow options were always `[]` in the live app, and the unit test in `process-definitions-permissions.test.tsx` masked the mismatch by mocking `{ items: [...] }`.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/backend/processes/definitions/page.tsx`
- `packages/enterprise/src/modules/agent_orchestrator/__tests__/process-definitions-permissions.test.tsx`

### Non-goals

- Do not alter `GET /api/workflows/definitions` contract or response shape.
- Do not change unrelated pages or tests.

## Implementation Plan

### Phase 1: Fix workflow lookup and unit tests

- Step 1.1: Update `ProcessDefinitionsPage` to call `/api/workflows/definitions?limit=100`, parse `call.result?.data` and `item.workflowName` (with `item.name` fallback), and deduplicate by `workflowId`.
- Step 1.2: Update `process-definitions-permissions.test.tsx` to mock the real `/api/workflows/definitions?limit=100` `{ data: [{ workflowId, workflowName }] }` shape and verify label formatting, deduplication, pending-switch clearing, and repopulation after org switch.

### Phase 2: Validation & Review

- Step 2.1: Run scoped Jest tests, `@open-mercato/enterprise` typecheck, ESLint on changed files, and `check:client-boundaries`.
- Step 2.2: Run an independent code review task on the branch and resolve any findings before finalizing the PR.

## Risks

- Low risk: single client-side lookup parser in one page; deduplicating `workflowId` avoids duplicate combobox keys when multiple workflow versions exist.

## Progress

PR: #12914

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix workflow lookup and unit tests

- [x] 1.1 Update workflow lookup request and response parsing in ProcessDefinitionsPage — bf548906d63
- [x] 1.2 Update unit tests in process-definitions-permissions.test.tsx to cover real API shape, org switch, and deduplication — bf548906d63

### Phase 2: Validation & Review

- [x] 2.1 Run local validation (Jest, typecheck, ESLint, client-boundaries) — bf548906d63
- [x] 2.2 Complete independent code review and finalize PR — 18e6875aae3 (approved by independent reviewer `b2aa0106`)
