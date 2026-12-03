# Execution plan — AI answer sources from record reads

Source doc: .ai/specs/2026-12-03-ai-answer-sources-from-record-reads.md
Spec PR: #11577 (not merged yet; this branch is based on its head and will be rebased onto `main` once it merges)

## Goal

Read tools register the records they return as citation candidates in a per-turn ledger; the model declares the ones its answer presents through `meta.cite_sources`; the runtime emits one end-of-turn `data-ai-citations` part with **Sources** (declared ∩ candidates) and a collapsed **Records read (N)** fallback.

## Scope

- Phase 1 (`shared`, `ai-assistant`, `ui`): ledger, `emitCitations` registration, `meta.cite_sources`, stream part, persistence, run capture `cited`, prompt section, stop condition, two-level renderer, run detail split, docs.
- Phase 2 (`core`): `lib/recordLinks.ts` per module shared with `search.ts`, candidate registration in the read tools listed in spec §7.

Non-goals: per-sentence citation linking, filtered-list sources, MCP/`/tools/execute`/object-mode citations, attachment detail page (spec Non-goals).

## Execution strategy

Shared contract (1.1–1.2) lands first; then module coverage (Phase 2 per module) and the UI renderer (1.7) run as parallel cezar child tasks with disjoint scopes, while the ai-assistant runtime work (1.3–1.6, 1.8–1.9) continues on this branch. Children are merged with `--no-ff` after review of their diffs.

## Risks

- Stop condition may end a turn early for models that cite mid-answer — opt-out `citations.stopAfterDeclaration: false`.
- Third-party `emitCitations` callers: behaviour is unchanged unless the tool context carries a collector (only opted-in chat tools get one) — see spec Q8.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Grounded two-level sources

- [ ] 1.1 Characterize current citation behaviour
- [ ] 1.2 Shared candidate types, toRecordCitation, emitCitations registration
- [ ] 1.3 Citation ledger and per-call staging in resolveAiAgentTools
- [ ] 1.4 meta.cite_sources tool, exposure, prompt section, stop condition
- [ ] 1.5 End-of-turn stream part, persistence, run capture cited flag
- [ ] 1.6 Grounding runtime test with mock model
- [ ] 1.7 UI two-level CitationsPart, useAiChat chunk, run detail split, i18n
- [ ] 1.8 Integration tests for sources and run detail
- [ ] 1.9 Docs and upgrade notes

### Phase 2: Module coverage

- [ ] 2.1 Extract recordLinks.ts per module
- [ ] 2.2 customers read tools register candidates
- [ ] 2.3 catalog read tools register candidates
- [ ] 2.4 warranty_claims, inbox_ops, staff, eudr read tools register candidates
- [ ] 2.5 Remove per-agent source sentences
- [ ] 2.6 Live-LLM integration test for record citations
- [ ] 2.7 Archive the Delta into capabilities/ai-chat-sources.md
