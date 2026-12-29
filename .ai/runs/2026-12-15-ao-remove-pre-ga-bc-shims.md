# Execution plan — remove Pre-GA BC shims in `agent_orchestrator`

Source doc: brief "PR 6 (P2a) — Package #8 Pre-GA BC shim & dead alias cleanup" (agent platform wave plan).
Prerequisites verified on `origin/main`: #12312 (`2d1c2810f09`) and #12517 (`cf7f7eb7128`) are merged.

## Goal

Remove the backward-compatibility shims, deprecated bridges and dead aliases that
`agent_orchestrator` accumulated before GA. The module's own AGENTS.md exempts it from
the deprecation protocol until GA. No database migrations, no `data/entities.ts` or snapshot edits.

## Scope

- **A. Eval:** delete the legacy `lib/eval/scorers.ts`; drop the `min_confidence` scorer alias, the `config.scorer` fallback,
  and the split read/write config schemas (one strict schema per scorer); make `scorerKey` required on create;
  seed the structured judge rubric; drop the `required_keys` deprecation noise (the scorer stays because stored rows use it).
- **B. Proposal envelope:** move every in-repo producer (the CLI demo seed and the 4 example `OUTCOME.md` files in
  `apps/mercato` and the create-app template) to the `{ options[], rationale? }` envelope; remove the `{ actions }` lift;
  `shapeResult` rejects a non-envelope proposal outcome rather than persisting an empty option set; remove the
  whole-payload editor branch from `ProposalCard`. The encrypted-JSONB string `JSON.parse` safeguard and `guard_results` stay.
- **C. Trace:** stop writing the legacy `inputTokens`/`outputTokens`/`finishReason` keys on `llm` spans (capture level
  `off` writes `gen_ai.usage.*` + `gen_ai.response.finish_reasons` instead); remove the legacy backfill, read fallback and
  `LEGACY_KEYS` pick; remove the `offloadArtifact` adapter (only tests used it).
- **D. Runtime:** remove the `'in-process'` runtime alias (types, API enums, UI labels, i18n, CLI demo) and
  `DefineAgentInput.allowRuntimeModelOverride`; drop the error re-exports from `agentRuntime.ts`.
- **E. API:** remove the 5 deprecated compare-route fields; make the rollup observability/currency keys required so
  stale rows fall back to live compute as a whole; drop the hard-coded `capped: false` and the `?download=1` remnant;
  clean `scripts/deprecation-allowlist.json`.

## Non-goals

- `data/entities.ts`, `migrations/*`, `.snapshot-open-mercato.json`.
- PR 3 files: `lib/eval/manifest.ts`, `evalRunSettings.ts`, `toolMocks.ts`, `evalReplayService.ts`,
  `regression/suiteAgentVersions.ts`, `regression/buildEvalTrend.ts`, `commands/evalRuns.ts`.
- PR 5 files: `lib/trace/contentRetention.ts`, `lib/trace/otel/*`, `commands/otelExport.ts`, `api/auto-approval/settings/*`.
- PR 7 dead columns and the `runFilterFacet` `'overridden'` value.
- `normalizeJudgeRubric` string-rubric lifting: `lib/eval/manifest.ts` (PR 3) and `lib/eval/rubrics` still call it, and eval
  set files use `{ rubric: '...' }`. It stays, and so does the `{ rubric: string }` branch of the `llm_judge` schema.
- `listAgentDispositionWorkItems`: the core `WorkInboxSourceProvider` contract (`packages/core`) still declares `list`
  as required, so the source keeps it, along with its allowlist entry.
- `allowRuntimeModelOverride` in `ai-assistant` / `ui` (a different contract).

## Risks

- Collapsing the read/write eval schemas means a stored assertion with an out-of-range config (e.g. `threshold: 85`)
  now SKIPS instead of failing. Writes have used the strict schema since the registry shipped, so only pre-registry rows
  are affected; acceptable before GA, called out in the PR.
- Third-party proposal agents that still declare the pre-envelope OUTCOME now fail loudly (run error) instead of being lifted.
- Historical `llm` spans that carry only the legacy keys lose their token figures in the trace UI (dual-write has been
  live since the `gen_ai.*` capture shipped, so only very old spans are affected).

## Progress

PR: #12661

Review follow-up: 02ea587ccfc (edit payload envelope guard, facts-path lift removed). Waived for maintainer decision: upgrade-notes fragment (brief excluded it) and a data fix for stored `min_confidence` assertions (brief excluded migrations).

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Eval legacy shims

- [x] 1.1 Delete legacy lib/eval/scorers.ts and port its tests to the registry — b61b2b0a969
- [x] 1.2 Remove scorer alias and config.scorer fallback, require scorerKey on create — 3768dd13461
- [x] 1.3 Collapse read and write config schemas into one strict schema per scorer — 45ce43026f1
- [x] 1.4 Seed the structured judge rubric and drop required_keys deprecation noise — 04ecd117fa2

### Phase 2: Proposal envelope

- [x] 2.1 Move in-repo proposal producers to the options envelope — 947d351866e
- [x] 2.2 Remove the legacy actions lift and reject non-envelope outcomes — 471335a1708
- [x] 2.3 Remove the whole-payload editor branch from ProposalCard — b14713a303c

### Phase 3: Trace attributes

- [x] 3.1 Stop writing legacy LLM span keys in native capture — 86dc415792a
- [x] 3.2 Remove legacy backfill, read fallback and offloadArtifact adapter — 86dc415792a

### Phase 4: Runtime alias

- [x] 4.1 Remove the in-process runtime alias — 48fdc32d954
- [x] 4.2 Drop allowRuntimeModelOverride and agentRuntime error re-exports — 7e7fc4729c8

### Phase 5: API bridges

- [x] 5.1 Remove deprecated compare-route fields — e8a740caf2d
- [x] 5.2 Remove rollup key-drift fallbacks and capped flag — e07b34a00f8
- [x] 5.3 Drop the download=1 remnant — 17c1038e96e
- [x] 5.4 Clean the deprecation allowlist — 2c1aafa70ed

### Phase 6: Validation

- [x] 6.1 Targeted tests, typecheck and i18n checks — module jest 4516 pass, enterprise tsc clean, i18n sync/values/usage and check-deprecations clean
- [x] 6.2 Full validation gate — local mode; all green except 3 pre-existing locale-dependent core tests (staff TimeEntryDialog, warranty_claims formatQuantity) untouched by this PR
