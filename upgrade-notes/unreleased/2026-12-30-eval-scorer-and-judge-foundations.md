---
pr: 14897
---

## Agent Orchestrator: Eval Scorer Foundations, Suite Pass Threshold & LLM Judge Gating/Telemetry (#14897)

Extends the `agent_orchestrator` evaluation plane with wildcard path traversal, two new built-in deterministic scorers, an extensible custom scorer registration SDK, an optional suite-level `min_pass_score` threshold, wildcard assertion shadow-override toggling, file eval-set case name resolution, optional fenced `run.input` context for LLM judges, real opt-in LLM judge gating, and isolated judge token/cost/span telemetry.

### Database & Migrations

- **Stacked migration:** Run `yarn db:migrate` to apply `Migration20261230120000_eval_suite_min_pass_score`, which adds the nullable `min_pass_score` (`real`) column to `agent_eval_suite_runs`.
- **Backward compatibility:** Existing suite runs have `min_pass_score = null` and preserve prior outcome behavior unchanged. When `minPassScore` (`0..1`) is set via `POST /api/agent_orchestrator/eval-runs`, `evalRuns.start`, or `RunEvaluationDrawer`, `evalRuns.complete` marks the suite run `outcome = 'failed'` if `passScore === null || passScore < minPassScore`.

### Eval Scorers & Custom Registry SDK

- **Wildcard array paths:** `resolvePath` / `resolvePathAll` in `lib/eval/registry/shared.ts` now support `[*]` wildcard traversal (e.g. `findings[*].clauseId`, `items[*].quote`) with prototype-chain safety aligned with `lib/guardrails/integrity/paths.ts`, while preserving fixed-index (`a.b[0].c`) single-value semantics across path-based scorers (`json_path_compare`, `contains`, `regex`, `equals`, `starts_with`, `json_valid`, `json_schema`, `json_match`).
- **New built-in deterministic scorers:**
  - `list_recall` — order-insensitive coverage of expected items vs actual list (`keyField` or structural/subset matching, `minRecall` threshold, bounded missing-items evidence).
  - `input_quote_match` — input-aware verification that quotes extracted from `run.output` exist in `run.input` (`normalizeWhitespace`, `caseInsensitive`, `minMatchRatio`, `allowEmpty`).
- **Custom scorer SDK:** Consumer modules can register namespaced deterministic scorers via `registerEvalScorer` from `@open-mercato/enterprise/modules/agent_orchestrator/lib/sdk/evalScorers` (also re-exported from `lib/sdk/defineAgent`). `GET /api/agent_orchestrator/eval-scorers` reflects dynamically registered scorers immediately.

### LLM Judge Input Context, Opt-In Gating & Telemetry

- **Optional fenced input context:** `judgeRubricSchema` adds `includeInput` (default `false`) and `maxInputChars` (`200..100_000`, default `16_000`). When `includeInput: true`, `run.input` is truncated and delimiter-neutralized before being fenced inside `[BEGIN DATA]...[END DATA]`.
- **Real judge gating (opt-in):**
  - `evalReplayService` now computes final `AgentEvalCaseRun` `status`, `passed`, and `score` after `runLlmJudgeForRun` completes, folding `severity: 'gate'` judge verdicts when `suiteRun.judgeMayGate === true`.
  - `compareToBaseline` flags regressed `gate`-severity judge assertions in `safetyRegressions` when `judgeMayGate === true`.
  - CI/CLI gating stays deterministic by default (`allowJudgeGate: false`). Opt in explicitly via `runEvalGate(..., { allowJudgeGate: true })` or `mercato agent_orchestrator eval --allow-judge-gate true`.
  - Eval-set file validation (`lib/eval/evalSetFile.ts`) and export (`lib/eval/evalSetFileIo.ts`) now accept and preserve `llm_judge` assertions with `severity: 'gate'` instead of rejecting (`judge_gate_refused`) or downgrading them to `warn`; runtime still enforces `judgeMayGate: false` unless explicitly opted in.
- **Judge token, cost, and span telemetry:** `createModelJudge` captures multi-sample token usage (`inputTokens`, `outputTokens`, optional `reasoningTokens`/`cachedInputTokens`), model id, duration, and pricing via `lib/pricing`. `runLlmJudgeForRun` persists an idempotent `AgentSpan` (`kind: 'system'`, `om.step.kind: 'llm_judge'`, OTel GenAI + cost attributes) on the evaluated run without mutating `AgentRun.costMinor`, and attaches compact `usage`/`cost` summaries to `AgentEvalResult.evidence` rendered on the Eval Run detail page.

### New judge Money boundaries

Judge domain telemetry carries `cost: Money | null`. The preview API serializes it as `MoneyInput` (`amount`, `currencyCode`); stored `evidence.cost` uses `MoneySnapshot` (`amount`, `currencyCode`, `currencyDecimalPlaces`, with optional `pricingSource`). Exact sub-cent amounts are preserved after the unchanged legacy calculator rounds to integer micro-units; sub-micro amounts retain that existing six-decimal limitation. Currency precision is resolved for the trusted tenant and organization; an unavailable currency leaves cost null without dropping token usage. The draft numeric judge cost fields were replaced before release; existing AgentRun, CostBreakdown and OTel wire contracts are unchanged.
