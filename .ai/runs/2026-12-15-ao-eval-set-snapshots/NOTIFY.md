# Notify — 2026-12-15-ao-eval-set-snapshots

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-15T12:33:43Z — run started
- Brief: PR 3 (P0b) — agent_eval_set_snapshots table and clean columns on agent_eval_suite_runs; retire summary.__evalSet/__evalRun carriers.
- External skill URLs: none

## 2026-12-15T12:33:43Z — decision
- manifest_hash is varchar(100), not varchar(64): stored hashes are `sha256:` + 64 hex (71 chars).
- agentVersions API arrays kept (derived from the single agent_version column) to preserve UI/report contracts.
- mock_summary encrypted (tool names, mock ids, unmatched-call keys); tool_summary/call_settings plaintext (counts / temperature+seed).
- No upgrade-notes fragment: the brief explicitly forbids it (Pre-GA), overriding the module AGENTS.md line for this PR.

## 2026-12-15T12:44:33Z — checkpoint 1
- Steps 1.1–2.4 done; typecheck green; 3 expected report-test failures until 3.3.
- Decision: agent_version is resolved at completion from the newest versioned agent run of the suite (two plain-column queries, once per suite).

## 2026-12-15T16:05:20Z — final gate, review and ready
- Final gate green; the integration suite was limited to agent_orchestrator and data_exit (185 passed), because the full suite takes about 4 hours on 1 worker. CI runs the full suite sharded.
- Review findings and their fixes:
  - Privacy: the new table was unclaimed, and erased cases survived in frozen manifests. The table is now claimed, and erasure deletes those snapshots by plain `case_ids`.
  - The RLS inventory was stale; it is regenerated.
  - `agent_version` was not backfilled; the migration now backfills it.
  - A QA artifact had been committed; it is dropped.
- Decision: privacy option A (erase the snapshots) over option B (exempting the table). The `agent_eval_suite_runs` exemption wrongly said it held no per-person content while manifests lived in `summary`.
- The PR is ready with `merge-queue` + `needs-qa`. It needs a maintainer's approving review.
