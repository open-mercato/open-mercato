# Execution Plan: Agent Orchestrator Regression Dashboard UX Fixes

Source doc: `.ai/specs/enterprise/agent-orchestrator/2026-11-17-eval-regression-dashboard.md`
Engine: `om-auto-create-pr (steps: 6, --loop: no)`

## Goal

Fix three usability defects in the Agent Orchestrator Regression Dashboard: dataset filtering not updating the "Agent versions" table, multi-trial (`--repeat > 1`) trace links pointing to a passing trial instead of the failing/erroring trial, and the lack of UI controls to compare any two completed runs (`Base` and `Head`) of an agent.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/lib/eval/regression/trendSummary.ts` (new browser-safe pure module extracted from `buildEvalTrend.ts` so backend and UI share one version-aggregation implementation across pinned labels, frozen manifest hashes, and unpinned runs)
- `packages/enterprise/src/modules/agent_orchestrator/lib/eval/regression/buildEvalTrend.ts` (delegate pure trend/version computation to `trendSummary.ts`, keeping all exports backward-compatible)
- `packages/enterprise/src/modules/agent_orchestrator/lib/eval/regression/compareSuiteRuns.ts` (prefer first `failed`/`error` trial with `agentRunId` when aggregated side status is `failed` or `error`; fallback to first trial with `agentRunId`)
- `packages/enterprise/src/modules/agent_orchestrator/api/eval-runs/compare/route.ts` (align OpenAPI description with representative trial selection)
- `packages/enterprise/src/modules/agent_orchestrator/components/evalRegression.tsx` (shared readable run-option label formatting helper)
- `packages/enterprise/src/modules/agent_orchestrator/backend/agents/[id]/components/EvalRegressionSection.tsx` (filter "Agent versions" table consistently with the selected dataset via shared `summarizeEvalTrendVersions`, plus arbitrary Base/Head compare picker)
- `packages/enterprise/src/modules/agent_orchestrator/backend/eval-runs/compare/page.tsx` (header Base/Head run switcher with swap action)
- `packages/enterprise/src/modules/agent_orchestrator/i18n/{en,de,es,pl,ko}.json` (new i18n keys in all 5 locales)
- `packages/enterprise/src/modules/agent_orchestrator/__tests__/eval-regression.test.ts` (unit coverage for multi-trial trace selection and dataset-filtered version summaries)
- `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-EVAL-REGRESSION-001.spec.ts` and `helpers/evalRegressionFixtures.ts` (integration coverage for dataset-filtered versions table, multi-trial failing trace link, and arbitrary Base/Head run selection)

## Non-goals

- No database schema changes or migrations.
- No changes to `evalReplayService.ts`, `cli.ts`, or `agent-eval-ci.mdx`.
- No breaking changes to existing API routes, query schemas, or response shapes.

## Implementation Plan

### Phase 1: Shared trend aggregation and multi-trial trace selection

- Extract browser-safe `computeEvalTrend`, `summarizeEvalTrendVersions`, and `datasetKeyOf` into `lib/eval/regression/trendSummary.ts` and re-export from `buildEvalTrend.ts`.
- Update `compareSuiteRuns.ts` with `selectRepresentativeAgentRunId(trials, status)` preferring the first `failed`/`error` trial that has an `agentRunId` when the side's aggregated status is `failed` or `error`, falling back to the first trial with an `agentRunId`. Update the OpenAPI description in `api/eval-runs/compare/route.ts`.

### Phase 2: Regression dashboard & compare page UI + i18n

- Update `EvalRegressionSection.tsx` so changing the dataset selector filters the "Agent versions" table consistently using the shared `summarizeEvalTrendVersions(points)` helper (working for manifest hashes, `evalSetVersion` pins, and unpinned runs without hiding the dataset selector), and add a DS-compliant Base/Head picker with readable labels (agent version, date, dataset, pass score) to open any pair comparison.
- Add a Base/Head run switcher (and swap button) to `/backend/eval-runs/compare/page.tsx` populated from the agent's completed runs, and add all new i18n keys to `en`, `de`, `es`, `pl`, and `ko`.

### Phase 3: Unit & integration tests

- Add unit tests in `eval-regression.test.ts` covering multi-trial representative trace selection (`failed`, `error`, null-`agentRunId` fallback, `passed`) and `summarizeEvalTrendVersions` parity on dataset-filtered points.
- Extend `TC-AGENT-EVAL-REGRESSION-001.spec.ts` to verify dataset filtering of the versions table, multi-trial failing trace link, and selecting arbitrary Base/Head runs in the UI.

## Risks

- Dataset keys can come from frozen manifest hashes (`summary.__evalSet.version`), `evalSetVersion` labels, or `null` (unpinned). Sharing the pure `summarizeEvalTrendVersions` helper between `buildEvalTrend.ts` and `EvalRegressionSection.tsx` avoids empty responses from `where.evalSetVersion = ...` on manifest-hashed or unpinned runs while keeping one single source of truth.
- On the compare page, an older compared run may fall outside the newest 50 trend points; include `comparison.base` and `comparison.head` in the switcher options if absent so the selects always display valid selections.

## Progress

PR: #12209

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Shared trend aggregation and multi-trial trace selection

- [x] 1.1 Extract browser-safe trend version summary helper shared by buildEvalTrend and UI — 387e145fed
- [x] 1.2 Prefer failing/erroring trial agentRunId in compareSuiteRuns for multi-trial cases — 09ea677f02

### Phase 2: Regression dashboard & compare page UI + i18n

- [x] 2.1 Filter versions table by dataset and add arbitrary Base/Head compare picker in EvalRegressionSection — 73f8dc0e63
- [x] 2.2 Add Base/Head run switcher to compare page and add 5-locale i18n keys — d5f254cb29

### Phase 3: Unit & integration tests

- [x] 3.1 Add unit tests for multi-trial trace selection and filtered version aggregation — 15f90b91db
- [x] 3.2 Extend TC-AGENT-EVAL-REGRESSION-001 integration test for all three UX fixes — d382a736ba
