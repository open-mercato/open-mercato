# Handoff — 2026-12-02-data-exit-kit

**Last updated:** 2026-12-02T11:53:50Z
**Branch:** feat/data-exit-kit
**PR:** https://github.com/open-mercato/open-mercato/pull/11515 (draft)
**Current phase/step:** Phase 4 Step 4.1
**Last commit:** 6b38190bc4 — feat(data_exit): add dispatch-due schedule and expiry sweep

## What just happened
- Phase 3 complete: streaming storage methods, queue worker with checkpoint-at-seal resume, progress job + cancellation + events + notifications, dispatch-due and expire sweeps registered with the scheduler. Checkpoint 3 green; kill -9 / resume verified on a real database.

## Next concrete action
- Step 4.1: API routes under /api/data-exit (estimate, runs list/create, detail, cancel, resume) with requireFeatures, zod, openApi, mutation guards and record-access 404.

## Blockers / open questions
- Spec Q2/Q3/Q4 ⚠ NEEDS HUMAN CONFIRMATION (defaults implemented; PR stays draft).
- CLI command is `mercato data_exit …` (module id), not `data-exit` as the spec writes.
- Resume also accepts an abandoned `running` run (heartbeat older than 60 s); spec only lists failed/cancelled.

## Environment caveats
- Dev runtime runnable: yes (apps/mercato/.env local, gitignored, with a random local fallback encryption key; Postgres container om-data-exit-pg on 127.0.0.1:55432, initialized)
- Browser / UI checks: none yet (no UI in window)
- git hooks need TMPDIR=/tmp (tsx IPC socket path too long under the cezar tmp dir)

## Worktree
- Path: .ai/cezar/worktrees/01686e9b-73de-49ae-ae56-d90088cdc168 (cezar task worktree)
- Created this run: no
