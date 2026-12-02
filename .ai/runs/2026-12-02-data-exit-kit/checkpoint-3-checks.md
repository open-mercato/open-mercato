# Checkpoint 3 — Steps 3.1..3.4 (Phase 3 close)

**When:** 2026-12-02T11:53:50Z
**Commits:** b0b896d7de..6b38190bc4
**Touched areas:** core attachments storage drivers (optional readStream/storeStream, local + S3 multipart), enterprise data_exit (run store, part storage, queue worker, checkpoint-at-seal resume, progress job, heartbeat cancellation, run events, requester notifications, dispatch-due and expire sweeps, scheduler registration).

| Check | Result |
|---|---|
| `tsc --noEmit` packages/enterprise, packages/core, packages/storage-s3 | ✅ pass |
| jest packages/enterprise data_exit | ✅ 102 passed, 1 skipped (real-PG exporter test, gated on DATA_EXIT_TEST_DATABASE_URL) |
| jest packages/core attachments drivers | ✅ 56 passed |
| jest packages/storage-s3 | ✅ 153 passed |
| `yarn generate` + `yarn build:packages` + template sync | ✅ pass (workers `data_exit:run`, `data_exit:dispatch-due`, `data_exit:expire` discovered) |
| Crash-at-every-seal resume unit tests (oversize parts and shared parts) | ✅ no duplicate rows, files, or metadata entries |
| Real kill -9 / resume (`mercato data_exit export --store`, then `resume`) on the throwaway database | ✅ 9033 rows, 0 duplicates; 15 files, 0 duplicates; manifest complete; progress job `completed` with processed count |
| `--store` run writes to the private `data_exit` attachment partition (auto-created) | ✅ pass |
| Resume refuses a run with a fresh heartbeat and accepts an abandoned one | ✅ pass |
| Dispatch/expire sweeps | ✅ unit-tested through ports; ⏭️ not exercised against the real scheduler in this window (scheduler fires every 5 min / daily) |
| UI verification | ⏭️ skipped — no UI touched in this window |

## Findings fixed in this window
- Resume duplicated rows and attachment files: the checkpoint was taken at unit boundaries while a seal could fall mid-unit, and an oversize seal happened inside `add()`. Fixed with per-group checkpointing, `pendingAttachmentIds`, atomic file+metadata groups, and lazy oversize sealing.
- A cancel requested before claim was finalized twice; the worker now owns finalization.
- The progress job ended with processed count 0; `onFinished` now writes the final count first.
