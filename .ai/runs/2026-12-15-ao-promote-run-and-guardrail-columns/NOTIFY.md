# Notify — 2026-12-15-ao-promote-run-and-guardrail-columns

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-15T19:06:22Z — run started
- Brief: promote run-level and guardrail columns onto agent_runs / agent_guardrail_checks / agent_guardrail_sets (agent_orchestrator PR 4 / P1a).
- External skill URLs: none
- Prerequisites on origin/main 0c067598401: #12312 #12517 #12659 #12657 #12661 merged; #12672 open (not on main).

## 2026-12-15T19:06:22Z — decisions
- definition_hash sized varchar(100): stored value is `sha256:<64 hex>` (71 chars), the brief's varchar(64) cannot hold it.
- needs-review / not-applicable facets filter on agent_runs.integrity_outcome (indexed); no 500-id cap.
- Historic rows backfilled once in the migration (no runtime dual-read).
- om.capture stays in run.manifest as a policy snapshot without `level`; level is agent_runs.capture_level.
- No upgrade-notes fragment (user pre-approved Pre-GA exemption, overrides module AGENTS.md line).
