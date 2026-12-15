# Execution Plan — Extend `evidence_quote` for tool results and citable sources

- **Slug:** `ao-evidence-quote-tool-sources`
- **Branch:** `feat/ao-evidence-quote-tool-sources`
- **Base branch:** `main`
- **Source doc:** `.ai/specs/enterprise/agent-orchestrator/2026-10-21-output-integrity-guardrails.md`

## Goal

Extend Agent Orchestrator's `evidence_quote` integrity rule in a backward-compatible way so agents can verify quotes against text fetched during the run via tool results (`source.fromToolResult`, e.g. `attachments.get_document_sections` or CRM/ERP read tools) and context-assembled citable sources (`source.fromCitableSources`), while failing closed on cross-source ambiguity (`ambiguous_source`), keeping `AgentGuardrailCheck.evidence` strictly redacted, and surfacing the source kind in `AgentIntegrityRulesSection`.

## Scope

- **Schema & registration (`data/validators.ts`, `lib/guardrails/integrity/declaration.ts`):**
  - Add additive `fromToolResult` (`{ tools, items?, text?, match?: { itemPath, resultPath }, includeSubRuns? }`) and `fromCitableSources` (`{ sourceKinds?, match?: { itemPath, field? } }`) branches to `evidenceQuoteRuleSchema.source`.
  - Keep existing `{ input }` / `{ fromItem }` parsed objects byte-identical so existing `i1-<sha256>` hashes never change.
  - Add optional in-memory `text?: string` to `citableSourceSchema`.
  - Validate `match.itemPath` against the output item schema in `declaration.ts` (applies to both `defineAgent` and `GOVERNANCE.json`).
- **Context & native runner (`lib/context/contextResolver.ts`, `lib/runtime/nativeAgentRunner.ts`):**
  - Populate in-memory `CitableSource.text` from the already-redacted routed candidate record (never persisted to `agent_context_bundles`).
  - Include `evidence_quote` with `fromToolResult.includeSubRuns` in `collectSubRunToolCalls` in `nativeAgentRunner.ts`.
- **Evaluator (`lib/guardrails/integrity/rules/evidenceQuote.ts`):**
  - Resolve candidates from `fromToolResult` (tool name normalization `a__b` ≡ `a.b`, ignoring failed calls and `{ found: false }`, JSON-string parsing, optional `match` filtering, optional `subRunToolCalls`) and `fromCitableSources` (optional `sourceKinds` and `match` filtering).
  - Reuse `normalize.ts` (`findQuote`, `graphemeLength`, `codepointToUtf16Offset`), `repairQuote`, `offsets`, and `drop | repair | flag | block`.
  - Fail closed on cross-source ambiguity (`ambiguous_source` violation + `ambiguous += 1`) instead of guessing between distinct sources; preserve single-source `findQuote` behavior for backward compatibility.
  - Strictly redact check evidence (counts, `itemPath`, reason codes only — never raw quotes, document content, or `match` values).
- **UI & Docs (`lib/guardrails/integrity/ruleList.ts`, `components/types.ts`, `backend/agents/[id]/components/AgentIntegrityRulesSection.tsx`, `i18n/{en,pl,de,es,ko}.json`, `apps/docs/docs/framework/ai-assistant/output-integrity.mdx`):**
  - Expose additive `sourceKind` and `fromToolResult.tools` binding in `listIntegrityRules` and render a source-kind tag + tools binding in `AgentIntegrityRulesSection`.
  - Document `fromToolResult`, `fromCitableSources`, and `ambiguous_source` in `output-integrity.mdx`.
- **Tests:** unit tests covering schema, declaration, set hashing, evaluator (all variants, `match`, `ambiguous_source`, redaction, immutability), pipeline, context resolver, native runner sub-runs, and UI surfaces.

## Non-goals

- No DB migrations (AO schema untouched).
- No OpenCode-specific runner or governance additions (OpenCode is being deprecated/removed).
- No changes to `AbortSignal` or repair retry in `nativeAgentRunner.ts`, `promptInjection.ts`, or trace queues.

## Risks

- **Hash stability:** Any defaulted field added outside the new `source` union branches would break existing `i1-<sha256>` hashes (`integrity-sets.test.ts`). Guarded by keeping all new options strictly inside `fromToolResult` / `fromCitableSources`.
- **Evidence / PII leakage:** Candidate texts and `match` keys must never be written to `AgentGuardrailCheck.evidence` or `agent_context_bundles`. Verified by dedicated redaction tests and by keeping `CitableSource.text` in memory only.
- **Cross-source misattribution:** Mitigated by rejecting multi-source matches with `ambiguous_source` instead of guessing.

## Implementation Plan

### Phase 1: Schema, registration, context, and native runner wiring
- **1.1** Extend `citableSourceSchema` and `evidenceQuoteRuleSchema` in `data/validators.ts` and validate `match.itemPath` in `declaration.ts`.
- **1.2** Populate in-memory `CitableSource.text` in `contextResolver.ts` and enable `collectSubRunToolCalls` for `fromToolResult.includeSubRuns` in `nativeAgentRunner.ts`.

### Phase 2: `evidence_quote` evaluator for tool results and citable sources
- **2.1** Implement `fromToolResult` and `fromCitableSources` resolution, `match` binding, `ambiguous_source` fail-closed handling, and strict redaction in `rules/evidenceQuote.ts`.

### Phase 3: Agent detail UI, i18n, and documentation
- **3.1** Expose additive `sourceKind` and `fromToolResult.tools` in `ruleList.ts`, `components/types.ts`, `AgentIntegrityRulesSection.tsx`, and all 5 locale files (`en/pl/de/es/ko`).
- **3.2** Update `apps/docs/docs/framework/ai-assistant/output-integrity.mdx` with `fromToolResult`, `fromCitableSources`, and `ambiguous_source` docs.

### Phase 4: Tests and validation
- **4.1** Add comprehensive unit tests across `integrity-evidence-quote.test.ts`, `integrity-declaration.test.ts`, `integrity-sets.test.ts`, `integrity-pipeline.test.ts`, `integrity-surfaces.test.ts`, `agent-integrity-rules-section.test.tsx`, `context-resolver.test.ts`, and `native-runner-wiring.test.ts`.
- **4.2** Run scoped validation (build packages, i18n checks, enterprise typecheck, targeted jest suite) and verify all checks pass.

## Progress

PR: #12670

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Schema, registration, context, and native runner wiring

- [x] 1.1 Extend validators and registration path checks for fromToolResult and fromCitableSources — 9d0fd151cb1
- [x] 1.2 Populate in-memory CitableSource text and native sub-run tool call collection — 9d0fd151cb1

### Phase 2: `evidence_quote` evaluator for tool results and citable sources

- [x] 2.1 Implement fromToolResult and fromCitableSources evaluation with ambiguous_source fail-closed handling — 9d0fd151cb1

### Phase 3: Agent detail UI, i18n, and documentation

- [x] 3.1 Surface evidence_quote sourceKind tag and bound tools in AgentIntegrityRulesSection and i18n — abcd803bb25
- [x] 3.2 Update output-integrity.mdx documentation — abcd803bb25

### Phase 4: Tests and validation

- [x] 4.1 Add unit tests for schema, evaluator, context, runner, and UI surfaces — dfb83a7e7c3
- [x] 4.2 Run targeted validation gate and verify green checks — dfb83a7e7c3
