---
pr: 12803
---

## Agent Orchestrator: eval case runs abandoned by a dead worker now finish

**Eval runs:** a case run that stays `running` because its worker died mid-case
(crash, out of memory, deploy) is now marked `error` with
`errorMessage: '[internal] eval_case_worker_lost'` once it has been `running`
for three times the agent run timeout (`3 × max(OM_AGENT_RUN_TIMEOUT_MS,
OM_OPENCODE_RUN_TIMEOUT_MS)`, 15 minutes by default). The case is not run
again, so a lost worker never causes a second inference charge. It counts in the
suite's `errorCount` like any other errored case, and the suite then completes.
Before, such a suite stayed `running` until someone cancelled it.

The check runs when `evalRuns.complete` is called and when the eval suite job is
redelivered. A worker that finishes the case at the same moment keeps its result.
With BullMQ, the redelivery of a dead worker's job usually comes before the
limit, so that suite still stays `running` until it is cancelled. A delayed
recheck is tracked in #12843.

Cancelling a suite run now also marks its `running` case runs `skipped`, as it
already did for `pending` ones, so a cancelled suite never shows a case as
running. A worker still alive that finishes its case afterwards records the real
result.

No migration or configuration change is needed.
