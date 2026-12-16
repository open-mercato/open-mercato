---
pr: 12803
---

## Agent Orchestrator: concurrent writes are now guarded

**API clients and operators:** when two verdicts reach the same pending proposal
at once, only the first one commits. A different verdict now gets
`409 proposal already disposed`, and the same verdict returns the stored result.
Before, both could commit and both emitted `agent_orchestrator.proposal.disposed`.

**Process definitions with event triggers:** a trigger that sets `debounceMs` or
`maxConcurrentInstances` now starts at most what the limit allows when matching
events arrive at the same moment. Soft-deleted executions no longer count toward
`maxConcurrentInstances`. Triggers without either setting behave as before.

**Eval runs:** a cancelled suite run stays cancelled when a worker finishes it at
the same time, and `agent_orchestrator.eval_suite_run.completed` is not emitted
for it. A case run that another worker already claimed is skipped, so a
redelivered job no longer runs the same case twice. A suite run is completed only
once none of its case runs is `pending` or `running`; until then
`evalRuns.complete` returns the run unchanged, and the worker that finishes the
last case completes it.

No migration or configuration change is needed.
