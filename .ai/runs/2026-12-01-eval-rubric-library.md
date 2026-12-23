# Execution plan — browsable judge rubric library and file-agent rubrics

Source doc: .ai/specs/enterprise/agent-orchestrator/2026-10-21-eval-reports-and-reproducible-regression.md (§ Rubric library (e), Phase 5 step 2)

## Goal

Close gap C-9 of the #9648 coverage audit ("Judge rubric library"): make the rubric library browsable in the assertion form and let file-based agents declare their own rubrics, as the spec describes.

## Context

- The library already exists: three built-ins (`lib/eval/rubrics/builtins.ts`), per-agent rubrics for code agents through `defineAgent({ evalRubrics })`, resolution agent-first then built-in (`lib/eval/rubrics/index.ts`).
- `GET /api/agent_orchestrator/eval-scorers` returns only `{ key, title, titleKey?, source }`; the assertion form turns that into bare key suggestions. Nobody can see what a rubric judges.
- File-based agents (native by default; OpenCode is only a deprecated bridge) cannot declare rubrics. The spec defers `agents/<id>/rubrics/<key>.json`; the docs say "File-based (OpenCode) agents cannot declare rubrics yet".

## Scope

1. `/eval-scorers` rubric descriptors carry the full rubric (`rubric`: prompt, evaluation steps, scoring, sampling settings). Additive response field.
2. `AssertionFormDrawer`: the "Library rubric" field becomes a combobox that lists rubric titles and keys (free text still allowed for wildcard assertions), and shows the selected rubric's wording, steps and scoring read-only.
3. Generator reads `agents/<id>/rubrics/<key>.json` (also for sub-agents), checks file shape and key pattern, and emits optional `evalRubrics` on `FileAgentDescriptor`. Rubric files are baked into `sourceFiles` as not-in-context auxiliary files, so the Files tab shows them.
4. File-agent loader validates `evalRubrics` with `parseAgentEvalRubrics` and registers them with `registerAgentRubrics`; an invalid rubric skips the agent with a warning, like an invalid `GOVERNANCE.json`.
5. Docs: replace "File-based (OpenCode) agents" with "file-based agents", document `rubrics/`, update the spec's implementation status.

## Non-goals

- No admin-authored (database) rubrics.
- No change to the agent definition hash: rubric files are not in-context and not in `DEFINITION_FILE_NAMES`; a frozen eval manifest already captures the resolved rubric.
- No change to `defineFileAgent.ts` (the dev/test directory loader does not read `GOVERNANCE.json` either).
- No rubric titles for agent rubrics beyond the key.

## Decisions

- Maintainer approved the additive `FileAgentDescriptor.evalRubrics` manifest field (AO AGENTS.md ask-first item).
- Generator validates JSON shape and key only (the CLI cannot import the enterprise zod schema); full validation runs at load, mirroring `GOVERNANCE.json`.

## Risks

- A malformed rubric file disables its agent at load time (logged). Mitigated by the generator's shape check and by docs.
- `/eval-scorers` payload grows by the rubric text (a few KB at most).

## Implementation Plan

### Phase 1: Browsable library

- 1.1 Rubric descriptors carry the rubric content; OpenAPI text; unit test.
- 1.2 Assertion form: rubric combobox with titles and a read-only preview; i18n in all locales.

### Phase 2: File-agent rubrics

- 2.1 Generator: discover `rubrics/*.json`, emit `evalRubrics`, bake files into `sourceFiles`; descriptor type; generator test.
- 2.2 Loader: validate and register file-agent rubrics; unit test.
- 2.3 Regenerate the committed manifest.

### Phase 3: Docs and integration coverage

- 3.1 Docs and spec status update.
- 3.2 Integration test: `/eval-scorers` returns rubric content.

## Progress

PR: #11384

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Browsable library

- [x] 1.1 Rubric descriptors carry the rubric content — bd70fee991
- [x] 1.2 Assertion form rubric picker and preview — 085b2f1cec

### Phase 2: File-agent rubrics

- [x] 2.1 Generator emits evalRubrics — 5896839193
- [x] 2.2 Loader registers file-agent rubrics — 1730510fab
- [x] 2.3 Regenerate the committed manifest — 128468fe85

### Phase 3: Docs and integration coverage

- [x] 3.1 Docs and spec status update — 0feefa121e
- [x] 3.2 Integration test for rubric content — 6f20bac9e0
- [x] 3.3 Review fixes — 03ea5f09bc
- [x] 3.4 Code-review fixes: ctx.auth and selected-org scope in eval-scorers, file-agent rubric integration case — 191224cc0a
