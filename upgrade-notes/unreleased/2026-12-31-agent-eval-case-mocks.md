---
pr: 15148
spec: .ai/specs/enterprise/agent-orchestrator/2026-12-31-eval-case-mocks-persistence.md
---

## Agent eval cases store tool mocks (#15148)

`agent_orchestrator` (enterprise, Pre-GA) now stores tool mocks on database eval cases. Run the module migration and finish a rolling deploy before adding mocks: an older worker would run a mocked case against live tools.

- `POST /api/agent_orchestrator/eval-sets/import` stores `mocks`. Re-importing an older mocked file adds them to existing cases and returns approved cases to draft unless the import approves them.
- The import response no longer has `omitted.mocks` or the `mocks_omitted` warning code. It adds the `mocks_kept` warning code for cases that have no mocks in the file and keep the stored ones.
- `agent_orchestrator eval --gate true` now exits `1` when trials error in a run whose cases declare mocks, including database runs (`--snapshot`, `--eval-set-version`), unless `--record` or `--replay <dir> --on-fixture-miss live` is set.
