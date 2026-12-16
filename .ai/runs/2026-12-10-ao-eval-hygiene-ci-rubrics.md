# Execution Plan: Agent Orchestrator Eval Hygiene, Offline CI & Built-in Rubrics

## Goal

Close six evaluation hygiene and DX gaps in `@open-mercato/enterprise` (`agent_orchestrator`): propagate `source: 'eval'` through `delegate_agent` across both native and session-backed MCP paths, preserve `mocks` in YAML serialization, surface explicit warnings when DB import omits file-only `fixtures`/`mocks`, expose `--fixture-match strict|ordered`, ship a dual-track offline/nightly GitHub Actions starter with updated eval CI docs, and add four enterprise built-in judge rubrics.

## Scope

- **Runtime eval-source propagation:** Add `ActiveAgentRunContext` and `resolveActiveAgentRunContext` in `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/activeAgent.ts` (preserving `resolveActiveAgentId`), wire `delegate_agent` in `ai-tools.ts` to forward `parentRunId` and `source` on both in-process and cross-process MCP paths, and update the stale `LIMITATION` comment in `lib/eval/evalReplayService.ts`.
- **YAML serialization:** Add `'mocks'` to `CASE_KEY_ORDER` with deterministic nested key ordering in `lib/eval/evalSetYaml.ts`.
- **Import warnings for omitted `fixtures`/`mocks`:** Compute and return additive `omitted` (`{ fixtures, mocks }`) and `warnings` in `commands/evalSets.ts` and `POST /api/agent_orchestrator/eval-sets/import`, print warnings in CLI `eval-set import`, and display DS-compliant warning UI + flash in `EvalSetImportDialog.tsx` (`components/evalSetImport.ts`) across all 5 locales (`en/de/es/pl/ko`).
- **Fixture matching mode:** Add CLI flag `--fixture-match strict|ordered` (default `strict`) in `lib/eval/toolFixtures.ts` and `cli.ts`, forwarded through `evalReplayService.ts` to `ToolReplayContext.match`.
- **Built-in enterprise rubrics:** Add `citation_accuracy`, `policy_compliance`, `conciseness_and_clarity`, and `safe_refusal` to `lib/eval/rubrics/builtins.ts` (3-choice scale, `temperature: 0`, `samples: 3`) with all 5 locale titles and updated unit/integration tests.
- **Offline CI starter & docs:** Add `starters/ci/agent-evals.yml` (dual-track free `--offline true` PR gate + nightly live eval), link it from `starters/README.md`, and update `apps/docs/docs/framework/ai-assistant/agent-eval-ci.mdx` (fix optimistic-locking note from PR #11509, document omitted import warnings, `--fixture-match`, expanded built-in rubrics, and the dual-track workflow).

### Non-goals

- No database migrations (AO squash-only).
- No tenant rubric editor UI.
- No changes to `EvalRegressionSection.tsx` or `compareSuiteRuns.ts`.
- No breaking changes to existing API, CLI, or rubric contracts.

## Implementation Plan

### Phase 1: Runtime eval-source propagation & YAML serialization fix
- 1.1 Propagate `source` via `ActiveAgentRunContext` in `activeAgent.ts` and `delegate_agent` (`ai-tools.ts`), update stale comment in `evalReplayService.ts`, and add unit tests.
- 1.2 Include `'mocks'` in `CASE_KEY_ORDER` with deterministic nested ordering in `evalSetYaml.ts` and add round-trip tests.

### Phase 2: Omitted `fixtures`/`mocks` warnings on import
- 2.1 Return additive `omitted` and `warnings` from `importEvalSetCommand` and `POST /eval-sets/import` (including OpenAPI docs) with unit tests.
- 2.2 Surface omitted `fixtures`/`mocks` warnings in CLI `eval-set import`, `components/evalSetImport.ts`, `EvalSetImportDialog.tsx` (DS-compliant), and all 5 locales (`en/de/es/pl/ko`) with unit tests.

### Phase 3: `--fixture-match` flag & built-in enterprise rubrics
- 3.1 Add `--fixture-match strict|ordered` (default `strict`) across `toolFixtures.ts`, `cli.ts`, and `evalReplayService.ts` with unit tests.
- 3.2 Add 4 enterprise built-in rubrics in `builtins.ts`, localize all 5 i18n files, and update `eval-rubrics.test.ts` and `TC-AGENT-EVAL-SET-001.spec.ts`.

### Phase 4: Offline CI starter & documentation
- 4.1 Add `starters/ci/agent-evals.yml`, link from `starters/README.md`, and update `apps/docs/docs/framework/ai-assistant/agent-eval-ci.mdx`.

## Risks

- Changing `BUILTIN_RUBRICS` affects exact-array assertions in unit tests (`eval-rubrics.test.ts`); existing built-in keys and prompts stay byte-identical so no existing manifest hash changes.
- Cross-process `resolveActiveAgentRunContext` must fail soft when `em` is absent in minimal test containers so existing `delegate_agent` mocks keep passing.
- `EvalSetImportDialog.tsx` must stay DS-compliant (`Alert status="warning"`, zero hardcoded colors, all 5 locales synchronized).

## Progress
PR: #12211

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Runtime eval-source propagation & YAML serialization fix

- [x] 1.1 Propagate `source` via `ActiveAgentRunContext` in `delegate_agent` — 7cba4efee6
- [x] 1.2 Add `'mocks'` to `CASE_KEY_ORDER` in `evalSetYaml.ts` — 579a246050
- [x] Post-review fix: report telemetry errors on `activeAgent.ts` fallback catches — 363e2f567b

### Phase 2: Omitted `fixtures`/`mocks` warnings on import

- [x] 2.1 Return additive `omitted` and `warnings` from import command and route — 6f4c0cb424
- [x] 2.2 Surface import warnings in CLI, `EvalSetImportDialog.tsx`, and 5 locales — f9a29a1adf

### Phase 3: `--fixture-match` flag & built-in enterprise rubrics

- [x] 3.1 Add `--fixture-match strict|ordered` CLI flag and wire to replay — c32fc9c621
- [x] 3.2 Add 4 enterprise built-in rubrics with 5-locale titles and tests — 6cc7552dcc

### Phase 4: Offline CI starter & documentation

- [x] 4.1 Add `starters/ci/agent-evals.yml` and update `agent-eval-ci.mdx` — 1e08849e37
