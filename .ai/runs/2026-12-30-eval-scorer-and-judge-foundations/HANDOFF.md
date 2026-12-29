# Handoff — 2026-12-30-eval-scorer-and-judge-foundations

**Last updated:** 2026-12-29T23:49:10Z
**Branch:** feat/eval-scorer-and-judge-foundations
**PR:** https://github.com/open-mercato/open-mercato/pull/14897 (#14897)
**Claim lock:** `refs/om-locks/pr-14897` (run `om-loop-c86ea2d8-44cc-4849-abe4-0d33f941e072`, lock SHA `0053eb011684b9ac81ccdf09fa4e554d3dfdd733`, comment `8203177467`)
**Current phase/step:** Phase 2 Step 2.1
**Last commit:** `dec14af8a5b` — fix(agent_orchestrator): shadow-override wildcard assertion toggle and resolve file eval-set case names

## What just happened
- Completed Phase 1 (Steps 1.1–1.5, Workstream A: wildcard assertion paths, `list_recall` & `input_quote_match` scorers, `registerEvalScorer` SDK API, `min_pass_score` migration/API/UI/i18n, G24 wildcard shadow toggle, G25 file eval-set case names).
- Checkpoint 1 passed: enterprise typecheck, 15/15 Jest suites (208/208 tests), `yarn i18n:check-sync`, and `yarn i18n:check-usage`.

## Next concrete action
- Dispatch Phase 2 Step 2.1: Add optional fenced `run.input` context to LLM judge rubric (`includeInput`, `maxInputChars`), `buildJudgePrompt`, `JudgeFn`, and `runLlmJudgeForRun`.

## Blockers / open questions
- none

## Environment caveats
- Dev runtime runnable: no (no running dev server; local `yarn db:migrate` forbidden by repo policy for new `min_pass_score` migration)
- Browser / UI checks: skipped at Checkpoint 1 (covered by React unit tests for `RunEvaluationDrawer` and `EvaluationTab`)
- Database/migration state: stacked migration `Migration20261230120000_eval_suite_min_pass_score.ts` + `.snapshot-open-mercato.json` committed (not applied locally)

## Worktree
- Path: /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/c8e6c544-5361-4216-96b4-366a8baafeae
- Created this run: no
