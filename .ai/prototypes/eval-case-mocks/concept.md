# Eval case mocks in the database: concept

Status: design. The spec `2026-12-31-eval-case-mocks-persistence.md` is the source of truth. Checked against `main` at `524f05d14c5`.
`AO/` = `packages/enterprise/src/modules/agent_orchestrator/`.

A **mock** is a fixed tool result used instead of the live tool during an eval run. Today mocks work only from a YAML/JSON file through the CLI. Import into the database drops them. This concept stores them with the case, so UI and API runs can use them too.

## Decisions

| Topic | Decision |
|---|---|
| Tool call without a mock | Always fails the trial, as today. No live fallback. |
| Create mocks from a recorded run | Out of scope. |
| JSON shape | `{ tools: [...] }` now, `api` later. `stopAtStep` is separate. `tasks` and `signals` are reserved names. Unknown keys are rejected. |
| Imported file has no mocks for a case that has them | Keep the database mocks and say so in the result message. |
| Values that look like secrets | Warn, allow saving. |

## 1. Data model

Two new columns on `AgentEvalCase`:

| Column | Type | Purpose |
|---|---|---|
| `mocks` | `jsonb null`, encrypted | The mocks. `null` means the case runs with live tools. |
| `mock_count` | `int not null default 0` | List badge, so the list never reads encrypted data. Written only by the server. |

Stored value, always normalized:

```json
{ "tools": [
  { "id": "sales.get_order#0", "tool": "sales.get_order", "match": "strict",
    "args": { "orderId": "SO-10482" }, "output": { "status": "delivered" }, "required": true },
  { "id": "customers.get_customer#0", "tool": "customers.get_customer", "match": "ordered",
    "error": "upstream timeout", "required": false }
] }
```

- `strict`: arguments must match exactly; answers once. `ordered`: next call, in list order; answers once. `any`: answers every call.
- `args` only with `strict`. Exactly one of `output` or `error`.
- `required`: the case fails if the mock is never used.
- The case-level `match` shorthand stays valid in files and is resolved into each mock on save.
- An empty `tools` list is rejected (use `null` for no mocks).
- Limit: 256 KB per case. All approved cases share one 5 MB snapshot limit.

A JSON column fits because mocks are always read and written together with their case. A separate table would add joins and a second lock, with no query that needs it.

## 2. Encryption and privacy

- Add `mocks` to the case entry in `AO/encryption.ts`. Read through `findWithDecryption`.
- Existing tenants need their encryption map updated in the same migration (`buildEncryptionMapBackfillSql`, as in `Migration20261215180000_agent_eval_set_snapshots.ts`). Without it, their mocks would be stored unencrypted.
- `privacy.ts` works per table and needs no change. `data-exit.ts` lists allowed fields, so mocks stay out by default.
- Existing gap, not caused by this change: personal data erasure finds cases only through their source run. Manual and imported cases are missed. Mocks make this matter more; the spec should decide whether to fix it here.
- The secret warning checks field names with the existing `isSecretKey`. It does not detect secrets inside ordinary text. Exported files are plain text.

## 3. File and database round trip

| Case in the file | Case in the database | Result |
|---|---|---|
| Has mocks | New case | Mocks saved |
| Has mocks | Same mocks | Unchanged; approval kept |
| Has mocks | Different or no mocks | Replaced; returns to draft unless "Approve imported cases" is on |
| No mocks | Has mocks | **Kept**; case key listed in the result |
| Has `fixtures` | Any | Fixtures not saved; warning shown |

- Compare mocks after normalizing, with sorted keys. Otherwise export followed by import would send approved cases back to draft.
- Undo of an import must restore the previous mocks.
- `mocks_omitted` is removed. The module is Pre-GA, so no bridge is needed. `fixtures_omitted` stays.
- Export writes mocks for approved cases, which is what export covers today.

One effect of keeping mocks: a file cannot remove them (use the editor).

## 4. Running and snapshot hash

- UI and API runs already freeze a snapshot, and `runCase` already applies `manifestCase.mocks`. Only `manifestCaseFrom` in `AO/lib/eval/manifest.ts` has to copy mocks from the row.
- **Leave out the `mocks` key when a case has none.** Writing `null` would change the hash of every existing set and break comparison with earlier runs.
- Changing a mock changes the set hash, so runs before and after are correctly shown as different sets. A started run keeps its frozen mocks.
- One mock makes the whole case mocked. A call without a mock gives a trial `error`, which does not count in the pass score. A required mock that was not used gives `failed`.
- Tools that write data are still refused in mocked runs.

## 5. API

| Endpoint | Change |
|---|---|
| Create case | Optional `mocks` |
| Update case | Optional `mocks`: missing = no change, `null` = remove |
| Case detail | Returns `mocks` and `mock_count` |
| Case list | Returns `mock_count` only |
| Import | Saves mocks; adds the warning code `mocks_kept` with `caseKeys`, in the existing `warnings` list |
| `/eval-cases/export` | Optional `mocks` per case |

- All additions are optional, so existing clients keep working. The one behavior change is that import now saves mocks it used to drop. It needs an upgrade note.
- One shared zod schema validates the editor, API and files. Errors carry a path such as `mocks.tools.0.args`.
- Changing mocks counts as a content change: an approved case returns to draft and its approver is cleared.
- Permissions and the `updatedAt` conflict check stay as they are.

## 6. UI

- **Cases tab:** mock count badge.
- **Import:** shows how many mocks will be saved, and warns only about fixtures.
- **Drawer:** Mocks section in create, view and edit, with a visual editor and a JSON mode.
- **Detail page:** read-only Mocks card; Edit opens the drawer.
- The existing `JsonBuilder` turns `null` into `{}`, so arguments and output need a plain JSON field.
- The tool list comes from the agent's declared tools. Other names are allowed, with a hint.
- Existing bug to avoid: the edit drawer always sends `expected`, so renaming a case without one saves `{}` and removes its approval. Send only changed fields.

## 7. Workflow cases later

- Add `api` next to `tools`, reusing the CALL_API mock rules from `packages/core/src/modules/workflows/lib/api-mock-schemas.ts`. No new mocks column is needed.
- `tools` still applies to agents called from the workflow.
- `stopAtStep` gets its own field: it says how far to run, not what to answer.
- Tasks and signals have no format yet. Screen 11 only illustrates them.
- Not ready today: `agentDefinitionId` is required, so a workflow case needs its own target column. The file schema also requires at least one tool mock and must be relaxed.

## 8. Tests the implementation must ship

- Create, update and remove mocks; list count; approved case returns to draft; rename keeps approval; conflict on stale `updatedAt`.
- Export then import leaves approved cases unchanged. A file without mocks keeps database mocks and reports the key. Undo restores mocks.
- A UI run uses database mocks; a call without a mock gives an error; an unused required mock fails.
- A set without mocks keeps its current hash.
- Mocks are encrypted at rest, including for tenants created before the migration.
- UI: editor validation, JSON mode, secret warning, import preview.
- Update `TC-AGENT-EVAL-MOCK-003`, `agent-eval-ci.mdx`, and the spec `2026-11-17-eval-case-tool-mocks.md`, which lists database mocks as out of scope.

## Rough scope

One spec and one PR for agent mocks: migration, encryption map, schema, commands, import, manifest mapping, editor, tests and docs. Workflow cases are a separate spec.
