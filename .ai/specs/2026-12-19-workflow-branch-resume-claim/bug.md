# Overlapping signal/timer deliveries to one paused parallel branch both resume it

## Reproduction

Test: `packages/core/src/modules/workflows/lib/__tests__/parallel-branch-resume-race.test.ts`.
Two contenders call `resumeBranch` for the same PAUSED branch; each reads its own snapshot of the branch row while `nativeUpdate` acts on the one shared row, as the database would.

Recorded with `repro --command "cd packages/core && npx jest src/modules/workflows/lib/__tests__/parallel-branch-resume-race.test.ts"`.

On origin/main both contenders return `true` and both call `stepHandler.exitStep` on the same waiting step instance (AC-1), and a delivery whose branch has already moved to another step still resumes it (AC-2). Each caller (`sendSignal`, `fireTimer`, `completeUserTask`) then calls `executeWorkflow`, so the branch is driven twice.

## Root cause

`packages/core/src/modules/workflows/lib/parallel-handler.ts`, `resumeBranch` (lines 81-113 before the fix): it reads the branch with a plain `findOne`, checks `status` is `PAUSED`/`WAITING_FOR_ACTIVITIES`, then sets `status = 'ACTIVE'` and flushes. The check and the write are separate statements with no row lock and no conditional UPDATE, so every overlapping caller passes the check. The instance-level resume paths (`sendSignal`, `resumeObservedInstanceWait`) and the branch condition wait (`claimConditionWait`) already claim with a conditional UPDATE.

## Blast radius

Searched: `grep -rn "resumeBranch(" packages/core/src/modules/workflows`, `grep -rn "branch.status = \|status = 'ACTIVE'" packages/core/src/modules/workflows/lib`, and every `WorkflowBranchInstance` load in `lib/`.

- `lib/signal-handler.ts` (branch signal) via `resumeBranch`: affected, fixed here.
- `lib/timer-handler.ts` (branch timer, duplicate job delivery) via `resumeBranch`: affected, fixed here.
- `lib/task-handler.ts` (branch user task) via `resumeBranch`: possibly affected; the task row is already claimed atomically before, so the fix only adds a second guard.
- `lib/condition-handler.ts` `claimConditionWait`: not affected, already a conditional UPDATE pinned to the wait occurrence.
- `lib/parallel-handler.ts` `resumeBranchAfterActivities`: not affected, loads the branch with `PESSIMISTIC_WRITE`.
- `lib/step-handler.ts` / `lib/execution-token.ts` status writes: not affected, they park a branch from inside the executor's instance lock.

##### AC-1: overlapping deliveries to one paused branch resume it exactly once
- WHEN two deliveries read the same PAUSED branch and both call `resumeBranch`
- THEN exactly one returns `true`, the waiting step instance is exited once, and the branch is ACTIVE

##### AC-2: a delivery for a branch that moved to another step does not resume it
- WHEN the branch's `currentStepId` changed between the delivery's read and its claim
- THEN `resumeBranch` returns `false`, no step is exited, and the branch keeps its state

## Follow-ups
- The losing branch-scoped signal delivery still answers 200 and logs `SIGNAL_RECEIVED` (timer/task log their events before the claim too); answering 409 like the instance path changes the response clients get: https://github.com/open-mercato/open-mercato/issues/13222
