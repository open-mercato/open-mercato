---
pr: 12993
---

## Workflows: a user task can carry an absolute deadline — new optional `userTaskConfig.deadlineAt` (#7181, #12993)

A `USER_TASK` may now declare `userTaskConfig.deadlineAt`: an ISO date or an ISO datetime with `Z` or
an offset, usually interpolated from the run context (`{{context.dueDate}}`). It is a SIBLING of the
existing duration `deadline`, not a form of it, and the two are mutually exclusive: a step declaring
both is refused on save with `workflows.validation.taskDeadline.bothForms`. `deadlineAt` supersedes the
legacy `slaDuration` exactly as `deadline.duration` does. Every definition that was valid before still
parses and runs unchanged.

**`deadline` stays duration-only, everywhere.** `taskDeadlineSchema` / `TaskDeadline` are unchanged
(`deadline.duration` is a required non-empty `string`, compile-guarded by
`packages/core/src/modules/workflows/data/code-definition-types.typecheck.tsx`), an at-only `deadline` is
refused on save exactly as before, and no stored or served `deadline` ever lacks a `duration`.

**Additive changes only** (`BACKWARD_COMPATIBILITY.md` §2, §7):

- `userTaskConfigSchema` / `UserTaskConfig` gain the optional `deadlineAt?: string`, validated by the new
  `taskDeadlineAtSchema` (a literal must parse; a `{{…}}` template is checked once it resolves at task
  creation). The schemas nesting it — `workflowStepSchema`, `workflowDefinitionDataSchema`, the
  create/update definition schemas and inputs — gain that one optional key, plus the mutual-exclusion
  refinement on the step.
- The definition routes (`GET/POST /api/workflows/definitions`, `GET/PUT /api/workflows/definitions/[id]`,
  `customize`, `reset-to-code`) keep documenting the SAME response schemas
  (`workflowDefinitionResponseSchema` and its list/detail/mutation/reset wrappers), which now merely list
  the optional `deadlineAt`. A client built against the previous OpenAPI parses every response,
  including definitions authored with `deadlineAt`: zod objects strip unknown keys, so an older parser
  simply does not see it. A route-level regression
  (`api/__tests__/definitions.deadline-at-contract.route.test.ts`, and TC-WF-069 over HTTP) authors one
  through POST/PUT and validates GET list, GET by id and the mutation responses against those schemas.
- `TaskDeadlinePersistence` gains `deadlineAt?: string`; `resolveTaskDeadlinePersistence`,
  `readTaskDeadlineDraft`, `resolveTaskDeadlineDuration` and `resolveTaskDeadline` accept it
  (a widened parameter). The Studio inspector's deadline control stays duration-only: it opens empty on a
  `deadlineAt` step and preserves the key on save; typing a duration switches the step to `deadline`.
- `CodeStepDefinition.userTaskConfig` gains `deadline?: { duration: string }` and `deadlineAt?: string`.

**Migration:** none. Code that must honour an absolute deadline reads `userTaskConfig.deadlineAt`
alongside `deadline.duration` / `slaDuration`; code that does not keeps working as it did, and a task
created from a `deadlineAt` step still carries an absolute `dueDate` like any other task.

The deadline validation messages carry i18n keys (`workflows.validation.taskDeadline.*`) and are
localized in the definition API's `details[]` and the Studio Problems / Code view. The English text in
`details[].message` is unchanged when no locale dictionary is available.

A value that only fails at runtime (`dueDate: 'soon'`) keeps its English `errorMessage` for logs and
failure grouping, and additionally carries `errorDetails.i18n = { key, params }` (also on the step's
`errorData.details`). The run detail, mobile overview, step inspector and failure queue render it in
the reader's locale, the instance-advance route answers it localized with the same `details`, and API
clients can do the same from that key. A synchronous sub-workflow failing this way hands the key to its
parent. `ExecutionResult.errorDetails`, `StepExecutionResult.details` and
`TransitionExecutionResult.details` are new and optional. `instance.errorDetails` is now written as `null`, instead of being left untouched, when a failure carries no details, so a message can never
pair with the details of an earlier failure.

The run fails closed on every path that enters the step: the executor's own loop (on start, after an
automated step) and, through the engine's shared `handleTransitionFailure` (#8791), a completed task, an
SLA-breach route, a signal / timer / condition resume and an async resume. An authored error route,
`errorDirective` or `errorHandler` takes the failure first, as for any other step failure; when the run
fails or is parked for attention, `errorDetails.i18n` is written to the instance on every one of those paths.

The two API routes that enter a step outside the executor apply the same contract:

- `POST /api/workflows/instances/[id]/advance`: when the transition advanced into the step and the
  step failed, the run fails, parks, or follows its authored error route / handler step. It is no longer
  left `RUNNING` at a failed step. The response is unchanged when the run fails or parks (400
  `Transition failed` with the localized `reason` and `details`). An authored recovery answers like a
  successful advance (200). A pre-condition or activity refusal still leaves the run where it was.
- `POST /api/workflows/instances/[id]/rerun-step`: a replayed step that fails again goes through the
  failure contract instead of letting the executor take its outgoing route. When the run ends FAILED or
  parked, the 200 response carries `execution: null`.

Both are additive: `TransitionExecutionResult` gains the optional `stepExecutionFailed` flag (set only
when the target step itself failed after the cursor moved), and `lib/workflow-executor.ts` exports
`handleExecutedStepFailure` (previously the private async-resume helper). That helper now also carries
the step's `details`, so the async resume keeps the localizable diagnostic as well.

Every recovery (`handleTransitionFailure`, so the executor loop, manual advance, rerun-step and every
out-of-band resume) now evaluates the error route against the run's latest stored context instead of
the caller's pre-transition snapshot, keeping the caller's user and trigger data. Before, an error route
could write back a value the rejected transition had already overwritten (for example a `SET_VARIABLE`).
