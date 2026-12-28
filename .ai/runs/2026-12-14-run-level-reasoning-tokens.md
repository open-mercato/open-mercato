# Execution Plan: Run-Level Reasoning Tokens on Agent Runs

- **Issue:** #12598
- **Branch:** `feat/run-level-reasoning-tokens`
- **Engine:** `om-auto-create-pr (steps: 6, --loop: no)`

## Goal

Display run-level reasoning ("thinking") token totals alongside input and output tokens in the Agent Orchestrator trace detail header, TraceExplorer run Usage section, and traces-list tokens tooltip when reasoning tokens are present, omitting them when absent or zero, and wording the relationship to output tokens per runtime.

## Scope

Confined to `packages/enterprise/src/modules/agent_orchestrator/`:

- `components/types.ts` — add optional `reasoningTokens?: number | null` to `RunView` and map it in `mapRun` from `usage_detail.reasoning` / `usageDetail.reasoning`.
- `lib/trace/runCompare.ts` — export `sumOptionalNumbers` for reuse.
- `lib/trace/runReasoningTokens.ts` — pure helpers `resolveRunReasoningTokens`, `resolveRunReasoningTokensFromSpans`, and `reasoningOutputRelation`.
- `backend/traces/[id]/page.tsx` — show reasoning tokens in the trace detail header token strip.
- `components/trace/TraceExplorer.tsx` — show a Reasoning row in `RunDetails` Usage section with runtime-appropriate output relationship wording.
- `backend/traces/page.tsx` — include reasoning tokens in the `tokens` column tooltip while keeping the displayed token total unchanged.
- `i18n/{en,de,es,pl,ko}.json` — add localized labels for all five module locales.
- `__tests__/run-reasoning-tokens.test.ts` & `__tests__/trace-explorer.test.tsx` — unit tests for `mapRun`, the helper, and `TraceExplorer`.
- `__integration__/TC-AGENT-TRACE-005-step-metadata.spec.ts` — integration assertions for run-level reasoning token rendering and omission.

### Non-goals

- Pricing calculation changes (reasoning is already priced on its own meter).
- OpenCode run-level usage capture (#6240 / PR #7058).
- Cost-stats or KPI aggregate changes.
- Database schema changes, migrations, or API response changes.
- Fixing trace ingestion to persist span-level reasoning into `usage_detail` (#12291).

### Runtime Semantics Decision (verified on `main`)

- **`native`** (`nativeAgentRunner.ts` + `usageNormalizer.ts:118`): AI SDK 7 `outputTokens` includes reasoning tokens, while `usage_detail.output` excludes reasoning and `usage_detail.reasoning` stores the reasoning share. UI labels state reasoning is included in output (e.g. `incl. 300 reasoning`, `300 (part of output)`).
- **`opencode`** (`openCodeMessageTrace.ts:111-112`): OpenCode SSE reports `tokens.output` and `tokens.reasoning` separately (`output` excludes `reasoning`). UI labels state reasoning is separate from output (e.g. `+300 reasoning`, `300 (separate from output)`).
- **Other / external runtimes**: convention is unspecified, so UI uses neutral wording (`300 reasoning` / `300`).

## Implementation Plan

### Phase 1: Data model mapping & reasoning token helper

- **1.1** Add `reasoningTokens?: number | null` to `RunView` and map `usage_detail.reasoning` / `usageDetail.reasoning` in `mapRun` (`components/types.ts`).
- **1.2** Export `sumOptionalNumbers` from `lib/trace/runCompare.ts` and add `lib/trace/runReasoningTokens.ts` (`resolveRunReasoningTokens`, `resolveRunReasoningTokensFromSpans`, `reasoningOutputRelation`).

### Phase 2: Trace UI display & translations

- **2.1** Add reasoning token translation keys across `i18n/{en,de,es,pl,ko}.json`.
- **2.2** Display run-level reasoning tokens in `backend/traces/[id]/page.tsx`, `components/trace/TraceExplorer.tsx`, and `backend/traces/page.tsx`.

### Phase 3: Unit & integration tests

- **3.1** Add unit tests for `mapRun`, `resolveRunReasoningTokens`, `resolveRunReasoningTokensFromSpans`, `reasoningOutputRelation`, and `TraceExplorer` run Usage display.
- **3.2** Extend `TC-AGENT-TRACE-005-step-metadata.spec.ts` to assert run-level reasoning tokens on the trace detail header and explorer Usage section, and omission when absent.

## Risks

- Low risk: read-only mapping and display change; no DB migration, API contract change, or pricing change.
- `i18n:check-sync`, `i18n:check-values --baseline`, and `i18n:check-usage` require all new keys to be present across all 5 locales and statically referenced with literal keys.
- Existing `agent_orchestrator.traces.tokensSplit` is shared with `OverviewTab.tsx`, so reasoning tooltip variants use new keys rather than changing `tokensSplit`'s placeholder contract.

## Progress

PR: #12604

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Data model mapping & reasoning token helper

- [x] 1.1 Add reasoningTokens to RunView and mapRun — 1b23ac3923a
- [x] 1.2 Export sumOptionalNumbers and add runReasoningTokens helper — 900ad4b6e20

### Phase 2: Trace UI display & translations

- [x] 2.1 Add reasoning token i18n keys in en, de, es, pl, ko — a7f4daae610
- [x] 2.2 Render run-level reasoning tokens in trace header, TraceExplorer, and traces list tooltip — b659096d0fb

### Phase 3: Unit & integration tests

- [x] 3.1 Add unit tests for mapRun, reasoning helper, and TraceExplorer — 3c857335efc
- [x] 3.2 Extend TC-AGENT-TRACE-005 integration test for run-level reasoning tokens — 69b4fa63379
