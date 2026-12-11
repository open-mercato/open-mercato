# Execution Plan: Full Side-by-Side Diff in RunCompareDialog

- **Date:** 2026-12-11
- **Slug:** `ao-run-compare-side-by-side`
- **Branch:** `feat/ao-run-compare-side-by-side`
- **Base:** `main`
- **Engine:** `om-auto-create-pr` (steps: 7, `--loop`: no)
- **Source doc:** `.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-run-observability-full-fidelity.md`

## Goal

Extend agent run comparison (`runCompare.ts`, `GET /api/agent_orchestrator/runs/[id]/compare`, and `RunCompareDialog.tsx`) to deliver a complete side-by-side diff covering metrics & economics deltas (duration, tokens, cost, LLM steps, tool calls, guardrails), final output JSON-path diff (with S3 offload read + inline fallback), per-step `llm_response` diff (strictly gated by `agent_orchestrator.trace.view_content` with `access_logs` audit), a tabbed KPI-strip dialog UI compliant with Open Mercato DS rules, arbitrary second-run selection (recent runs of the same agent + manual UUID input), and 5-locale i18n coverage (`en`, `de`, `es`, `pl`, `ko`).

## Approved Plan-Gate Decisions

1. **Final Output Diff ACL:** gated by `agent_orchestrator.trace.view` (consistent with `GET /runs/[id]` and `GET /runs/[id]/artifact?kind=output`); `agent_orchestrator.trace.view_content` + `access_logs` strictly gates `llm_request` and `llm_response`.
2. **API Shape (Symmetric Contract with Backward-Compatible Bridge):** extend `GET /api/agent_orchestrator/runs/[id]/compare` with the symmetric contract while keeping deprecated legacy fields as additive bridges (`earliest-removal=0.12.0`, per `BACKWARD_COMPATIBILITY.md` §7):
   - `left` / `right`: `content: { request: ContentSideStatus, response: ContentSideStatus }` + `outputSource: 'artifact' | 'inline' | 'none'` + deprecated `contentStatus` (alias of `content.request`)
   - top-level `metrics: { left, right, delta }`
   - `diff`: `{ manifest, params, output, request?: { systemPrompt, messages, tools }, response?: { text, toolCalls, object?, finishReason }, systemPrompt?, messages?, tools? }` (deprecated top-level request diff fields mirror `diff.request.*`).
   - Documented in `upgrade-notes/unreleased/2026-12-11-agent-run-compare-symmetric-response-fields.md` and `.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-run-observability-full-fidelity.md`.
3. **Offloaded Final Output:** when `run.outputArtifactKey` is present, read the decrypted full artifact via `readArtifact(..., ARTIFACT_REFS.runOutput, key)` and fall back to inline `run.output` if storage is unavailable or missing.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/lib/trace/runCompare.ts`
- `packages/enterprise/src/modules/agent_orchestrator/api/runs/[id]/compare/route.ts`
- `packages/enterprise/src/modules/agent_orchestrator/components/trace/runCompareView.ts`
- `packages/enterprise/src/modules/agent_orchestrator/components/trace/RunCompareDialog.tsx`
- `packages/enterprise/src/modules/agent_orchestrator/i18n/{en,de,es,pl,ko}.json`
- `packages/enterprise/src/modules/agent_orchestrator/__tests__/run-compare.test.ts`
- `packages/enterprise/src/modules/agent_orchestrator/__tests__/run-compare-route.test.ts`
- `packages/enterprise/src/modules/agent_orchestrator/__tests__/run-compare-dialog.test.tsx`
- `packages/enterprise/src/modules/agent_orchestrator/__integration__/TC-AGENT-TRACE-007-run-compare.spec.ts`

## Non-Goals

- No database migrations.
- Do NOT modify `modelPricing.ts`.
- Do NOT modify `GuardrailsCard.tsx` or review queues.
- Do NOT modify design-system governance files.

## Implementation Plan

### Phase 1: Pure Diff Helpers & Symmetric Compare API

- **1.1** Extend `runCompare.ts` with bounded helpers for run metrics & deltas (`summarizeRunMetrics`, `diffRunMetrics`), final output diff (`diffFinalOutput`), and per-step `llm_response` extraction & diff (`readResponseContent`, `diffResponseContent`).
- **1.2** Update `api/runs/[id]/compare/route.ts` to query `AgentToolCall` and `AgentGuardrailCheck` in `runScope`, resolve final output (S3 offload with inline fallback), read `llm_response` gated by `trace.view_content` + `access_logs`, and return the symmetric response schema with updated `openApi`.

### Phase 2: RunCompareDialog UI & 5-Locale Translations

- **2.1** Update `runCompareView.ts` schemas/types and recent-run candidate helpers (support selecting any recent run of the same agent while keeping `rerunOfRunId` / previous-run default selection, plus UUID validation helper).
- **2.2** Upgrade `RunCompareDialog.tsx` with DS-compliant KPI delta strip, three underline tabs (*Summary & Manifest*, *Request*, *Response & Output*), per-step response diff & final output diff sections, and recent-runs selector + manual UUID input.
- **2.3** Add complete translations across all 5 locales (`en`, `de`, `es`, `pl`, `ko`) and verify `i18n:check-sync`, `i18n:check-values`, and `i18n:check-usage`.

### Phase 3: Unit Tests, Integration Tests, Validation & QA

- **3.1** Expand unit tests (`run-compare.test.ts`, `run-compare-route.test.ts`, `run-compare-dialog.test.tsx`) and update/expand `TC-AGENT-TRACE-007-run-compare.spec.ts`.
- **3.2** Run full validation gate, `om-auto-review-pr`, and `om-auto-qa-pr` with UI screenshots attached to the PR.

## Risks

- **Backward compatibility (`GET /runs/[id]/compare`):** mitigated per `BACKWARD_COMPATIBILITY.md` §7 by keeping `left/right.contentStatus` and top-level `diff.{systemPrompt,messages,tools}` as `@deprecated` additive bridges (`earliest-removal=0.12.0`), documented in `upgrade-notes/unreleased/2026-12-11-agent-run-compare-symmetric-response-fields.md` and the full-fidelity observability spec.
- **Mixed currencies / missing metrics:** cost deltas return `null` when currencies differ or either side lacks cost data.
- **Large payload diffing:** all text and JSON diffs remain bounded by `TEXT_DIFF_LIMITS` and `JSON_DIFF_LIMITS` with explicit `truncated` flags.

## Progress

PR: #12235

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Pure Diff Helpers & Symmetric Compare API

- [x] 1.1 Extend runCompare.ts with metrics delta, final output diff, and response content diff helpers — 0604970d95
- [x] 1.2 Update GET /api/agent_orchestrator/runs/[id]/compare route to symmetric contract with output offload and llm_response diff — 0604970d95

### Phase 2: RunCompareDialog UI & 5-Locale Translations

- [x] 2.1 Update runCompareView.ts schemas, delta formatters, and recent-run/UUID candidate helpers — daf9ee9bc9
- [x] 2.2 Upgrade RunCompareDialog.tsx with KPI delta strip, 3 tabs, response/output diffs, and manual UUID selector — daf9ee9bc9
- [x] 2.3 Add translations in all 5 locales (en, de, es, pl, ko) — daf9ee9bc9

### Phase 3: Unit Tests, Integration Tests, Validation & QA

- [x] 3.1 Update and expand unit tests and TC-AGENT-TRACE-007 integration spec — bbf89a11a5
- [x] 3.2 Run full validation gate, code review, and browser QA with screenshots — 95ec7cdc8b
