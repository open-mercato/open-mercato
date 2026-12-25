# Execution Plan: Agent Orchestrator quick wins (G45-signal, G8, G25, G28, G24)

## Goal

Deliver 5 independent, verified fixes in `packages/enterprise/src/modules/agent_orchestrator` in one cohesive PR:
1. **G45-signal**: pass `reason` in the `agent_orchestrator.proposal.ready` workflow signal payload (omitted when null so pre-existing workflow `context.reason` is preserved, never leaked to SSE broadcast).
2. **G8**: eliminate stale 6-model pricing drift by routing `ingestLlmAttributes.ts` through `resolveStaticPriceSchedule` + `normalizeAiSdkUsage` + `computeCost` and backing `modelPricing.ts` default lookups with `BUILTIN_PRICE_SNAPSHOT` (so `claude-sonnet-5` and all builtin models price accurately).
3. **G25**: resolve `eval_case_name` via a scoped batch query in `GET /api/agent_orchestrator/eval-runs/[id]`, map `evalCaseName` in `evalRunTypes.ts`, and render a Case column in `backend/eval-runs/[id]/page.tsx` with `colSpan={9}` and clean fallback for `evalSetSource === 'file'` / unnamed cases.
4. **G28**: map `outcome` / `outcomeHref` in `processTypes.ts`, stop click propagation on `<Link>` inside `ProcessOutcomeLink.tsx`, and render a non-sortable `outcome` column on `backend/processes/page.tsx`.
5. **G24**: (1) persist and return `name` in `api/eval-cases` and `api/eval-cases/[id]`; (2) allow disabling non-gate `'*'` assertions per agent via `enabled: false` while enforcing an order-independent policy floor on active `'*'` `gate` assertions across all 5 query paths (including `llmJudge` live mode); (3) return `SKIP` (`not_applicable`) from `confidence_threshold` (`min_confidence`) when `confidence === null` on `research` or `artifact` runs, while remaining fail-closed for `proposal` and `null`.

## Scope

- Package: `@open-mercato/enterprise` (`packages/enterprise/src/modules/agent_orchestrator/**`).
- Non-goals (explicitly untouched):
  - Standalone `G45` direct `executeProposal` on approve (separate architectural decision).
  - `G29`, `G32`, `G41` (separate PRs).
  - `packages/core/src/modules/workflows/lib/context-ledger.ts` (outside `@open-mercato/enterprise`).
  - Write-time `422` validation or UI toggle changes for `eval-assertions`.
  - Any files touched by open PRs #14328 or #14333.

## Implementation Plan

### Phase 1: G45-signal — pass `reason` in proposal-ready signal
- Add `reason?: string | null` to `ResumeWorkflowForProposalInput` in `lib/disposition/resume.ts`; conditionally spread `reason` into `signalHandler.sendSignal` payload only when `input.reason != null`; keep `emitAgentOrchestratorEvent` unchanged.
- Pass `reason: proposal.dispositionReason ?? null` from `commands/dispose.ts`.
- Add unit tests for `resumeWorkflowForProposal` and `dispose` forwarding.

### Phase 2: G8 — builtin pricing in ingest & legacy pricing path
- Update `lib/trace/ingestLlmAttributes.ts` to use `resolveStaticPriceSchedule` + `normalizeAiSdkUsage` + `computeCost`.
- Update `lib/runtime/modelPricing.ts` default lookup to read standard `input`/`output` rules from `BUILTIN_PRICE_SNAPSHOT` while preserving `OM_AGENT_MODEL_PRICING` parsing/warnings, `OM_AGENT_COST_CURRENCY`, and `'default' | 'env_override'` source labels.
- Add unit tests covering `claude-sonnet-5` in both `ingestLlmAttributes` and `modelPricing`.

### Phase 3: G25 — eval case names in eval-run detail API & UI
- Batch-load `AgentEvalCase` `{ id: { $in: uniqueCaseIds }, ...scope }` with `{ fields: ['id', 'name'] }` (no `deletedAt` filter, no manifest decryption) in `api/eval-runs/[id]/route.ts`, returning `eval_case_name`.
- Add `evalCaseName` to `EvalCaseRunRow` / `mapEvalCaseRun` in `components/evalRunTypes.ts`.
- Add Case column and update `colSpan={8}` → `colSpan={9}` in `backend/eval-runs/[id]/page.tsx`; add `agent_orchestrator.evalRuns.detail.case` to all 5 locale files.
- Add unit tests covering DB cases, soft-deleted/missing cases, and `evalSetSource === 'file'`.

