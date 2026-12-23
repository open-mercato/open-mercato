---
pr: 14140
---

## Workflows removes `StepInstance.executionTimeMs` application usage; `DROP COLUMN` scheduled for `0.13.0` (#14140)

No database migration in `0.12.0`.

`StepInstance.executionTimeMs` (`step_instances.execution_time_ms`) was deprecated in `0.10.0` because its Postgres `integer` column could not hold durations of 2^31 ms (~24.86 days) or longer and was never populated on `FAILED` paths.

- **Stopped reading, writing, and exposing `StepInstance.executionTimeMs` in `0.12.0`:**
  - `exitStep` no longer writes `stepInstance.executionTimeMs`; the internal helpers `toPersistableExecutionTimeMs` and `MAX_PERSISTED_EXECUTION_TIME_MS` have been removed from `packages/core/src/modules/workflows/lib/step-handler.ts`.
  - `GET /api/workflows/instances/[id]/steps`, its OpenAPI schema (`workflowStepInstanceRowSchema`), `createStepInstanceSchema` / `updateStepInstanceSchema`, `RunStepInspector`, `deriveRunExecution`, and the GDPR data-exit declaration for `workflows:step_instance` no longer read or expose `executionTimeMs` / `execution_time_ms`.
- **Zero-downtime rolling upgrade preparation (`0.12.0 → 0.13.0`):** `StepInstance.executionTimeMs` remains mapped on the MikroORM entity with `lazy: true` and `earliest-removal=0.13.0` so default `SELECT` queries omit `execution_time_ms` while keeping the schema snapshot unchanged. The physical `DROP COLUMN step_instances.execution_time_ms` migration is scheduled for `0.13.0`.
- **Unchanged timing surfaces:** `STEP_EXITED` workflow event payloads (`eventData.executionTimeMs`), activity/compensation/worker timing fields, and `business_rules` execution timing are unaffected.
- **Action for downstream consumers:** derive step duration from `exitedAt - enteredAt`, or read `eventData.executionTimeMs` from the `STEP_EXITED` workflow event. Do not rely on `step_instances.execution_time_ms` in custom SQL or API clients before upgrading to `0.13.0`.
