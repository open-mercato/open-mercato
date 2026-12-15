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

PR: #11584

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Grounded two-level sources

- [x] 1.1 Characterize current citation behaviour — already pinned by existing citations.test.ts / registry.test.ts on base
- [x] 1.2 Shared candidate types, toRecordCitation, emitCitations registration — dd77e8848c
- [x] 1.3 Citation ledger and per-call staging in resolveAiAgentTools — d3cdc39a4e
- [x] 1.4 meta.cite_sources tool, exposure, prompt section, stop condition — ca32ad03f2
- [x] 1.5 End-of-turn stream part, persistence, run capture cited flag — 04ead89ac5
- [x] 1.6 Grounding runtime test with mock model — 04ead89ac5
- [x] 1.7 UI two-level CitationsPart, useAiChat chunk, run detail split, i18n — d455631649
- [x] 1.8 Integration tests for sources and run detail — 8dca83a935
- [x] 1.9 Docs and upgrade notes — 29797a431c

### Phase 2: Module coverage

- [x] 2.1 Extract recordLinks.ts per module — f2468757ae, c2cf442b83, 3122364a30..da8723f9e6
- [x] 2.2 customers read tools register candidates — c62efa96c9
- [x] 2.3 catalog read tools register candidates — 536ada2b5c, 81b452fac0
- [x] 2.4 warranty_claims, inbox_ops, staff, eudr read tools register candidates — 3122364a30, 195e3fc708, 1dcff3dfe9, da8723f9e6, bbde22fcb1
- [x] 2.5 Remove per-agent source sentences — c62efa96c9, 536ada2b5c
- [x] 2.6 Live-LLM integration test for record citations — 0c0a56ffe7
- [x] 2.7 Archive the Delta into capabilities/ai-chat-sources.md — 0c0a56ffe7