### Phase 4: G28 — outcome column on main processes list
- Add `onClick={(event) => event.stopPropagation()}` on `<Link>` in `components/ProcessOutcomeLink.tsx`.
- Map `outcome` and `outcomeHref` in `components/processTypes.ts` (`ProcessProjection`, `ProcessListRow`, `mapProcessProjection`, `mapProcessListRow`, `buildSampleProcessList`).
- Add non-sortable `outcome` column to `backend/processes/page.tsx`; add `agent_orchestrator.process.list.col.outcome` to all 5 locale files.
- Add unit tests for `mapProcessListRow` outcome mapping and `ProcessOutcomeLink` click propagation.

### Phase 5: G24 — eval-cases `name`, assertion policy floor & disable, `min_confidence` SKIP
- Persist normalized `name` in `buildManualEvalCase` and `applyEvalCaseUpdate` (`api/eval-cases/route.ts`, without demoting `approved` status on metadata-only rename), and return `name` in `api/eval-cases/[id]/route.ts`.
- Make `resolveEffectiveAssertions` (`lib/eval/assertionResolution.ts`) order-independent by grouping `{ wildcard, specific }` per `key`, block weakening/disabling of active `'*'` `gate` assertions (both `severity !== 'gate'` and `enabled === false`), and drop `enabled === false` winners.
- Remove `enabled: true` SQL filter from `evalRuntimeService.ts`, `evalReplayService.ts`, `llmJudge.ts`, `manifest.ts`, and `enqueueLiveJudge.ts` (using `em.find` + `resolveEffectiveAssertions`); ensure `llmJudge.ts` always runs `resolveEffectiveAssertions` even when `linkage === undefined`; check resolved length before querying run details in `evalRuntimeService.ts`.
- Widen `ScorerRunView.resultKind` (`lib/eval/types.ts`) with `'artifact'` and update `confidenceThreshold` (`lib/eval/registry/agent.ts`) to return `skipped(SKIP_REASON.notApplicable, ...)` when `confidence === null` for `research`/`artifact`, and fail-closed for `proposal`/`null`.
- Update and expand unit tests for all 3 parts.

### Phase 6: Validation
- Run targeted `@open-mercato/enterprise` jest tests, package typecheck, and i18n checks (lean workspace policy).

## Risks

- `signal-handler.ts` spreads signal payload flat onto `instance.context`; omitting `reason` when null/undefined prevents clobbering existing `context.reason` on `approved` verdicts.
- `i18n-coverage.test.ts` requires exact key parity and alphabetical sorting across all 5 locale files (`en`, `pl`, `de`, `es`, `ko`).
- `enqueue-live-judge.test.ts` mocks `em.count` and will be updated alongside the switch to `em.find` + `resolveEffectiveAssertions`.

## Progress

PR: #14354

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: G45-signal

- [x] 1.1 Pass `reason` in `agent_orchestrator.proposal.ready` signal payload and add unit tests — 5ab306e038d

### Phase 2: G8

- [x] 2.1 Align `ingestLlmAttributes` and `modelPricing` with builtin pricing snapshot and add unit tests — 0c0b9a746a6

### Phase 3: G25

- [x] 3.1 Return and display eval case names in `eval-runs/[id]` API and detail table with unit tests — 663b276dac6

### Phase 4: G28

- [x] 4.1 Add `outcome` column to processes list with click-propagation fix and unit tests — e2e08d544b6

### Phase 5: G24

- [x] 5.1 Persist and return `name` in `eval-cases` API routes with unit tests — 82321c37e16
- [x] 5.2 Support per-agent non-gate assertion disable with order-independent gate floor across all eval paths — f58abfe1596
- [x] 5.3 Return `SKIP` from `confidence_threshold` on null confidence for `research` and `artifact` runs — 211aad77c56

### Phase 6: Validation

- [x] 6.1 Run scoped enterprise tests, typecheck, and i18n checks — 211aad77c56
