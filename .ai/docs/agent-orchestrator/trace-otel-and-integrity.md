# Agent Orchestrator — Trace Capture, OTel Export & Output Integrity

Reference extracted from `packages/enterprise/src/modules/agent_orchestrator/AGENTS.md`.
Specs: `.ai/specs/enterprise/agent-orchestrator/2026-10-21-agent-run-observability-full-fidelity.md`, `2026-10-21-otel-genai-trace-export.md`, `2026-10-21-output-integrity-guardrails.md`.

## Trace Capture and OTel Export (`lib/trace/`)

- **Capture policy (`capturePolicy.ts`):** level resolves per-agent override, tenant, deployment default, then clamps to `OM_AGENT_TRACE_CONTENT_MAX`. Level `off` must stay byte-identical to the legacy attributes. Read LLM span attributes through `readLlmSpanMetadata`, never ad-hoc keys.
- **Content capture (`full` only, `contentCapture.ts`):** build artifacts through the redacting, capped builders and upload to `AGENT_TRACE_CONTENT_NAMESPACE`; never put prompt or response text on spans. Upload failures set `om.content.status = storage_unavailable` and never fail the run. Content is read only through `runs/[id]/artifact` (content kinds need `trace.view_content`, key must be referenced by the run, 410 when expired/missing, access-logged). Retention (`contentRetention.ts`) enumerates keys from the DB, never storage listings, and never mutates span/bundle rows; its per-organization cursors live in `agent_trace_content_retention_cursors` (atomic upsert).
- **OTel export:** opt-in (deployment switch + tenant setting + allowlist) and fail-open: never throw into a run; report failures with `reportError` codes. Never export encrypted or free-text fields; pass string attributes through `redactAttributeValues`; derive ids only via `lib/trace/otel/ids.ts`. Prompt/response content leaves only through `loadRunExportContent` + `genAiContent` (three locks, access-logged, second redaction pass that follows the run's `om.capture.redactPii` — secrets always, PII only with it on; content attributes skip the email part of `redactAttributeValues`). Tenant endpoints only through `resolveOtelExportDestination` (vetted, pinned, fail closed). Record export outcomes only through `recordOtelExportOutcome` (appends to `agent_trace_exports`, never throws); export health is derived from that ledger per organization (`readOtelExportHealth`). No `@opentelemetry/*` imports.
- Docs: `apps/docs/docs/framework/ai-assistant/agent-trace-*.mdx`.
- Gated integration tests: `.ai/qa/gated-integration-tests.md`.

## Output Integrity (`lib/guardrails/integrity/`)

`defineAgent({ integrity, untrustedInputs })`; paths are relative to the result envelope (`data.findings[*]`).

- Rules run in declaration order after the output schema; `abstain_or_review` MUST be last. One `AgentGuardrailCheck` per rule with `evidence.ruleId`; evidence holds counts, pointers, and reason codes, never input text.
- A rule asks for a human by writing `holdsAutoApproval: true` on a `warn` row — the disposition gate holds those (`auto_disposition_block='guardrail'`). `route: 'review'` also emits `run.review_requested` (non-proposal runs notify a human: `subscribers/run-review-requested-notification.ts`). Shadow mode (`OM_AGENT_INTEGRITY=off`) strips the flag.
- Untrusted input fields are screened as `sourceKind: 'input'` spans and rendered as nonce-delimited blocks; never interpolate them into the prompt yourself.
- The run API `integrity` summary is derived from the check rows (`summary.ts`) — add new outcomes there, not in routes. The pre-repair output is an encrypted artifact (`rawOutputKey`, `kind=raw_output`), never inline.
- OpenCode checks only the submitted outcome: the integrity rules when declared, else schema + `tool_scope`; no grounding or untrusted inputs.
