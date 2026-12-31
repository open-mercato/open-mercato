# Eval Case Mocks Persistence

> **Status:** Ready to implement · **Created:** 2026-12-31 · **Module:** `agent_orchestrator` (enterprise)
> **Extends:** [`2026-11-17-eval-case-tool-mocks.md`](./2026-11-17-eval-case-tool-mocks.md) (A-4). It owns mock semantics, matching and the usage report. This spec replaces only its "file and CLI only" storage decision.
> **Mockup:** [`.ai/prototypes/eval-case-mocks/`](../../../prototypes/eval-case-mocks/index.html)
> **Paths:** `AO/` = `packages/enterprise/src/modules/agent_orchestrator/`. Verified against `main` at `524f05d14c5`.

## TLDR

**Key points**
- Tool mocks (fixed tool results used instead of live tools in an eval run) are stored on the eval case in the database. Today they work only from a file run through the CLI, and import drops them.
- Authors can add, edit and review mocks in the backend. Runs started from the UI or API use them.

**Scope**
- An encrypted `mocks` column and a plain `mock_count` column on `AgentEvalCase`.
- Create, update, detail, list, import and both export paths.
- A mocks editor in the case drawer, a read-only card on the detail page, a count in the list and a preview in the import dialog.

**Out of scope**
- Workflow eval cases, API mocks, and mocks for user tasks or signals. See [Later: workflow cases](#later-workflow-cases).
- Creating mocks from a recorded run.
- Storing `fixtures`. They stay references to local files.
- Finding manually created or imported cases during personal data erasure. See [Personal data](#personal-data).
- Changing how mocks match, or falling back to live tools from the UI.

## Overview

Eval authors need repeatable cases that do not depend on live data. The file format, matching engine, frozen manifest and usage report already support mocks. The missing part is storage on the database case and a way to edit it.

> **Market reference.** Mock semantics follow nock, MSW and promptfoo, as recorded in A-4, and do not change here. This spec adds storage and editing only, so it made no new market comparison.

## Problem Statement

1. `POST /eval-sets/import` accepts mocks, does not store them and returns a `mocks_omitted` warning.
2. `manifestCaseFrom` (`AO/lib/eval/manifest.ts`) builds the manifest from database rows and has no mocks to copy. UI and API runs therefore call live tools.
3. A file exported from the database has no mocks, so moving a mocked set through the UI loses them.
4. The backend cannot show or edit mocks.

## Proposed Solution

Store the normalized mocks on the case row and copy them into the manifest. `runCase` already applies `manifestCase.mocks`, and every new suite run already freezes a manifest, so the run engine does not change.

### Design decisions

| Decision | Reason |
|---|---|
| JSON column on the case, not a table | Mocks are read and written only with their case. A table adds joins and a second lock, and no query needs it. |
| Store the normalized form | Import comparison and hashing need one stable shape. |
| Separate `mock_count` | The list route must not read encrypted columns. |
| A call without a mock always fails the trial | This is the current behavior for mocked cases. A silent live call would make the case unrepeatable. The CLI keeps its explicit `--on-fixture-miss live` and `--record` options. |
| `{ tools }` object with unknown keys rejected | Leaves room for `api` later. Typos fail instead of being ignored. |
| Import keeps database mocks when the file has none | Import must not silently delete work. The result says which cases kept them. |
| Secret-shaped keys warn and do not block | Test data often has such field names. |

### Alternatives considered

| Alternative | Why rejected |
|---|---|
| Table `agent_eval_case_mocks` | See above. |
| Import removes mocks missing from the file | Older files would delete mocks without notice. |
| Store the file form, including the case-level `match` | Two spellings of the same mocks would compare as different. |

## User Stories

- **US-1** An author sees in the list which cases use mocks.
- **US-2** An author adds mocks while creating a case.
- **US-3** An author edits mocks and knows that an approved case returns to draft.
- **US-4** An author imports a file and sees what will be saved before confirming.
- **US-5** A reviewer reads the mocks before approving a case.

## Architecture

```text
Drawer ─ POST/PUT /eval-cases ─┐
                               ├─ caseMocksSchema → normalize → agent_eval_cases.mocks (encrypted)
Import ─ evalSets.import ──────┘                                      │
                                                                      ▼
                    freezeManifest → manifestCaseFrom → snapshot → runCase (unchanged)
                                                          └→ GET /eval-sets/current/export
```

### Shared schema

New browser-safe file `AO/lib/eval/caseMocks.ts`:

- Move `evalSetFileToolMockSchema`, `evalSetFileCaseMocksSchema`, the JSON value schema they use, `normalizeCaseMocks`, the related types and `EVAL_CASE_MAX_TOOL_MOCKS` (100) here. `evalSetFile.ts` and `toolMocks.ts` import and re-export them from it so existing import paths keep working.
- Add `EVAL_CASE_MOCKS_MAX_BYTES = 262144` (256 KB).
- Move `canonicalJson` and its canonicalize helper from `canonicalInputKey.ts` to a new import-free `AO/lib/eval/canonicalJson.ts`. `canonicalInputKey.ts` imports `node:crypto`, so it re-exports `canonicalJson` for existing callers. Output must stay byte-identical, because hashes depend on it.
- Measure size with `TextEncoder`, not `Buffer`.
- Add `toStoredCaseMocks(input): { mocks: StoredCaseMocks | null; mockCount: number }`. It is the only way to produce the stored value.
- Custom zod issues attach a stable issue code (via `params: { code }`) while keeping English fallback messages for CLI and API callers; `EvalCaseMocksEditor.tsx` maps those codes (plus JSON parse and size errors) to `agent_orchestrator.evalCases.mocks.*` i18n keys.

The move is needed because `toolMocks.ts` and `evalSetFile.ts` import server-only code, and the editor has to validate in the browser. The new file must not import `node:*`, `data/validators.ts` or the AI runtime.

### Commands and undo

| Write | Mechanism | Undo |
|---|---|---|
| Create, update | Existing `makeCrudRoute` ORM route | Not undoable today; unchanged |
| Import | Existing `agent_orchestrator.evalSets.import` | Restores previous mocks and count |

- `CaseSnapshot` gains optional `mocks` and `mockCount`. Undo restores them only when the log entry contains them. An import logged before this change must not clear mocks added later.
- The undo payload is stored in `action_logs.command_payload`, which is encrypted.
- No new commands, events, workers, subscribers or ACL features.

### Cache

Import keeps calling `invalidateAgentEvalSetCaches`. Create and update keep the CRUD route's own invalidation. No new cache keys.

## Data Models

### AgentEvalCase (table `agent_eval_cases`)

| Column | Type | Notes |
|---|---|---|
| `mocks` | `jsonb null` | Encrypted. `null` = no mocks, the case runs with live tools. |
| `mock_count` | `int not null default 0` | Plain. Set by the server together with `mocks`; ignored in requests. |

No new index: nothing filters or sorts by these columns. Tenant and organization scope come from the existing row.

Stored value:

```json
{
  "tools": [
    { "id": "sales.get_order#0", "tool": "sales.get_order", "match": "strict",
      "args": { "orderId": "SO-10482" }, "output": { "status": "delivered" }, "required": true },
    { "id": "customers.get_customer#0", "tool": "customers.get_customer", "match": "ordered",
      "error": "upstream timeout", "required": false }
  ]
}
```

Validation, unless noted taken over from A-4:

- `strict` requires `args`. `ordered` and `any` must not have them.
- Exactly one of `output` or `error`. `output: null` is a valid output.
- Mock ids are unique within the case. Missing ids become `<tool>#<n>`.
- Changed from A-4: the explicit id rule becomes 1 to 210 characters without the character pattern. Today an id allows 100 characters from a limited set, while a tool name allows any 200. A generated id could then be saved once and rejected on the next edit or import.
- The case-level `match` is accepted as input and resolved into each mock. It is never stored.
- New: the normalized value is at most 256 KB, measured as UTF-8 bytes of its canonical JSON.
- 1 to 100 mocks. `null` means none; an empty `tools` list is rejected, as in files.

### Encryption

- Add `{ field: 'mocks' }` to `agent_orchestrator:agent_eval_case` in `AO/encryption.ts`.
- The same migration runs `buildEncryptionMapBackfillSql` for that field. Existing tenants store their own copy of the map, so without it their mocks would be saved unencrypted.
- Reads go through `findWithDecryption` or `findOneWithDecryption`.

### Personal data

- `AO/privacy.ts` lists tables, not fields, and already includes `agent_eval_cases`.
- `AO/data-exit.ts` lists the exported fields. Mocks stay out, like `input` and `expected`.
- A case created from a person's run or correction is deleted as a whole row, with every snapshot that contains it. Its mocks go with it. No code change is needed.
- **Known limitation, not addressed here:** manual and imported cases have no link to a person, so erasure does not find them. This already applies to `input` and `expected`. Fixing it needs a person link or content search and belongs in a separate issue.
- The editor tells authors to use made-up data.

## Behavior

### Runs and the manifest hash

- `manifestCaseFrom` adds `mocks` only when the row has them. **When it has none, the key is absent, not `null`.** A `null` would change the hash of every existing set and break comparison with earlier runs.
- Changing mocks changes the set hash. Runs before and after are then correctly treated as different sets.
- A started run uses its snapshot. Later edits do not affect it.
- Mock size counts toward `OM_AGENT_EVAL_SET_MAX_BYTES` (5 MB by default) for all approved cases together. The existing `EvalSetTooLargeError` applies.

### CLI

- After `runEvalGate`, `cli.ts` reads the completed `suiteRun` regardless of whether `toolFixtures.options` was set, and prints its `mocks:` summary whenever `suiteRun.mockSummary` is present — for both `--cases` files and database runs (`--snapshot` / `--eval-set-version`). Today both the `suiteRun` lookup and the `mocks:` print are gated on `toolFixtures.options` and `casesFile`.
- `--gate true` exits `1` on `errorCount > 0` whenever the suite ran with stored mocks (`suiteRun.mockSummary` present) and misses are not allowed to run live (neither `--record` nor `--on-fixture-miss live`). This check reads the suite run's mock summary rather than CLI flags alone, so a database run with an unmeasured mocked case cannot exit `0`.
- `--on-fixture-miss live` still requires `--cases` or `--replay`. Other runs fail a call without a mock. `--record` is unchanged: it runs unmocked calls live and records them.

### Approval

- A mocks change is a content change. An approved case returns to draft and its approver is cleared, as with `input` and `expected`.
- `applyEvalCaseUpdate` compares normalized mocks with `canonicalJson`, so key order and equivalent spellings do not count as a change.

### Import

| File case | Database case | Result |
|---|---|---|
| Has mocks | None | Created with mocks |
| Has mocks | Equal mocks | No mocks change |
| Has mocks | Different or no mocks | Replaced; content changed |
| No mocks | Has mocks | Database mocks kept; not a content change; key reported in `mocks_kept` |
| No mocks | No mocks | No mocks change |

- "Content changed" follows the existing rule: an approved case returns to draft unless the import approves it.
- With `approve: true`, a case that keeps its database mocks is approved together with them. The result still reports `mocks_kept`.
- `mocks_kept` is collected in the case loop, before the early return for unchanged cases. When the file has no mocks, they are left out of both the comparison and the write. Treating them as `null` would erase them.
- A file cannot remove mocks. The author removes them in the editor.
- Mocks over 256 KB give a 422 issue at `cases.<n>.mocks`. The limit applies to import, not to files run through the CLI.

## API Contracts

Routes, guards, scoping and optimistic locking stay as they are. All routes keep their `openApi` export, updated for the new fields.

| Route | Change |
|---|---|
| `POST /api/agent_orchestrator/eval-cases` | Optional `mocks` (object or `null`) |
| `PUT /api/agent_orchestrator/eval-cases` | Optional `mocks`: missing = unchanged, `null` = remove, object = replace all |
| `GET /api/agent_orchestrator/eval-cases` | Items gain `mock_count`. `mocks` is never selected. |
| `GET /api/agent_orchestrator/eval-cases/{id}` | Gains `mocks` and `mock_count` |
| `POST /api/agent_orchestrator/eval-sets/import` | Stores mocks; see below |
| `GET /api/agent_orchestrator/eval-sets/current/export` | Contains mocks through the manifest; no route change |
| `GET /api/agent_orchestrator/eval-cases/export` | Items gain `mocks` when the case has them. Version stays `1`, because the envelope allows additions. |
| `GET /api/agent_orchestrator/agents/:id` | Gains additive `effectiveTools` (`string[]`) from `resolveAgentEffectiveTools(entry)` (`AO/lib/sdk/defineAgent.ts`), covering own tools, skill tools, `agent_orchestrator.delegate_agent`, and file-agent `load_skill`/`run_skill_script`. |

Import response:

- `warnings[].code` becomes `fixtures_omitted | mocks_kept`. `mocks_omitted` is removed.
- `omitted` becomes `{ fixtures: string[] }`. `omitted.mocks` is removed.

Errors: invalid mocks in create or update return the CRUD factory's standard validation error with paths under `mocks`. Import keeps `eval_set_file_invalid` with `issues[].path`. A stale `updatedAt` returns the existing 409.

## UI/UX

The mockup shows the layout and all states. Screen 11 (workflow) is illustrative and not part of this spec.

| Surface | File | Change |
|---|---|---|
| Cases tab | The agent page's cases list | "Mocks" column: count badge, or a dash for none |
| Case drawer | `AO/backend/agents/[id]/components/EvalCaseDrawer.tsx` | Mocks section in create, view and edit |
| Editor | New `EvalCaseMocksEditor.tsx` beside the drawer | Visual and JSON modes |
| Detail page | `AO/backend/eval-cases/[id]/page.tsx` | Read-only Mocks card; new "Edit" button opens the drawer, hidden for archived cases |
| Import dialog | `AO/backend/agents/[id]/components/EvalSetImportDialog.tsx`, `AO/components/evalSetImport.ts` | Count and preview of mocks; warning only for fixtures; `mocks_kept` shown in the result message |

The detail page has no drawer today, and the drawer cannot open in edit mode. Add an `initialEditing` prop, applied once the case has loaded. The page mounts the drawer with the case's agent id and label, and reloads after a save.

The import dialog builds its result message from `omitted` and ignores `warnings`. It has to read `mocks_kept` from `warnings`.

Editor rules:

- One collapsible row per mock: tool, when to answer (`strict`, `ordered`, `any`), arguments, result (output or error), required. Rows can be added, removed and moved. Order matters for `ordered` mocks and repeated `strict` mocks.
- Tool choices come from `effectiveTools` in `GET /api/agent_orchestrator/agents/:id`. In create mode, `effectiveTools` follows the form's currently selected `agentDefinitionId` rather than the host page's agent. Another name is allowed, with a hint that the agent does not declare it. If that request fails or returns `403` (for example a caller with `eval.manage` but without `agents.view`), the tool field stays free text and the unmocked-tools notice is hidden.
- Arguments show only for `strict`. Switching mode keeps the typed text in the form, but only `strict` saves it.
- Arguments and output are plain JSON text fields. `JsonBuilder` turns `null` into `{}`, so it cannot be used.
- New ids must not collide with existing ones after a row is removed or moved.
- JSON mode edits the whole `mocks` value. Invalid JSON blocks saving and switching back to visual mode.
- A notice says that every tool call needs a mock once the case has one, and lists tools from `effectiveTools` without a mock.
- Keys matched by `isSecretKey` (`AO/lib/trace/redactToolSummary.ts`) show a warning. Saving stays possible.
- Helper text says to use made-up data, not real customer data.
- Editing an approved case shows that a content change returns it to draft.

Save rules:

- The edit form sends only changed fields. Today it always sends `expected`, and turns a missing value into `{}`, so renaming such a case changes its content and removes its approval. The new form would hit this bug, so it is fixed here.
- Create stays in `CrudForm`, with the editor as a custom field. Edit keeps `useGuardedMutation`, the optimistic lock header and `surfaceRecordConflict`. On a conflict the typed changes stay in the form.
- `Cmd/Ctrl+Enter` saves and `Escape` cancels. Icon-only buttons have an `aria-label`.
- Use shared primitives (`SectionHeader`, `Alert`, `Badge`, `FormField`, `SegmentedControl` or the closest existing one) and semantic tokens only.

### Frontend architecture contract

- **Boundary:** no new pages or providers. The editor is a client component inside the already client-side drawer. The page wrapper and server boundaries do not change.
- **`"use client"` ledger:** `EvalCaseMocksEditor.tsx`, because it holds form state. No other new client file.
- **Bundle:** no new dependency and no code editor library. The only shared helpers added to the client are the browser-safe `caseMocks.ts`, `canonicalJson.ts`, and `isSecretKey` (`AO/lib/trace/redactToolSummary.ts`), none of which may pull in server code.
- **Evidence:** `yarn build:app` passes, and a browser test opens, edits and saves the form.

## Internationalization

New keys under `agent_orchestrator.evalCases.mocks.*` (section, fields, modes, hints, validation, secret warning) and `agent_orchestrator.evalSets.import.*` (preview, kept mocks), in every locale the module ships. Remove keys used only for omitted mocks.

## Migration & Backward Compatibility

- One stacked migration adds both columns and backfills the encryption map. Existing rows get `null` and `0`. Adding a nullable column and a constant default does not rewrite the table.
- `down` drops both columns, which deletes stored mocks. It leaves the encryption map entry in place, as earlier migrations do.
- Update `AO/migrations/.snapshot-open-mercato.json`. Do not run `yarn db:migrate` without approval.
- The module is Pre-GA, so `mocks_omitted` and `omitted.mocks` are removed without a bridge.
- Upgrade note in `upgrade-notes/unreleased/`: document that `POST /api/agent_orchestrator/eval-sets/import` now stores mocks (re-importing an older mocked file adds them to existing cases and returns approved cases to draft unless the import approves them), removes response field `omitted.mocks` and warning code `mocks_omitted`, adds warning code `mocks_kept`, and causes `eval --gate true` to exit `1` on errored trials for database runs whose cases declare mocks (unless `--record` or `--replay <dir> --on-fixture-miss live` is set).
- Existing set hashes stay the same until someone adds mocks.
- **Rolling deploy:** an old worker freezes manifests without mocks and would run a mocked case live. Finish the deploy before adding mocks.

## Implementation Plan

One PR. Each phase leaves the application working.

### Phase 1: Storage and runs
- **Depends on:** Nothing.
1. Extract `canonicalJson.ts` and `caseMocks.ts` (re-exporting moved symbols from `evalSetFile.ts` and `toolMocks.ts`). The only behavior change is the wider id rule.
2. Add the columns, encryption map entry, migration and snapshot.
3. Add `mocks` to the create and update schemas, routes, detail, list and `/eval-cases/export`.
4. Map mocks in `manifestCaseFrom`, and add an optional scripted `tool_calls` completion handler to `packages/ai-assistant/src/modules/ai_assistant/__integration__/helpers/fakeLlmServer.ts` for `TC-AGENT-EVAL-MOCK-006`.
- **Exit gate:** Existing A-4 tests, new unit tests (normalization, 256 KB limit, browser-safe imports, unchanged manifest hash, encryption map backfill), `TC-AGENT-EVAL-MOCK-004` and `TC-AGENT-EVAL-MOCK-006` pass.

### Phase 2: Import and export
- **Depends on:** Phase 1.
1. Store, compare and undo mocks in `commands/evalSets.ts`; add the size issue and `mocks_kept`; remove `mocks_omitted` and `omitted.mocks`.
2. Update the import route schema, `AO/components/evalSetImport.ts`, `EvalSetImportDialog.tsx` (remove `omitted.mocks` / `fileOnlyFields.mocks` handling, keep the fixtures-only warning, surface `mocks_kept` in the result message, and update the corresponding `agent_orchestrator.evalSets.import.*` keys across shipped module locales), and `cli.ts` (DB-run `mocks:` summary and `--gate true` exit-1 check per Behavior → CLI).
3. Update existing import tests (`cli-eval-set.test.ts`, `eval-set-import-command.test.ts`, `eval-set-import-ui.test.ts`, `eval-set-routes.test.ts`), update the default `mockFork` stub in `cli-eval-exit-codes.test.ts` to provide `findOne` (for the unconditional `AgentEvalSuiteRun` lookup), and add the CLI DB-mocks summary and gate tests to `cli-eval-exit-codes.test.ts`.
- **Exit gate:** `yarn --cwd packages/enterprise typecheck`, `TC-AGENT-EVAL-MOCK-003`, `TC-AGENT-EVAL-MOCK-005`, updated import tests and `cli-eval-exit-codes.test.ts` pass.

### Phase 3: UI
- **Depends on:** Phases 1 and 2.
1. Return additive `effectiveTools` from `GET /api/agent_orchestrator/agents/:id` and add route test coverage in `__tests__/agentDefinitions.api.test.ts` (UI agent and file agent with skills or sub-agents).
2. Editor component with translated validation, JSON mode, `effectiveTools` choices/notice (following the selected agent in create mode) and graceful fallback when agent detail cannot be loaded.
3. Drawer create, view and edit (including `initialEditing` and the changed-fields fix), list column, detail card and import dialog mocks preview.
4. Remaining editor and import-preview translations across all shipped module locales.
- **Exit gate:** `__tests__/agentDefinitions.api.test.ts`, `TC-AGENT-EVAL-MOCK-007` and `yarn build:app` pass.

### Phase 4: Documentation
- **Depends on:** Phases 1 to 3.
1. `apps/docs/docs/framework/ai-assistant/agent-eval-ci.mdx`: update exit-code gating for database-stored mocks (line 116), tool mocks replay and persistence (lines 177 and 182), and the import API response/behavior description (line 247).
2. Update the `AgentEvalCase` entry in `.ai/docs/agent-orchestrator/data-model.md` for `mocks` and `mock_count`.
3. Add the `upgrade-notes/unreleased/` fragment (covering import behavior, removed `omitted.mocks` / `mocks_omitted`, new `mocks_kept`, and CLI DB-run `--gate true` exit-1 behavior) and remove the `(draft)` label from A-4's link to this spec.
- **Exit gate:** Docs reflect persisted mocks and DB-run gating with no stale `mocks_omitted` / "import drops mocks" claims; upgrade note lists all response-field and CLI gate changes; A-4 link no longer says `(draft)`.

## Integration Coverage

Tests create their own cases through the API (using a throwaway agent id except `-006`, which runs the built-in `deals.health_check` agent in a fresh scoped org) and remove created records in `finally`.

| ID | Covers |
|---|---|
| `TC-AGENT-EVAL-MOCK-003` (rewrite) | Import stores mocks; detail returns them; list returns `mock_count` and never `mocks`; both exports contain them; an invalid file returns 422 with the path, and mocks over 256 KB return 422 at `cases.<n>.mocks` |
| `TC-AGENT-EVAL-MOCK-004` | Create, replace and remove through the API; approved case returns to draft on a mocks change and not on a rename; equal mocks keep approval; stale `updatedAt` gives 409; another organization gets 404; a user without `eval.manage` gets 403 |
| `TC-AGENT-EVAL-MOCK-005` | Export then import changes nothing and keeps approval; a file without mocks keeps them and returns `mocks_kept`; `approve: true` with a file that has no mocks approves the case, keeps its database mocks and still reports `mocks_kept`; undo restores mocks |
| `TC-AGENT-EVAL-MOCK-006` | Uses the built-in registered `deals.health_check` agent (`AO/ai-agents.ts`, declaring `customers.get_deal` and skill tool `customers.analyze_deals`) with a fresh scoped actor granted `agent_orchestrator.eval.manage`, `agent_orchestrator.eval.run`, `agent_orchestrator.agents.run` and `customers.deals.view`. Creates and approves mocked cases through the API, starts `startFakeLlmServer` (`packages/ai-assistant/src/modules/ai_assistant/__integration__/helpers/fakeLlmServer.ts`, extended with an optional scripted `tool_calls` completion handler that picks the sanitized tool names from the request's `tools` payload — matching `sanitizeToolNameForModel` — on turn 1 and returns a valid `dealHealthCheckResult` JSON payload on turn 2), and inside `withFakeLlmEnvironment(llm, ...)` in a bootstrapped request container (following `TC-AGENT-14897-judge-money.spec.ts`) executes `agent_orchestrator.evalRuns.start`, `replaySuiteRun` (`AO/lib/eval/evalReplayService.ts`), and `agent_orchestrator.evalRuns.complete` (cleaning up cases, suite/agent runs, and `deleteFakeLlmUsageInDb()` in `finally`). Verifies database mocks answer `customers.get_deal` without live calls, an unmocked `customers.analyze_deals` call gives trial `error` (`tool_fixture_missing`), and an unused `required: true` mock gives trial `failed` (`mock_required_unused`). |
| `TC-AGENT-EVAL-MOCK-007` (UI) | Create with a mock using `effectiveTools` choices (including switching the selected agent in create mode); undeclared-tool hint; unmocked-tools notice shrinking as mocks are added; 403 fallback to free text with the notice hidden; translated validation errors; removing/moving a row and adding another produces non-colliding mock ids; JSON mode; secret warning does not block; edit mocks returns an approved case to draft; renaming an approved case that has no `expected` via the edit drawer keeps it `approved` (changed-fields-only save); stale `updatedAt` conflict keeps typed drawer edits; list count; detail card plus detail-page "Edit" button opening edit mode (and hidden for archived cases); import preview and importing a file without mocks shows `mocks_kept` in the result message |

`TC-AGENT-EVAL-MOCK-008` executes the migration in a transaction-local PostgreSQL schema. It verifies existing-case defaults, preservation and idempotent extension of an existing encryption map, preservation of populated mocks on repeated upgrade, and rollback of only the added columns. `TC-AGENT-EVAL-MOCK-007` uses a unique import key per run so its import and cleanup cannot change another run's fixtures.

The mocks editor keeps the same free-form combobox mounted while effective tool suggestions load or fail. `TC-AGENT-EVAL-MOCK-007` gates the suggestions response, types a tool name before releasing it, and verifies that the field keeps both focus and the typed value after suggestions arrive.

Unit tests:

- Normalization, size limit, a repeated save with a 200-character tool name containing `:` and `/`, byte-identical `canonicalJson`, browser-safe imports of `caseMocks.ts`.
- Unchanged manifest hash for a case without mocks.
- Undo of a log entry without `mocks` leaves current mocks alone.
- The stored column is encrypted, including for a tenant whose encryption map existed before the migration.
- `cli-eval-exit-codes.test.ts`: a database run (`--snapshot` / `--eval-set-version`) with `suiteRun.mockSummary` prints the `mocks:` summary line, and under `--gate true` exits `1` when `errorCount > 0` (while staying advisory when `--replay <dir> --on-fixture-miss live` is set).
- `__tests__/agentDefinitions.api.test.ts`: `GET /api/agent_orchestrator/agents/:id` returns `effectiveTools` for both a UI agent and a file agent with skills or sub-agents.

## Later: workflow cases

Not designed here and not built in this PR. This section only records why the shape fits.

- `api` can be added beside `tools`, using the CALL_API mock rules in `packages/core/src/modules/workflows/lib/api-mock-schemas.ts`. `tasks` and `signals` are reserved names without a format.
- `stopAtStep` would be a separate field. It sets how far to run, not what to answer.
- `agent_definition_id` is required today, so a workflow case also needs its own target.

## Risks & Impact Review

#### Mocks stored unencrypted for existing tenants
- **Scenario**: The encryption map backfill is missing or uses a wrong entity id.
- **Severity**: High
- **Affected area**: Eval cases of tenants created before the migration
- **Mitigation**: Backfill in the same migration, `encryption-map-entity-ids.test.ts`, and a test with an older tenant map.
- **Residual risk**: None known.

#### Hashes of existing sets change
- **Scenario**: The manifest gets `mocks: null` for cases without mocks.
- **Severity**: High
- **Affected area**: Regression comparison and pinned sets
- **Mitigation**: The key is left out; a test compares the hash with a fixed earlier value.
- **Residual risk**: None known.

#### Import returns unchanged cases to draft
- **Scenario**: Equal mocks compare as different because of key order, ids or the `match` shorthand.
- **Severity**: Medium
- **Affected area**: Approved cases; they leave later runs
- **Mitigation**: Both sides are normalized and compared with canonical JSON; export-then-import test.
- **Residual risk**: The first import of an older mocked file does add mocks and returns approved cases to draft. This is correct and is in the upgrade note.

#### Author expects import to remove mocks
- **Scenario**: Mocks are deleted from the file, but stay in the database.
- **Severity**: Low
- **Affected area**: Teams that keep eval sets in Git
- **Mitigation**: The import result lists the cases that kept mocks.
- **Residual risk**: Accepted. Losing data without notice is worse.

#### One mock makes other calls fail
- **Scenario**: An author mocks one tool and the agent calls another.
- **Severity**: Low
- **Affected area**: The case's trials
- **Mitigation**: Notice in the editor with the tools from `effectiveTools` that have no mock. The trial error is `tool_fixture_missing`, and `--gate true` exits `1` on unmeasured mocked database cases.
- **Residual risk**: Runtime-dynamic or external-runner tools outside `effectiveTools` cannot be listed.

#### Real personal data or secrets in mocks
- **Scenario**: An author pastes a real tool response. Export writes it as plain text, and erasure does not find manual or imported cases.
- **Severity**: Medium
- **Affected area**: Eval cases, snapshots and exported files
- **Mitigation**: Encryption at rest, existing permissions, helper text and a warning for secret-shaped keys.
- **Residual risk**: Secrets inside ordinary text are not detected, and the erasure limitation remains. Follow-up issue recommended.

#### Eval set exceeds the size limit
- **Scenario**: Many large mocks push all approved cases over 5 MB, so a run cannot start.
- **Severity**: Low
- **Affected area**: One agent's runs
- **Mitigation**: 256 KB limit per case, a warning when approving a case takes the set over the limit (`evalSetOverflow` on the approve response), and the existing run error.
- **Residual risk**: About 20 cases at the maximum reach the default limit, which can be raised with the existing setting.

#### Two people edit the same case
- **Scenario**: The second save would replace all mocks of the first.
- **Severity**: Medium
- **Affected area**: Case editing
- **Mitigation**: Existing optimistic lock on `updated_at`; the conflict bar keeps the typed changes.
- **Residual risk**: The author merges by hand.

A failed import writes nothing, because all writes run in one transaction. Query count does not change on any path. A failure affects only this module's evals. It shows up as trial errors and in the existing mock usage report.

## Final Compliance Report — 2026-12-31

### AGENTS.md files reviewed
- Root `AGENTS.md`, `.ai/specs/AGENTS.md`, `packages/core/AGENTS.md`, `packages/ui/AGENTS.md`, `packages/enterprise/AGENTS.md`, `AO/AGENTS.md`

### Compliance matrix

| Rule source | Rule | Status | Notes |
|---|---|---|---|
| root | Tenant and organization scope | Compliant | Existing scoped queries |
| root | Optimistic locking | Compliant | Existing `updatedAt` flow |
| root | No direct ORM relationships between modules | N/A | No cross-module link |
| root | New monetary values use Money | N/A | None |
| root | Design system, i18n | Compliant | Semantic tokens, shared primitives, locale keys |
| root | Integration tests listed and shipped | Compliant | Integration Coverage |
| `AO` | Encryption map synced with columns | Compliant | Map, backfill and test |
| `AO` | Stacked migrations | Compliant | One migration plus snapshot |
| `AO` | Pre-GA: no bridges, upgrade note required | Compliant | Migration section |
| skill checklist | All mutations are commands with undo | Existing deviation | Case create and update already use the CRUD route without a command. Unchanged. |

### Internal consistency

| Check | Status |
|---|---|
| Data model matches API | Pass |
| API matches UI | Pass |
| Risks cover all writes | Pass |
| Commands cover all mutations | Pass, with the existing deviation above |
| Cache covers changed reads | Pass |

### Verdict
Ready for implementation.

## Changelog

### 2026-12-31
- Initial specification (personal data erasure for manual and imported cases out of scope).
- Readiness audit fixes: set status to `Ready to implement`; added phase dependencies and exit gates; added CLI `--gate true` exit-1 rule, unconditional `suiteRun.mockSummary` lookup (with `mockFork` `findOne` stub update and `--replay <dir> --on-fixture-miss live` advisory-mode coverage); grounded `TC-AGENT-EVAL-MOCK-006` on `deals.health_check` + scripted `tool_calls` in `fakeLlmServer.ts` (picking sanitized tool names from the request's `tools` payload) driving `evalRuns.start`/`replaySuiteRun`/`evalRuns.complete`; moved `EvalSetImportDialog.tsx` `omitted.mocks` cleanup, `mocks_kept` handling, import-warning locale updates, and `packages/enterprise` typecheck into Phase 2; updated client bundle helper list (`caseMocks.ts`, `canonicalJson.ts`, `isSecretKey`); added additive `effectiveTools` on `GET /agents/:id` (with `agentDefinitions.api.test.ts` coverage, create-form agent switching, and 403 fallback); added structured validation issue codes for editor i18n; expanded `TC-AGENT-EVAL-MOCK-003`/`-005`/`-007`, upgrade note, Phase 4 docs/A-4 link cleanup, `concept.md`, and compliance guide list.

### Review — 2026-12-31
- **Reviewer**: Agent, fresh context
- **Scope cohesion**: Cohesive, one deployable capability
- **Security**: Passed
- **Performance**: Passed
- **Cache**: Passed
- **Commands**: Passed; existing deviation for case create and update noted
- **Risks**: Passed
- **Findings applied**: browser-safe canonical JSON, generated id limits, CLI summary and flag scope, opening the drawer from the detail page, detection of kept mocks, import helper file
- **Verdict**: Approved
