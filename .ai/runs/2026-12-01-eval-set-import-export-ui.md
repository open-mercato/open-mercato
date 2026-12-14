# Execution plan — eval-set import/export in the UI and CLI

Source doc: .ai/specs/enterprise/agent-orchestrator/2026-10-21-eval-reports-and-reproducible-regression.md
Origin: PR #9648 coverage audit, gap C-8 (feature row 25, "Eval sets as files, with import and export").

## Goal

Let an admin export and import an agent's eval set from the agent's Evaluation tab, and let an operator import one with `mercato agent_orchestrator eval-set import`, reusing the existing `GET /eval-sets/:version/export` and `POST /eval-sets/import` APIs and the `agent_orchestrator.evalSets.import` command.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/backend/agents/[id]/components/` — Export menu (JSON/YAML, gated on `eval.export`) and Import dialog (file upload or pasted text, "approve" checkbox, 422 issue list, gated on `eval.manage`) in the Cases section of `EvaluationTab.tsx`.
- `packages/enterprise/src/modules/agent_orchestrator/components/` — shared Blob download helper (moved out of the eval-run page) and a pure import-response reader.
- `packages/enterprise/src/modules/agent_orchestrator/cli.ts` — `eval-set import` subcommand: read and validate the file locally, check the agent, run the import command through the command bus.
- i18n for en, pl, de, es, ko.
- Tests: CLI unit tests, helper unit tests, integration test for the UI.
- Spec changelog and `agent-eval-ci.mdx`.

## Non-goals

- No new API routes, no DB or entity changes, no ACL changes.
- No dry-run, fixture import or optimistic lock on import (spec lists these as not supported).
- No export of frozen `sha256:` manifests from the UI (the UI exports `current`; the CLI and API keep `sha256:`).

## Implementation Plan

### Phase 1: CLI import

1.1 Add `eval-set import <file> | --file <file> --agent --tenant --org [--approve true --user <userId>]` to `cli.ts`: validate the file with `readEvalSetFile`, refuse a file for another agent, require `--user` with `--approve`, run `agent_orchestrator.evalSets.import` via the command bus scoped to the org, print created/updated/unchanged counts, exit 2 on usage or invalid file (422 issues listed). Unit tests in `__tests__/cli-eval-set.test.ts`.

### Phase 2: UI

2.1 Move `saveBlob` / `filenameFromDisposition` from `backend/eval-runs/[id]/page.tsx` to `components/downloadFile.ts`; add `components/evalSetImport.ts` (reads the import response into ok / invalid-with-issues / error). Unit tests.
2.2 `EvalSetExportMenu.tsx`: dropdown JSON/YAML, `apiCall` + Blob, downgraded-assertion warning flash from `x-om-eval-set-downgraded`.
2.3 `EvalSetImportDialog.tsx`: file picker or paste, approve checkbox, `useGuardedMutation`, Cmd/Ctrl+Enter submit, Escape cancel, 422 issue list; on success flash counts and reload cases + assertions.
2.4 Wire both into the Cases toolbar of `EvaluationTab.tsx`; probe `eval.export`; i18n keys in all 5 locales.

### Phase 3: Tests and docs

3.1 Integration test `TC-AGENT-EVAL-SET-002`: import a file through the dialog, see the cases, download JSON export.
3.2 Update spec changelog + CLI line and `apps/docs/docs/framework/ai-assistant/agent-eval-ci.mdx`.

## Risks

- Export carries decrypted case inputs; the menu is shown only with `eval.export` (same rule as the API).
- CLI import runs with no user auth (operator trust, like `eval-set export`); `--approve` needs an explicit `--user` so the approver is recorded.

## Progress

PR: #11388

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: CLI import

- [x] 1.1 Add eval-set import CLI subcommand with tests — 4150774f0e

### Phase 2: UI

- [x] 2.1 Extract download helper and import-response reader — e8375c7698
- [x] 2.2 Eval-set export menu — 2a55c2d87f
- [x] 2.3 Eval-set import dialog — 30f8d10892
- [x] 2.4 Wire into Evaluation tab and add i18n — 144fac50da

### Phase 3: Tests and docs

- [x] 3.1 Integration test for UI import and export — 934701a852
- [x] 3.2 Update spec and docs — f6fbc674ad
- [x] Post-review fix: export 422 message, CLI UUID check, command id test — 0877e57ef4
