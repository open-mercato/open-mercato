# Execution Plan: Mark and Filter Eval Runs in Traces List

- **Issue:** #12597 (`https://github.com/open-mercato/open-mercato/issues/12597`)
- **Branch:** `feat/eval-run-source-traces`
- **Base branch:** `main`
- **Engine:** `om-auto-create-pr (steps: 6, --loop: no)`

## Goal

Expose `AgentRun.source` (`'runtime' | 'eval'`) on `GET /api/agent_orchestrator/runs` (response field + optional `source` query filter honored across list items and review/not-applicable facets), show an "Eval" badge on eval replay rows in **Agents → Traces** (and the trace detail header), and add an All / Production / Eval source filter (defaulting to All) that narrows both rows and facet counts.

## Scope

- **In scope** (all under `packages/enterprise/src/modules/agent_orchestrator/`):
  - `data/validators.ts` — add `runSourceSchema` and optional `source` on `runListQuerySchema`.
  - `lib/guardrails/integrity/reviewRequestedRuns.ts` — extend `ReviewRequestedRunScope` and `findAbstainFacetRunIds` with optional `source` filtering so `needs-review` and `not-applicable` facets stay consistent with `source`.
  - `api/runs/route.ts` — project `source` in `list.fields`, filter on `query.source` in `buildFilters`, forward `source` into `facetRunScope()`, and document `source` in `runListItemSchema` (OpenAPI).
  - `components/types.ts` — add `source` to `RunView` and map it in `mapRun`.
  - `components/tracesUrlFilters.ts` — parse optional `?source=all|runtime|eval` deep-link param.
  - `backend/traces/page.tsx` — add All / Production / Eval `SegmentedControl` (default All), include `source` in `scoped` params (narrowing list + all facet probes), keep toolbar visible when a source filter matches 0 rows, and render an "Eval" `StatusBadge` on eval rows.
  - `backend/traces/[id]/page.tsx` — render the same "Eval" `StatusBadge` in the trace detail header when `run.source === 'eval'`.
  - `i18n/{en,de,es,ko,pl}.json` — add synchronized source-filter and eval-badge keys.
  - Unit tests (`__tests__/`) and integration spec (`__integration__/TC-AGENT-TRACE-009-eval-source-filter.spec.ts`).
- **Non-goals:**
  - Changing what eval replays persist, modifying metrics/cost rollups (already `source = 'runtime'`), adding DB migrations (existing org-leading indexes suffice at expected volumes), or changing the default filter from **All**.

## Implementation Plan

### Phase 1: Runs API & Facet Scope

1. **1.1** Add `runSourceSchema` and optional `source` query param in `data/validators.ts`, and extend `ReviewRequestedRunScope` / `findAbstainFacetRunIds` in `lib/guardrails/integrity/reviewRequestedRuns.ts` with `source` filtering.
2. **1.2** Project `source`, filter on `query.source`, forward `source` into `facetRunScope()`, and add `source` to `runListItemSchema` in `api/runs/route.ts`.

### Phase 2: Traces UI, Detail Header & Translations

3. **2.1** Add `source` to `RunView` / `mapRun` (`components/types.ts`) and `?source=` parsing to `components/tracesUrlFilters.ts`.
4. **2.2** Add the source filter control (All / Production / Eval, default All), wire `scoped.source`, guard `showEmpty`, and render the "Eval" badge on `backend/traces/page.tsx` and `backend/traces/[id]/page.tsx`, plus add synchronized i18n keys in `i18n/{en,de,es,ko,pl}.json`.

### Phase 3: Automated Tests & Verification

5. **3.1** Add unit tests covering `runSourceSchema` / `runListQuerySchema`, `api/runs/route.ts` `buildFilters` + `facetRunScope`, `findReviewRequestedRunIds` / `findNotApplicableRunIds` source filtering, `mapRun`, and `readTracesUrlFilters`.
6. **3.2** Add integration test `TC-AGENT-TRACE-009-eval-source-filter.spec.ts` covering API `source` projection, `?source=eval` / `?source=runtime` narrowing, 400 rejection on invalid `source`, tenant/org scoping, and UI badge + source filter + facet count narrowing.

## Risks

- **Empty-state trap:** Switching the source filter to `Eval` when no eval runs exist must not trigger the full-page `IllustratedEmptyState` that hides the toolbar; `showEmpty` must require `sourceFilter === 'all'`.
- **Facet consistency:** Both `needs-review` and `not-applicable` resolve run IDs via Kysely before applying `REVIEW_REQUESTED_RUN_ID_LIMIT`, so `source` must filter inside `findAbstainFacetRunIds` as well as in `buildFilters`.
- **i18n sync:** All 5 locale files (`en`, `de`, `es`, `ko`, `pl`) must include the new keys and pass `i18n:check-sync`, `i18n:check-values --baseline`, and `i18n:check-usage`.

## Progress
PR: #12603

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Runs API & Facet Scope

- [x] 1.1 Add runSourceSchema, runListQuerySchema source param, and facet scope source filter — 75c81dbebbc
- [x] 1.2 Expose and filter source in GET /api/agent_orchestrator/runs and OpenAPI schema — 6a243d7884a

### Phase 2: Traces UI, Detail Header & Translations

- [x] 2.1 Map run source in RunView/mapRun and parse source URL filter — 6df8fc99221
- [x] 2.2 Add source filter, eval badges on Traces list/detail, and i18n keys across all 5 locales — 66e0920f571

### Phase 3: Automated Tests & Verification

- [x] 3.1 Add unit tests for runs source filter, facet scope, mapRun, and URL filter parsing — 7f3c7af6ab3
- [x] 3.2 Add integration test TC-AGENT-TRACE-009-eval-source-filter.spec.ts — eb154f63325
