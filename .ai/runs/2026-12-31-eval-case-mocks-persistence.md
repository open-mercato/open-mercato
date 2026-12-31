# Eval case mocks persistence

Source doc: .ai/specs/enterprise/agent-orchestrator/2026-12-31-eval-case-mocks-persistence.md

## Goal

Store eval-case tool mocks in the database so backend-started runs, import/export and the UI use them.

## Scope

`packages/enterprise` `agent_orchestrator` (plus the test-only fake LLM helper in `ai-assistant`), docs and an upgrade note. The spec and mockup ship in this PR; no separate spec PR exists. Non-goals: the spec's "Out of scope" list.

## Implementation Plan

Phases and steps follow the spec's Implementation Plan; exit gates are the spec's. Known test fixes: `eval-cases-list.test.ts` asserts nine list columns (update for `mock_count`); `cli-eval-set.test.ts` needs the same `findOne` stub as `cli-eval-exit-codes.test.ts`.

## Risks

Unencrypted mocks for existing tenants (backfill in the migration); changed hashes of existing eval sets (omit the `mocks` key when empty).

## Progress

PR: #15148

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Storage and runs

- [x] 1.1 Extract canonicalJson.ts and caseMocks.ts — 2953ca8b297
- [x] 1.2 Columns, encryption map, migration, snapshot — bd8c2e3ffc4
- [x] 1.3 Create, update, detail, list and case export — f84419e14ff
- [x] 1.4 Manifest mocks, fake LLM tool_calls handler, integration tests 004 and 006 — 4158649f37f

### Phase 2: Import and export

- [x] 2.1 Import command stores, compares and undoes mocks — 06c79c0a299
- [x] 2.2 Import route, dialog result message and CLI gate — 06c79c0a299
- [x] 2.3 Import and CLI tests, integration tests 003 and 005 — 06c79c0a299

### Phase 3: UI

- [x] 3.1 effectiveTools on agent detail — b20a462680b
- [x] 3.2 EvalCaseMocksEditor — b20a462680b
- [x] 3.3 Drawer, list column, detail card, import preview — b20a462680b
- [x] 3.4 Translations and integration test 007 — b20a462680b

### Phase 4: Documentation

- [x] 4.1 CI docs page — b20a462680b
- [x] 4.2 Data model doc — b20a462680b
- [x] 4.3 Upgrade note and spec link cleanup — b20a462680b
