# Execution plan — Harden NativeAgentRunner loop: AbortSignal propagation + 1-turn structured-output repair retry

## Goal

Propagate cooperative `AbortSignal` cancellation (and honor `ctx.runTimeoutMs`) through `AgentRuntimeService` and `NativeAgentRunner` so aborted/timed-out MCP dispatches stop LLM execution immediately, release `providerBudget`/admission slots, and settle `AgentRun` as `'cancelled'`, and add a bounded 1-turn tool-free structured-output repair retry for native runs (enabled by default with per-agent `outputRepair: false` opt-out, deterministic for offline `modelReplay`, and recorded as a dedicated `llm` span with `om.step.kind = 'structured_output_repair'`).

## Scope

- **Cooperative cancellation (`AbortSignal` + `ctx.runTimeoutMs`):**
  - `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/persistence.ts`: additive `abortSignal?: AbortSignal` on `AgentRunCtx`, plus `cancelRun(...)` helper.
  - `packages/enterprise/src/modules/agent_orchestrator/commands/runs.ts`: additive `agent_orchestrator.runs.cancel` command setting `status = 'cancelled'` (preserving existing usage/cost stamping and `agent_orchestrator.run.completed` event). Zero DB migrations.
  - `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/errors.ts` & `agentRuntime.ts`: additive `AgentRunCancelledError` (re-exported from `agentRuntime.ts`).
  - `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/aiAgentRunDispatcher.ts`: pass `dispatch.signal` as `ctx.abortSignal` into `agentRuntime.run(...)` while keeping defensive `throwIfAborted` / `raceWithAbort`.
  - `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/admission.ts` & `providerBudget.ts`: accept optional `abortSignal?: AbortSignal` to abort queued waits and 429 retry backoffs immediately and release slots cleanly.
  - `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/nativeAgentRunner.ts` (+ `runContext.ts` / `ai-tools.ts` for nested `delegate_agent` propagation): honor `ctx.runTimeoutMs`, combine deadline + `ctx.abortSignal` into a per-run `AbortController`, forward `abortSignal` to `runWithProviderBudget` and `runAiAgentObject`, cancel cleanly without starting repair or creating proposals, and capture partial trace + usage.
  - `packages/enterprise/src/modules/agent_orchestrator/components/cockpitStatus.tsx` & `i18n/{en,pl,de,es,ko}.json`: support `'cancelled'` in `RunStatusState`, `runStatusMap` (`neutral`), `runStatusLabelKey`, and localized `agent_orchestrator.runStatus.cancelled`.
- **Bounded 1-turn structured-output repair retry:**
  - `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/defineAgent.ts` & `lib/sdk/fileAgentGovernance.ts` (+ generator schema if `GOVERNANCE.json` validates keys): additive optional `outputRepair?: boolean` (default `true` when omitted; `false` disables repair for that agent).
  - `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/structuredOutputFailure.ts`: helper to build a bounded, redacted, deterministic repair prompt (original rendered input, bounded prior tool observations / previous invalid draft, capped Zod issue summary without raw secrets/timestamps/new nonces).
  - `packages/enterprise/src/modules/agent_orchestrator/lib/runtime/nativeAgentRunner.ts`: on `AI_NoObjectGeneratedError` / `AI_NoOutputGeneratedError` (when recovered output does not satisfy `entry.schema`) or schema-invalid output, run at most **1** tool-free (`enableTools: false`) repair turn through `runAiAgentObject` under `runWithProviderBudget` when `entry.outputRepair !== false`, not aborted, and within `deadlineAtMs`. Reuse `callSettings`, `output.schema`, `abortSignal`, and trace observation.
  - `packages/enterprise/src/modules/agent_orchestrator/lib/trace/genAiAttributes.ts`, `lib/runtime/nativeTraceCapture.ts`, `lib/runtime/nativeModelCallRecorder.ts`: add `OM_LLM_ATTRIBUTES.stepKind = 'om.step.kind'` (`'structured_output_repair'`), record the repair call as its own `llm` span with accurate tokens/cost/call metadata while keeping `captureLevel === 'off'` byte-identical to legacy attributes.
- **Tests:**
  - Unit tests in `structured-output-failure.test.ts`, `ai-agent-run-dispatcher.test.ts`, `native-runner-wiring.test.ts`, `provider-budget.test.ts`, `admission.test.ts`, `model-replay.test.ts`, and `cockpitStatus` / `runs` command coverage.

## Non-goals

