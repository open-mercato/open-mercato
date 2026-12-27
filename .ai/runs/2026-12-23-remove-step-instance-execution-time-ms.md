# Execution Plan — Remove `StepInstance.executionTimeMs` Application Usage

## Goal

Remove all application reads, writes, API, OpenAPI, UI, validator, fixture, and data-exit usages of the deprecated `StepInstance.executionTimeMs` (`step_instances.execution_time_ms`) in `@open-mercato/core` (`workflows` module), mark the ORM property `lazy: true` with `earliest-removal=0.13.0` so zero-downtime rolling upgrades from `0.12.0` to `0.13.0` stay safe when the physical `DROP COLUMN` ships, and document the change in `upgrade-notes/unreleased/`.

## Scope

### In Scope
- `packages/core/src/modules/workflows/data/entities.ts`: add `lazy: true` to `StepInstance.executionTimeMs` and update its `@deprecated` JSDoc to `earliest-removal=0.13.0`
- `packages/core/src/modules/workflows/lib/step-handler.ts`: stop writing `stepInstance.executionTimeMs`, remove `toPersistableExecutionTimeMs` and `MAX_PERSISTED_EXECUTION_TIME_MS`, keep computing `executionTimeMs` for the `STEP_EXITED` event payload
- `packages/core/src/modules/workflows/lib/run-execution.ts`: remove `executionTimeMs` from `RunStepInstanceInput` and `stateFromStepInstance` (derive `durationMs` from `enteredAt`/`exitedAt`)
- `packages/core/src/modules/workflows/api/openapi.ts`: remove `executionTimeMs` from `workflowStepInstanceRowSchema`
- `packages/core/src/modules/workflows/api/instances/[id]/steps/route.ts`: strip `executionTimeMs` defensively from serialized step objects and update header/OpenAPI comments
- `packages/core/src/modules/workflows/data/validators.ts`: remove `executionTimeMs` from `createStepInstanceSchema`
- `packages/core/src/modules/workflows/components/run/RunStepInspector.tsx`: stop passing `execution.executionTimeMs` to `formatRunDuration`
- `packages/core/src/modules/workflows/data-exit.ts`: remove `'execution_time_ms'` from `workflows:step_instance` `allowFields`
- `packages/core/src/helpers/integration/workflowsFixtures.ts`: remove `executionTimeMs` from `StepInstanceSnapshot`
- `packages/core/src/modules/workflows/AGENTS.md` and `packages/core/src/modules/workflows/lib/metrics/definition-metrics.ts`: update outdated comments referencing `StepInstance.executionTimeMs`
- `upgrade-notes/unreleased/2026-12-23-workflows-remove-step-instance-execution-time-ms.md`: add upgrade-note fragment per `UPGRADE_NOTES.md`
- Unit tests under `packages/core/src/modules/workflows/**` (including a MikroORM offline schema/select test verifying `lazy: true` excludes `execution_time_ms` from default `SELECT`s without snapshot drift)

### Non-Goals
- Do NOT add a `DROP COLUMN step_instances.execution_time_ms` migration (deferred to `0.13.0`)
- Do NOT remove `STEP_EXITED` `eventData.executionTimeMs` (`step-handler.ts`, `event-logger.ts`)
- Do NOT touch activity/compensation/worker timing fields (`activity-executor.ts`, `activity-worker-handler.ts`, `compensation-handler.ts`, `workflow-activities.worker.ts`)
- Do NOT touch `packages/core/src/modules/business_rules/` or any unrelated `@deprecated` removals
- Do NOT break `formatRunDuration`'s 3-argument signature (still used by `backend/instances/[id]/page.tsx`)

## Implementation Plan

### Phase 1: Entity & Engine Changes
- **1.1** Update `StepInstance.executionTimeMs` in `packages/core/src/modules/workflows/data/entities.ts` to `lazy: true` with updated `@deprecated` JSDoc (`earliest-removal=0.13.0`), and add an offline MikroORM test verifying default `SELECT` omits `execution_time_ms` while schema metadata stays aligned with `.snapshot-open-mercato.json`.
- **1.2** Stop writing `stepInstance.executionTimeMs` and remove `toPersistableExecutionTimeMs` / `MAX_PERSISTED_EXECUTION_TIME_MS` in `lib/step-handler.ts` (preserving `STEP_EXITED` `eventData.executionTimeMs`); remove `executionTimeMs` from `lib/run-execution.ts` and update `step-handler.test.ts` and `run-execution.test.ts`.

### Phase 2: API, UI, Validator, Data-Exit, Docs & Upgrade Note
- **2.1** Remove `executionTimeMs` from `api/openapi.ts`, `api/instances/[id]/steps/route.ts`, `data/validators.ts`, `components/run/RunStepInspector.tsx`, `data-exit.ts`, and `helpers/integration/workflowsFixtures.ts`, and update their unit tests (`instanceSteps.route.test.ts`, `validators.test.ts`, `runStepInspector.test.tsx`, `data-exit.test.ts`).
- **2.2** Update `packages/core/src/modules/workflows/AGENTS.md` and `lib/metrics/definition-metrics.ts` comments, and add the upgrade-note fragment in `upgrade-notes/unreleased/`.

### Phase 3: Validation & Review
- **3.1** Run `node scripts/check-deprecations.mts`, `node scripts/check-upgrade-notes-fragments.mjs`, scoped Jest tests, and validation commands.
- **3.2** Finalize PR metadata/labels, run `om-auto-review-pr --autofix`, post summary comment, and mark PR ready.

## Risks

- MikroORM `lazy: true` on a scalar property must not trigger unexpected schema/snapshot diff or break `StepInstance` hydration/serialization (`{ ...step }`). Verified with an offline MikroORM schema/SQL test and explicit destructuring in the steps route.
- Downstream consumers reading `StepInstance.executionTimeMs` from `GET /api/workflows/instances/[id]/steps` or GDPR data-exit will no longer see the field; mitigated by prior deprecation in `0.10.0` (`earliest-removal=0.11.0`) and explicit upgrade note in `upgrade-notes/unreleased/`.

## Progress

PR: #14140

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Entity & Engine Changes

- [x] 1.1 Mark StepInstance.executionTimeMs lazy and verify MikroORM select/snapshot parity — b58b8735ce3
- [x] 1.2 Remove StepInstance.executionTimeMs from step-handler and run-execution — 294fe1d8a44

### Phase 2: API, UI, Validator, Data-Exit, Docs & Upgrade Note

- [x] 2.1 Remove executionTimeMs from API, OpenAPI, validator, UI, data-exit, and fixtures — 3990b2c3f1e
- [x] 2.2 Update workflows docs/comments and add upgrade-notes fragment — ecf208087f0

### Phase 3: Validation & Review

- [x] 3.1 Run deprecation check, upgrade-notes check, and validation gate — verified
- [x] Post-review test: verify MikroORM INSERT and UPDATE SQL omit `execution_time_ms` — 6e2ccf22cd1
- [x] 3.2 Finalize PR labels, run om-auto-review-pr, and mark ready — complete
- [x] 3.3 Address PR #14140 review blocker: mark `executionTimeMs` deprecated (`earliest-removal=0.13.0`) on `GET /api/workflows/instances/[id]/steps`, `workflowStepInstanceRowSchema`, `createStepInstanceSchema`, and `StepInstanceSnapshot`, preserving an in-memory `exitedAt - enteredAt` response bridge in `0.12.0` without querying `step_instances.execution_time_ms`
