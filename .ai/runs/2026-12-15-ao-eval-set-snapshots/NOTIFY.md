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