- Zero DB migrations.
- No global env kill-switch (`OM_AGENT_OUTPUT_REPAIR`) — per-agent `outputRepair: false` opt-out is sufficient.
- Never invoke tools during the repair turn (`enableTools: false`).
- Do NOT modify `resolveEffectiveToolAcl.ts`, `http-server.ts`, or `evidenceQuote.ts`.
- Do NOT change `packages/ai-assistant` contracts unless strictly required (existing `runAiAgentObject` already accepts `abortSignal`).

## Implementation Plan

### Phase 1: Cooperative cancellation (`AbortSignal`, `runTimeoutMs`, `'cancelled'` status)

- 1.1 Add `AgentRunCancelledError`, `agent_orchestrator.runs.cancel` command, `cancelRun()` + `AgentRunCtx.abortSignal`, and `'cancelled'` status UI/i18n (`cockpitStatus.tsx`, `i18n/*.json`)
- 1.2 Wire optional `abortSignal` through `admission.ts`, `providerBudget.ts`, `agentRuntime.ts`, `aiAgentRunDispatcher.ts`, `runContext.ts`, and `ai-tools.ts` (`delegate_agent`)
- 1.3 Wire `ctx.runTimeoutMs` and combined `AbortController` into `NativeAgentRunner` (cancel model calls, settle `AgentRun` as `'cancelled'` with usage + partial trace)

### Phase 2: Bounded 1-turn structured-output repair retry & trace/replay integration

- 2.1 Add per-agent `outputRepair?: boolean` opt-out to `defineAgent.ts`, `fileAgentGovernance.ts`, and file-agent generator validation (if applicable)
- 2.2 Add deterministic, bounded, redacted repair prompt builder in `structuredOutputFailure.ts` and `om.step.kind` trace attribute support in `genAiAttributes.ts` / `nativeTraceCapture.ts`
- 2.3 Implement 1-turn tool-free repair retry in `NativeAgentRunner` with per-step LLM trace attribution, token/cost aggregation, and deterministic `modelReplay` compatibility

### Phase 3: Tests & Validation

- 3.1 Add/update unit tests for `AbortSignal` cancellation (`ai-agent-run-dispatcher.test.ts`, `admission.test.ts`, `provider-budget.test.ts`, `native-runner-wiring.test.ts`)
- 3.2 Add/update unit tests for repair retry, trace `om.step.kind`, `outputRepair: false`, and offline `modelReplay` (`structured-output-failure.test.ts`, `native-runner-wiring.test.ts`, `model-replay.test.ts`)
- 3.3 Run scoped validation and full validation gate

## Risks

- Existing test `native-runner-wiring.test.ts` (`leaves a code agent structured-output failure as it was`) assumed code agents rethrow `AI_NoObjectGeneratedError` without repair; updated to reflect default-on repair for all native agents plus explicit `outputRepair: false` opt-out coverage.
- Repair `runAiAgentObject({ enableTools: false })` emits a synthesized model call with `stepNumber: 0`; attaching the repair call directly to the repair `NativeStepRecord` avoids colliding with primary step 0 in `attachModelCallsToSteps`.
- When `dispatch.signal` aborts `aiAgentRunDispatcher.runObject`, `raceWithAbort` rejects immediately for the caller while `NativeAgentRunner` finishes settling `AgentRun` (`cancelled`) and partial trace without unhandled promise rejections.

## Progress

PR: #12680

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Cooperative cancellation (`AbortSignal`, `runTimeoutMs`, `'cancelled'` status)

- [x] 1.1 Add AgentRunCancelledError, runs.cancel command, cancelRun helper, AgentRunCtx.abortSignal, and cancelled status UI/i18n — 6171e42657d
- [x] 1.2 Wire optional abortSignal through admission, providerBudget, agentRuntime, aiAgentRunDispatcher, runContext, and delegate_agent — 6171e42657d
- [x] 1.3 Wire ctx.runTimeoutMs and combined AbortController into NativeAgentRunner — 6171e42657d

### Phase 2: Bounded 1-turn structured-output repair retry & trace/replay integration

- [x] 2.1 Add per-agent outputRepair opt-out in defineAgent and fileAgentGovernance — eb84d45bf2f
- [x] 2.2 Add bounded deterministic repair prompt builder and om.step.kind trace attribute support — eb84d45bf2f
- [x] 2.3 Implement 1-turn tool-free repair retry in NativeAgentRunner with trace and usage aggregation — eb84d45bf2f

### Phase 3: Tests & Validation

- [x] 3.1 Add unit tests for cooperative cancellation across dispatcher, admission, providerBudget, and NativeAgentRunner — cb8d9b03cb2
- [x] 3.2 Add unit tests for structured-output repair retry, trace attributes, opt-out, and offline modelReplay — cb8d9b03cb2
- [x] 3.3 Run validation gate and finalize PR — cb8d9b03cb2
