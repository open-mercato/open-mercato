# Execution Plan — Eval Scorer & Judge Foundations

- **Slug:** `eval-scorer-and-judge-foundations`
- **Branch:** `feat/eval-scorer-and-judge-foundations`
- **Base branch:** `main`
- **Run folder:** `.ai/runs/2026-12-30-eval-scorer-and-judge-foundations/`
- **Mode:** Spec-implementation run
- **Validation runner:** local (`yarn ...`)

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Support array wildcard paths in eval assertion resolvers and scorers | dispatch | done | 5cb365f8526 |
| 1 | 1.2 | Add list_recall and input_quote_match scorers plus custom scorer registry API | dispatch | done | c4b8367499f |
| 1 | 1.3 | Add nullable min_pass_score column, migration, and backend suite threshold gating | dispatch | done | 038e772d501 |
| 1 | 1.4 | Expose minPassScore in eval run UI, types, and all locale files | dispatch | done | 945b29caffe |
| 1 | 1.5 | Fix wildcard assertion shadow toggle and file eval-set case name resolution | dispatch | done | 2f84f17da8f |
| 2 | 2.1 | Add optional fenced run.input context to LLM judge rubric and runner | dispatch | done | 942baced232 |
| 2 | 2.2 | Wire LLM judge case gating, baseline regressions, and opt-in CI/CLI gate | dispatch | done | e0b9720a4df |
| 2 | 2.3 | Capture LLM judge token, cost, and span telemetry with eval run UI display | dispatch | done | be18f919e5b |
| 2 | 2.4 | Add upgrade note and verify end-to-end eval scorer and judge integration coverage | inline | done | b55ec932490 |
| 2 | 2.4-review-fix | Address code review findings (list_recall missing keyField, judge flush isolation, DS spacing, data-exit, CLI minPassScore) | inline | done | 7fcae33d969 |

## Goal

