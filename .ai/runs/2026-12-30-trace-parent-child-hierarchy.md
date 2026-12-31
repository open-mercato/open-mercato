# Execution Plan — Trace Parent–Child & Process Run Hierarchy (G10)

## Goal

Visualize parent–child sub-agent delegation trees and multi-agent workflow instance runs across the Agent Orchestrator Runs API, Traces list, Trace detail page, and TraceExplorer while preserving strict tenant/organization isolation and backward-compatible defaults.

## Scope

- **Backend Runs API (`packages/enterprise/src/modules/agent_orchestrator/`):**
  - `lib/trace/runHierarchy.ts`: batched `loadChildRunCountMap` (Kysely aggregate query using `agent_runs_parent_run_idx`, zero N+1) and `loadRunHierarchy` (loads `parentRun`, `childRuns`, and `workflowRuns` summaries scoped by `tenantId` + `organizationId` + `deletedAt: null` without loading encrypted payload columns).
  - `data/validators.ts`: add optional `parentRunId` (UUID) and `topLevelOnly` (boolean) filters to `runListQuerySchema`.
  - `api/runs/route.ts`: project `parent_run_id`, apply `parentRunId` and `topLevelOnly` filters, attach `parentRunId` and batched `childRunCount` in `afterList`, update OpenAPI list item schema.
  - `api/runs/[id]/route.ts`: return `parentRun`, `childRuns`, and `workflowRuns` in run detail responses and update OpenAPI documentation.
- **Frontend UI (`packages/enterprise/src/modules/agent_orchestrator/`):**
  - `components/types.ts` & `components/tracesUrlFilters.ts`: add hierarchy types/mappers and `topLevelOnly` URL filter helper.
  - `i18n/{en,pl,de,es,ko}.json`: add synchronized localized strings for hierarchy badges, toggles, breadcrumbs, sub-agent trees, and workflow step switchers.
  - `backend/traces/page.tsx`: show child-count badge, sub-agent indicator, `topLevelOnly` toggle, and lazy-expanding nested child rows using `DataTable` expansion props.
  - `components/trace/RunHierarchySection.tsx`, `backend/traces/[id]/page.tsx`, `components/trace/TraceExplorer.tsx`: add DS `Breadcrumb` linking to parent run, Sub-agent / Child Runs tree card, Workflow Step Runs switcher/timeline card, and parent/child integration in `TraceExplorer`.
- **Tests:**
  - API/unit tests covering `parentRunId`, `childRunCount`, `topLevelOnly`, `parentRun`, `childRuns`, `workflowRuns`, ordering, soft-delete exclusion, and strict tenant/organization isolation.
  - UI tests covering `RunHierarchySection`, `TraceExplorer` hierarchy nodes/links, and `tracesUrlFilters` (`topLevelOnly`).

## Non-goals

- No database schema migrations (`parent_run_id`, `workflow_instance_id`, `agent_runs_parent_run_idx`, and `agent_runs_workflow_instance_idx` already exist).
- No changes to sub-agent delegation runtime depth cap (= 1) or `delegate_agent` execution semantics.
- No changes to design-system governance files or `packages/ui/src/primitives/`.

## Risks

- Existing `run-detail-*.test.ts` suites mock `em.fork() => ({ find })` (and `run-detail-otel-link.test.ts` asserts `findOne` is not called when `workflowInstanceId` is set); using `em.find(AgentRun, ...)` for hierarchy lookups preserves full compatibility with existing tests.
- Combining `topLevelOnly` and `parentRunId` or `not-applicable` (`$and`) in `buildFilters` must merge `$and` clauses rather than overwriting.
- Expanding a parent row in `All runs` mode when a child also appears on the same page must avoid duplicate row keys in `DataTable`.

## Implementation Plan

### Phase 1: Backend Runs Hierarchy API & Helpers
- **1.1** Add `lib/trace/runHierarchy.ts` helpers and `parentRunId` / `topLevelOnly` query schema fields in `data/validators.ts`.
- **1.2** Wire hierarchy fields, filters, and batched `childRunCount` into `api/runs/route.ts`, and `parentRun` / `childRuns` / `workflowRuns` into `api/runs/[id]/route.ts`.

### Phase 2: Frontend Types, i18n, Traces List & Trace Detail / Explorer UI
- **2.1** Extend `components/types.ts`, `components/tracesUrlFilters.ts`, and all 5 locale files (`i18n/{en,pl,de,es,ko}.json`).
- **2.2** Add hierarchy badges, `topLevelOnly` toggle, and lazy-expanding child rows in `backend/traces/page.tsx`.
- **2.3** Create `components/trace/RunHierarchySection.tsx` and wire parent breadcrumb, child runs tree, workflow step switcher, and explorer sub-agent/parent support into `backend/traces/[id]/page.tsx` and `components/trace/TraceExplorer.tsx`.

### Phase 3: Tests & Validation
- **3.1** Add comprehensive API, helper, and UI tests verifying hierarchy data, filters, rendering, and tenant/org isolation.
- **3.2** Run validation checks (i18n sync/usage/values, typecheck, targeted tests, DS check, and package build).

## Progress

PR: #14894

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Backend Runs Hierarchy API & Helpers

- [x] 1.1 Add hierarchy helpers and query schema filters — ad44cf3fd14
- [x] 1.2 Wire hierarchy fields and filters into runs list and detail routes — ad44cf3fd14

### Phase 2: Frontend Types, i18n, Traces List & Trace Detail / Explorer UI

- [x] 2.1 Update frontend view types, URL filters, and locale files — 5f173c4686b
- [x] 2.2 Add parent-child hierarchy badges, toggle, and expandable rows to Traces list — 5f173c4686b
- [x] 2.3 Add parent breadcrumb, child/workflow hierarchy sections, and TraceExplorer support — 5f173c4686b

### Phase 3: Tests & Validation

- [x] 3.1 Add API and UI tests for run hierarchy and tenant/org isolation — 468532c84d3
- [x] 3.2 Run validation checks and verify DS compliance — 2912c577fc7
