# Notify — 2026-12-30-eval-scorer-and-judge-foundations

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-29T23:21:00Z — run started
- Brief: Implement Workstream A (eval scorer & threshold foundations: G14, G21, G24/G25) and Workstream B (LLM judge input context, real gating & token/cost/span telemetry: G34, G35, G36) in `agent_orchestrator`.
- External skill URLs: none
- Design decisions locked from Step 0 research:
  - Judge `AgentSpan` uses `kind: 'system'` + `om.step.kind: 'llm_judge'` with OTel GenAI/cost/eval attributes (preserves OTLP export in `buildSystemSpan` while isolating agent-only `kind: 'llm'` consumers and `AgentRun.costMinor`).
  - `runLlmJudgeForRun` keeps exact `{ judged, skipped }` return shape and reports recorded verdicts via optional `JudgeCaseLinkage.onVerdict`.
  - `runInput` passed to `judge(...)` only when `rubric.includeInput === true`, keeping non-input callers and tests backward compatible.

## 2026-12-29T23:49:10Z — checkpoint 1 (steps 1.1..1.5)
- Commit range: `857a7294892..dec14af8a5b` (Phase 1 / Workstream A complete; PR #14897 draft open & claimed).
- Subagent delegations: Step 1.1 (`857a7294892`), Step 1.2 (`19d428259fa`), Step 1.3 (`621efeccc16`), Step 1.4 (`4bce7fc96a5`), Step 1.5 (`dec14af8a5b`).
- Validation: `@open-mercato/enterprise` typecheck PASS, 15/15 Jest suites (208/208 tests) PASS, `i18n:check-sync` PASS, `i18n:check-usage` PASS.
- UI browser check skipped: no running dev server and local `yarn db:migrate` is forbidden for the new `min_pass_score` migration; UI logic verified with React unit tests.
