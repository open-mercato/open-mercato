# Handoff — 2026-12-15-ao-promote-run-and-guardrail-columns

**Last updated:** 2026-12-15T19:31:05Z
**Branch:** feat/ao-promote-run-and-guardrail-columns
**PR:** #12697 (draft) https://github.com/open-mercato/open-mercato/pull/12697
**Current phase/step:** Phase 4 — executing 4.2 (OTel) → 4.3 → 4.4 → 4.1
**Last commit:** checkpoint 1

## What just happened
- Steps 1.1–3.4 done: migration+snapshot+backfill, typed guardrail columns (write/read/UI), set kind, invocation/integrity/artifact-failure/ingest run columns.
- Checkpoint 1 green (see checkpoint-1-checks.md).

## Next concrete action
- 4.2: OTel reads run columns (mapAgentRunToOtlp applyRunColumnAttributes, loadRunExportBundle run fields, exportJob capture level from run.captureLevel); update otel-map-agent-run / otel-export-job tests (goldens).
- Then 4.3 compare, 4.4 artifact route raw_output via run.rawOutputKey, 4.1 slim manifest, 5.1 GET /runs filters, 6.1 docs.

## Blockers / open questions
- none

## Environment caveats
- Dev runtime runnable: not attempted (needs migrated DB)
- Database/migration state: never ran db:migrate
- Workspace packages built (yarn build:packages) — needed for jest to resolve @open-mercato/queue.

## Worktree
- Path: /Users/kris/Programming/open-mercato-folder/open-mercato/.ai/cezar/worktrees/36aa1bde-4102-401c-94ce-d511181f6e21
- Created this run: no (cezar task worktree reused)