Deliver eval scorer and threshold foundations (wildcard path traversal, `list_recall` & `input_quote_match` scorers, custom scorer registry, optional suite `min_pass_score`, G24/G25 polish) and LLM judge improvements (optional fenced `run.input` context, real case/baseline/opt-in CI gating, and isolated token/cost/span telemetry) in `packages/enterprise/src/modules/agent_orchestrator/`.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/lib/eval/**` (path resolution, built-in & custom scorer registry, `judgeRubric`, `llmJudge`, `evalReplayService`, `evalGate`, `evalSetFile`, `suiteRunFields`, `report`, `regression`)
- `packages/enterprise/src/modules/agent_orchestrator/lib/sdk/**` (`evalScorers.ts`, `defineAgent.ts` re-export)
- `packages/enterprise/src/modules/agent_orchestrator/lib/trace/otel/mapAgentRunToOtlp.ts` (preserve `llm_judge` system span GenAI attributes)
- `packages/enterprise/src/modules/agent_orchestrator/data/{entities.ts,validators.ts}` + stacked MikroORM migration & `.snapshot-open-mercato.json`
- `packages/enterprise/src/modules/agent_orchestrator/commands/evalRuns.ts`
- `packages/enterprise/src/modules/agent_orchestrator/api/{eval-scorers/route.ts,eval-runs/route.ts,eval-runs/[id]/route.ts}`
- `packages/enterprise/src/modules/agent_orchestrator/cli.ts`
- `packages/enterprise/src/modules/agent_orchestrator/components/evalRunTypes.ts`, `backend/agents/[id]/components/{EvaluationTab.tsx,RunEvaluationDrawer.tsx}`, `backend/eval-runs/[id]/page.tsx`
- `packages/enterprise/src/modules/agent_orchestrator/i18n/{en,de,es,ko,pl}.json`
- Unit & integration tests under `packages/enterprise/src/modules/agent_orchestrator/{__tests__,migrations/__tests__,__integration__}/`
- `upgrade-notes/unreleased/` fragment for Pre-GA contract additions/changes

## Non-goals

- Running `yarn db:migrate` against a local database (migration + snapshot only).
- Changing `AgentRun.costMinor` or creating synthetic top-level `AgentRun` rows for judge calls.
- Enabling judge gating by default in CI or online ingest (defaults remain `allowJudgeGate: false` / online warn-only).
- Modifying unrelated modules outside `agent_orchestrator`.

## Risks

- Wildcard paths must never break existing fixed-index (`a.b[0].c`) behavior or throw on malformed config paths.
- Judge `AgentSpan` persistence must NOT pollute agent-only `kind: 'llm'` consumers (`recomputeRunCosts`, `reportEnvironment`, `dispositionService`, `llmStepRows`, `runCompare`, `runReasoningTokens`); using `kind: 'system'` + `om.step.kind: 'llm_judge'` isolates judge spans cleanly while exporting GenAI attributes via OTLP.
- All 5 i18n locale files (`en`, `de`, `es`, `ko`, `pl`) must stay in strict key sync for `yarn i18n:check-sync`.

## External References

- None (`--skill-url` not provided).

## Implementation Plan

### Phase 1 — Workstream A: Eval Scorer & Threshold Foundations (G14, G21, G24, G25)

#### Step 1.1 — Support array wildcard paths in eval assertion resolvers and scorers
- Extend `packages/enterprise/src/modules/agent_orchestrator/lib/eval/registry/shared.ts` with wildcard (`[*]`) traversal aligned with `lib/guardrails/integrity/paths.ts` prototype-safety (`__proto__`, `constructor`, `prototype`), exporting `hasWildcardPath`, `resolvePathAll` (returning `{ value: Json | null; concretePath: string }[]`), and updating `resolvePath` so fixed-index paths (`a.b[0].c`) preserve exact single-value semantics while wildcard paths return `Json[]`.
- Update path-based scorers in `lib/eval/registry/text.ts` (`equals`, `contains`, `starts_with`, `regex`) and `lib/eval/registry/structured.ts` (`json_path_compare`, plus safe handling in `json_valid`, `json_schema`, `json_match`) to work cleanly with wildcard paths without breaking any existing fixed-index behavior.
- Add thorough unit tests covering fixed-index, wildcard, nested wildcards, empty arrays, missing paths, prototype pollution attempts, and all path-based scorers.

#### Step 1.2 — Add list_recall and input_quote_match scorers plus custom scorer registry API
- Implement `list_recall` in `lib/eval/registry/structured.ts` (deterministic, order-insensitive coverage of expected items vs actual list, supporting optional `keyField`, `caseInsensitive`, `source: 'expected' | 'config'`, `path` including `[*]`, and `minRecall` threshold `0..1`, emitting normalized recall score and bounded missing-items evidence).
- Implement `input_quote_match` in `lib/eval/registry/text.ts` (deterministic, input-aware via `run.input`, extracting quotes via `path` with `[*]` support, optional `inputPath`, `normalizeWhitespace`, `caseInsensitive`, `minMatchRatio`, `allowEmpty`, collecting string leaves from `run.input` so JSON escaping never causes false misses, emitting fraction matched and missing quotes evidence).
- Refactor `lib/eval/registry/index.ts` to support `registerEvalScorer` (namespaced `<module>.<name>`, deterministic-only, duplicate/builtin collision guard, `unregisterEvalScorer` & `resetCustomEvalScorersForTests`), keep all built-in scorers intact, re-export SDK helpers via `lib/sdk/evalScorers.ts` and `lib/sdk/defineAgent.ts`, and remove the stale process-lifetime `cachedScorers` in `api/eval-scorers/route.ts`.
- Add i18n keys for `list_recall` and `input_quote_match` across all 5 locales (`en`, `de`, `es`, `ko`, `pl`), update scorer count assertions in `__tests__/eval-registry.test.ts`, and add unit tests for both new scorers + custom registration + `GET /eval-scorers`.

#### Step 1.3 — Add nullable min_pass_score column, migration, and backend suite threshold gating
- Add optional nullable `minPassScore?: number | null` (`min_pass_score`, float, nullable) to `AgentEvalSuiteRun` in `data/entities.ts`.
- Add stacked MikroORM migration `migrations/Migration20261230120000_eval_suite_min_pass_score.ts`, update `migrations/.snapshot-open-mercato.json`, and add migration unit test `migrations/__tests__/Migration20261230120000_eval_suite_min_pass_score.test.ts` (do NOT run `yarn db:migrate`).
- Add `'minPassScore'` to `SUITE_RUN_PLAIN_FIELDS` (`lib/eval/suiteRunFields.ts`).
- Accept optional `minPassScore` (`0..1`, nullable) in `evalRunCreateSchema` (`data/validators.ts`), `startEvalRunCommandSchema` (`commands/evalRuns.ts`), and `POST /api/agent_orchestrator/eval-runs`, persisting `minPassScore` on `AgentEvalSuiteRun` and exposing `min_pass_score` on `GET /api/agent_orchestrator/eval-runs` and `GET /api/agent_orchestrator/eval-runs/[id]`.
- Update `evalRuns.complete` (`commands/evalRuns.ts`) so when `suiteRun.minPassScore != null` and `aggregate.passScore !== null && aggregate.passScore < suiteRun.minPassScore`, `suiteRun.outcome` becomes `'failed'`, preserving existing behavior unchanged when `minPassScore` is `null`/omitted.
- Add unit tests covering `evalRuns.start`, `evalRuns.complete` (below/at/above threshold, null/omitted backward compat, advisory run with threshold), and API routes.

#### Step 1.4 — Expose minPassScore in eval run UI, types, and all locale files
- Add `minPassScore: number | null` to `EvalRunRow` / `EvalRunDetailView` and mappers in `components/evalRunTypes.ts`.
- Add optional `minPassScore` input (0..100% or 0..1 validated cleanly, clearable to omit) to `backend/agents/[id]/components/RunEvaluationDrawer.tsx` and `buildEvalRunRequestBody`, using i18n keys across all 5 locale files (`en`, `de`, `es`, `ko`, `pl`).
- Surface configured `minPassScore` on `backend/eval-runs/[id]/page.tsx` when present.
- Add unit tests for `RunEvaluationDrawer` (`buildEvalRunRequestBody` / validation) and `evalRunTypes` mapping.

#### Step 1.5 — Fix wildcard assertion shadow toggle and file eval-set case name resolution
- In `backend/agents/[id]/components/EvaluationTab.tsx`: deduplicate inherited `'*'` assertions with per-agent shadow overrides by `key` while tracking active wildcard `gate` protection; toggling an inherited `'*'` assertion creates a per-agent shadow override (`appliesTo: agentId`) via `createCrud` instead of mutating the global `'*'` row; keep active `'*'` `gate` assertions protected from being disabled per `resolveEffectiveAssertions`.
- In `api/eval-runs/[id]/route.ts`: when `evalSet?.source === 'file'` and `suiteRun.evalSetSnapshotId` is set, load the decrypted frozen snapshot manifest (`AgentEvalSetSnapshot`) and map `eval_case_name` from `manifest.cases[].name` (by `id`/`key`) without exposing the manifest body.
- Add unit tests for both the G24 wildcard shadow toggle (including active wildcard gate protection) and G25 file eval-set case name resolution.

### Phase 2 — Workstream B: LLM Judge Input Context, Real Gating & Token Telemetry (G34, G35, G36)

#### Step 2.1 — Add optional fenced run.input context to LLM judge rubric and runner
- Extend `judgeRubricSchema` in `lib/eval/judgeRubric.ts` with `includeInput: z.boolean().default(false)` and `maxInputChars: z.number().int().min(200).max(100_000).optional()` (default `16_000` via `DEFAULT_JUDGE_MAX_INPUT_CHARS`).
- Extend `buildJudgePrompt` (`lib/eval/judgeRubric.ts`) and `JudgeFn` (`lib/eval/llmJudge.ts`) to accept `runInput?: unknown` and include fenced, truncated (`maxInputChars`), `neutralizeJudgeDelimiters`-sanitized `runInput` ONLY when `rubric.includeInput === true`.
- Pass `run.input` from `runLlmJudgeForRun` into `judge(...)` (only when `rubric.includeInput === true` so non-input callers/tests stay untouched, while `createModelJudge` also gates on `rubric.includeInput === true`) and verify strict non-logging of decrypted prompt/input in error handlers.
- Add unit tests for schema defaults/bounds, delimiter neutralization on `runInput`, truncation at `maxInputChars`, omission when `includeInput: false`, and `runLlmJudgeForRun` forwarding.

#### Step 2.2 — Wire LLM judge case gating, baseline regressions, and opt-in CI/CLI gate
- Add optional `onVerdict` callback on `JudgeCaseLinkage` in `lib/eval/llmJudge.ts` to report recorded judge verdicts (with effective `severity: 'gate' | 'warn'`, `passed`, `score`) while keeping `RunLlmJudgeResult` shape (`{ judged, skipped }`) backward compatible.
- Refactor `lib/eval/evalReplayService.ts` so final `AgentEvalCaseRun` `status`, `passed`, and `score` are computed AFTER `runLlmJudgeForRun(...)` completes, incorporating `severity === 'gate'` judge verdicts when `suiteRun.judgeMayGate === true` (without overriding `MOCK_REQUIRED_UNUSED` failures or altering `judgeMayGate: false` behavior).
- Update `compareToBaseline` in `lib/eval/evalReplayService.ts` to accept optional `{ judgeMayGate?: boolean }` and include `gate`-severity judge regressions in `safetyRegressions` when `judgeMayGate === true` (keeping warn-only behavior when `false`/omitted); thread `judgeMayGate` from `commands/evalRuns.ts`, `lib/eval/report/buildEvalReport.ts`, and `lib/eval/regression/compareSuiteRuns.ts`.
- Add opt-in `allowJudgeGate?: boolean` (default `false`) to `runEvalGate` (`lib/eval/evalGate.ts`) and `--allow-judge-gate true|false` to `mercato agent_orchestrator eval` in `cli.ts`.
- Update `lib/eval/evalSetFile.ts` (and `evalSetFileIo.ts` export preservation + existing tests) to allow `llm_judge` assertions with `severity: 'gate'` while runtime enforces `judgeMayGate: false` unless explicitly opted in.
- Add thorough unit tests for judge case gating, baseline regression flagging, `runEvalGate` `allowJudgeGate`, CLI `--allow-judge-gate`, and eval-set file validation.

#### Step 2.3 — Capture LLM judge token, cost, and span telemetry with eval run UI display
- Extend `judgeVerdictSchema` (`lib/eval/llmJudge.ts`) with optional `telemetry` (`model`, `provider`, `samples`, `inputTokens`, `outputTokens`, `reasoningTokens`, `cachedInputTokens`, `costMicros`, `costMinor`, `currency`, `pricingSource`, `durationMs`).
- Update `createModelJudge` (`lib/eval/llmJudge.ts`) to capture `usage`, response model id, and wall-clock `durationMs` across all `rubric.samples`, and compute exact cost using `lib/pricing` (`normalizeAiSdkUsage`, `resolvePriceSchedule`/`resolveStaticPriceSchedule` backed by `BUILTIN_PRICE_SNAPSHOT`, `computeCost`, `sumCostBreakdowns`, `breakdownToMinor`).
- Persist an idempotent `AgentSpan` (`kind: 'system'`, `name: 'eval.llm_judge'`, `externalSpanId: 'llm_judge:${run.id}:${assertion.id}'`, `sequence` after existing spans, OTel GenAI + `om.step.kind: 'llm_judge'` + `om.eval.assertion_key` + `om.cost.*` + `om.latency.ms` attributes) attached to `agentRunId: run.id` inside `withRuntimeAuditWrite`, NEVER mutating `AgentRun.costMinor` or creating fake `AgentRun` rows.
- Update `buildSystemSpan` in `lib/trace/otel/mapAgentRunToOtlp.ts` so `om.step.kind === 'llm_judge'` system spans preserve their OTel GenAI / cost / eval attributes on export without affecting agent-only `kind: 'llm'` consumers.
- Attach compact `usage` and `cost` summary to `AgentEvalResult.evidence` and render it cleanly in `backend/eval-runs/[id]/page.tsx` + `components/evalRunTypes.ts` (with i18n keys in all 5 locales).
- Add thorough unit tests for multi-sample usage/cost aggregation, `AgentSpan` persistence & idempotency, non-pollution of `AgentRun.costMinor` & `recomputeRunCosts`, OTLP mapping, and UI evidence rendering.

#### Step 2.4 — Add upgrade note and verify end-to-end eval scorer and judge integration coverage
- Add an `upgrade-notes/unreleased/` fragment documenting the new `min_pass_score` column, built-in scorers (`list_recall`, `input_quote_match`), `registerEvalScorer` SDK API, eval-set `llm_judge` `severity: 'gate'` support, `--allow-judge-gate` CLI flag, and judge telemetry spans/evidence.
- Update/add integration test assertions (including `TC-AGENT-EVAL-SET-001.spec.ts` if affected by allowing `llm_judge` `severity: 'gate'`) and run targeted + full verification gates.
