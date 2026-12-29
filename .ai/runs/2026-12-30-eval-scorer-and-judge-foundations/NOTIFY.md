# Notify — 2026-12-30-eval-scorer-and-judge-foundations

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-29T23:21:00Z — run started
- Brief: Implement Workstream A (eval scorer & threshold foundations: G14, G21, G24/G25) and Workstream B (LLM judge input context, real gating & token/cost/span telemetry: G34, G35, G36) in `agent_orchestrator`.
- External skill URLs: none
- Design decisions locked from Step 0 research:
  - Judge `AgentSpan` uses `kind: 'system'` + `om.step.kind: 'llm_judge'` with OTel GenAI/cost/eval attributes (preserves OTLP export in `buildSystemSpan` while isolating agent-only `kind: 'llm'` consumers and `AgentRun.costMinor`).
  - `runLlmJudgeForRun` keeps exact `{ judged, skipped }` return shape and reports recorded verdicts via optional `JudgeCaseLinkage.onVerdict`.
  - `runInput` passed to `judge(...)` only when `rubric.includeInput === true`, keeping non-input callers and tests backward compatible.
