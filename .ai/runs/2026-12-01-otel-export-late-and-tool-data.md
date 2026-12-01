# OTel export: re-export after late decisions and judge results, native tool call ids

Status: in-progress

## Goal

Close gap C-7 of the PR #9648 coverage audit (feature row 20, "OTLP over JSON and protobuf, GenAI conventions"): the agent trace OTel export must carry human proposal decisions and async LLM-judge results that land after the first export, and native runs must record the tool call id so tool arguments and results are exported when content export is allowed.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator`:
  - a re-export trigger for `agent_orchestrator.proposal.disposed` (loads the proposal's run, tenant + organization scoped, and reuses the existing run-event gate);
  - a re-export trigger in the `llm-judge` worker when the judge wrote at least one result;
  - native trace capture keeps the AI SDK `toolCallId` and stores it on the tool span as `gen_ai.tool.call.id`.
- Unit tests for each trigger and for the native tool span id, plus a mapper test that exports tool content for a native-shaped span.
- Docs (`apps/docs/docs/framework/ai-assistant/agent-trace-otel-export.mdx`) and the spec's implementation notes.

## Non-goals

- OpenCode tool content (needs call ids AND tool-call parts in the reconstructed message artifacts) — follow-up.
- Delta-only re-export (sending only the new disposition span); the spec's at-least-once full re-send stays.
- Any change to event payloads, the export ledger, or the queue contract.

## Implementation Plan

### Phase 1: Re-export triggers

- 1.1 `proposal.disposed` subscriber + `enqueueOtelExportForDisposedProposal` helper, with unit tests.
- 1.2 `llm-judge` worker enqueues a re-export after `judged > 0`, with unit tests.

### Phase 2: Native tool call id

- 2.1 Keep `toolCallId` in `NativeStepToolCall` / `buildNativeStepRecord`, write `gen_ai.tool.call.id` on native tool spans; unit tests (capture + mapper content).

### Phase 3: Docs and spec

- 3.1 Update the OTel export docs page and the spec implementation notes.

## Risks

- Each decision re-sends the whole run (deterministic ids; documented at-least-once). Backends that do not merge repeated spans show duplicates — already documented.
- Re-export is best-effort; a failed enqueue is reported and swallowed like the existing triggers.

## Progress

PR: #11378

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Re-export triggers

- [x] 1.1 proposal.disposed re-export subscriber — 24608c8858
- [x] 1.2 llm-judge worker re-export — 2a458480e3

### Phase 2: Native tool call id

- [x] 2.1 Native tool spans record gen_ai.tool.call.id — 3d5fa7fcfe

### Phase 3: Docs and spec

- [x] 3.1 Update docs and spec notes — 843fd73dbb
