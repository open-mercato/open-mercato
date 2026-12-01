# Execution plan: agent_orchestrator startExecution fails fast when workflows is unavailable

Refs #10144 (Phase 0 follow-up)

## Goal

`agent_orchestrator.processes.startExecution` must not create a `ProcessInstance`, emit `process.execution.started`, or enqueue a job when the workflows module is unavailable. It throws `CrudHttpError(503, { error, code: 'workflows_unavailable' })` instead, so callers get a clean 503 and no orphan execution row is left behind.

## Scope

- `packages/enterprise/src/modules/agent_orchestrator/lib/processes/workflowsAvailability.ts` (new): the single availability check (`workflowExecutor` DI registration), shared by the command and the worker.
- `commands/processes.ts`: guard before the execution row is created.
- `workers/process-execution-starter.ts`: reuse the shared helper; keep its `failBeforeStart` path as a backstop.
- `api/processes/[id]/executions/route.ts`: document the 503 in OpenAPI (the route already maps `CrudHttpError` to JSON).
- Unit tests in `__tests__/process-start-execution.test.ts`.

Detection choice: the worker detects availability via `container.hasRegistration('workflowExecutor')`, which is not equivalent to `isModuleEnabled` from the enabled-modules registry (that one reads the bootstrapped module list, not DI). The command reuses the worker's detection so both layers agree.

## Non-goals

- No change to the worker's failure semantics, the single-agent materialization 503, or other trigger sources (schedule/event callers already catch and log command errors).
- No new i18n keys: reuses `agent_orchestrator.errors.workflowsModuleDisabled`.

## Risks

- Schedule/event triggers now log a 503 instead of creating a failed execution row while workflows is disabled — intended (no orphan rows).

## Progress

PR: #11295

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Fail fast in startExecution

- [x] 1.1 Extract shared workflows availability helper and guard the command with a 503 — 208e048565
- [x] 1.2 Document the 503 on the executions route and add unit tests — ec80f3c81b
