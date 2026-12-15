---
pr: 12659
spec: .ai/specs/enterprise/agent-orchestrator/2026-10-21-eval-reports-and-reproducible-regression.md
---

## Move frozen eval sets to snapshots (#12659)

Drain queued evaluation suites and pause workers before applying `Migration20261215180000_agent_eval_set_snapshots`. Restart workers on the new version after migration.

- The migration creates `agent_eval_set_snapshots` and adds run metadata columns. It cannot reconstruct frozen manifests from encrypted summaries. Queued runs with an unresolved frozen set fail with `eval_set_unresolved`. Freeze the original dataset again using `latest` or the original file and check the returned hash before resuming pinned runs.
- Read `eval_set`, `manifest_hash`, `call_settings`, `tool_summary`, `mock_summary` and `model_mode` from the run detail response. Older rows can have null metadata. The detail response omits legacy `summary.__evalSet` entries.
- Replace carrier scans and `readEvalSetPointer` with `loadEvalSetSnapshotRef` for metadata or `loadSnapshotManifest` for the frozen dataset. Pass individual metadata columns to the run settings readers. Trend and comparison results use the newest versioned agent run per suite.
