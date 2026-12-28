# Execution Plan: Fix eval regression baseline selecting errored suite runs

Issue: #12596
Branch: `fix/eval-regression-baseline-errored-runs`
Owner: `kmrosiek`

## Goal

Prevent `resolveBaselineSuiteRun()` from choosing a completed eval suite run whose cases errored (`errorCount > 0`) or produced no measurable score (`passScore === null`) as the automatic regression baseline.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/lib/eval/evalReplayService.ts`: restrict `resolveBaselineSuiteRun()` to completed suite runs with `errorCount: 0` and `passScore: { $ne: null }`, and document the invariant.
- `packages/enterprise/src/modules/agent_orchestrator/__tests__/eval-runs-commands.test.ts`: align existing clean-baseline fixture with real entity defaults (`errorCount: 0`, `passScore: 1`) and add regression tests for partially errored, fully errored, unmeasurable (`passScore: null`), and clean-fallback baseline resolution.

### Non-goals

- Changing explicitly pinned baselines (`--baseline` / `baselineSuiteRunId`), which intentionally follow the caller's selection.
- Changing historical eval trend queries (`buildEvalTrend` / `computeEvalTrend`), which deliberately display errored runs in history.
- Any DB schema, migration, API shape, or UI changes.

## Implementation Plan

### Phase 1: Fix automatic eval regression baseline selection

1. **1.1 Exclude errored and unmeasurable suite runs in `resolveBaselineSuiteRun`** — add `errorCount: 0` and `passScore: { $ne: null }` to the query predicate in `packages/enterprise/src/modules/agent_orchestrator/lib/eval/evalReplayService.ts` and update its doc comment.
2. **1.2 Add unit tests for errored and unmeasurable baseline exclusion** — update the clean baseline fixture in `packages/enterprise/src/modules/agent_orchestrator/__tests__/eval-runs-commands.test.ts` and add unit tests verifying that errored/unmeasurable runs are skipped in favor of the latest clean completed run (or `null` when none exists), while a pinned baseline still wins.

## Risks

- Low risk: isolated to automatic baseline lookup in `agent_orchestrator`. Existing unit tests using fake `EntityManager` fixtures without `errorCount`/`passScore` defaults must be checked so no test breaks on missing default properties.

## Progress
PR: #12614

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fix automatic eval regression baseline selection

- [x] 1.1 Exclude errored and unmeasurable suite runs in resolveBaselineSuiteRun — 7f1b131de52
- [x] 1.2 Add unit tests for errored and unmeasurable baseline exclusion — f8a945331db
- [x] Post-review fix: use `findWithDecryption` in `resolveBaselineSuiteRun` so encrypted `summary` fields decrypt cleanly for callers like `buildEvalReport` — 44fe6fffdaf
