---
pr: 14140
---

## Workflows removes `StepInstance.executionTimeMs` application usage; `DROP COLUMN` scheduled for `0.13.0` (#14140)

No database migration in `0.12.0`.

`StepInstance.executionTimeMs` (`step_instances.execution_time_ms`) was deprecated in `0.10.0` because its Postgres `integer` column could not hold durations of 2^31 ms (~24.86 days) or longer and was never populated on `FAILED` paths.

- **Stopped reading and writing `step_instances.execution_time_ms` in `0.12.0`:**
  - `exitStep` no longer writes `stepInstance.executionTimeMs`; the internal helpers `toPersistableExecutionTimeMs` and `MAX_PERSISTED_EXECUTION_TIME_MS` have been removed from `packages/core/src/modules/workflows/lib/step-handler.ts`.
  - `RunStepInspector`, `deriveRunExecution`, and the GDPR data-exit declaration for `workflows:step_instance` no longer read or export `executionTimeMs` / `execution_time_ms`.
- **Deprecated API & validator compatibility bridge (`earliest-removal=0.13.0`):**
  - `GET /api/workflows/instances/[id]/steps` (`workflowStepInstanceRowSchema`) now marks `executionTimeMs` as `@deprecated` (`earliest-removal=0.13.0`) and preserves a compatible response bridge in `0.12.0` derived in-memory from `exitedAt - enteredAt` for `COMPLETED` steps (`null` otherwise), without querying `step_instances.execution_time_ms`.
  - `createStepInstanceSchema` / `updateStepInstanceSchema` retain optional/nullable `executionTimeMs` as a `@deprecated` bridge (`earliest-removal=0.13.0`).
- **Zero-downtime rolling upgrade preparation (`0.12.0 → 0.13.0`):** `StepInstance.executionTimeMs` remains mapped on the MikroORM entity with `lazy: true` and `earliest-removal=0.13.0` so default `SELECT` queries omit `execution_time_ms` while keeping the schema snapshot unchanged. Both the deprecated API/validator `executionTimeMs` bridge and the physical `DROP COLUMN step_instances.execution_time_ms` migration are scheduled for `0.13.0`.
- **Unchanged timing surfaces:** `STEP_EXITED` workflow event payloads (`eventData.executionTimeMs`), activity/compensation/worker timing fields, and `business_rules` execution timing are unaffected.
- **Action for downstream consumers:** migrate API clients and callers off `executionTimeMs` to derive step duration from `exitedAt - enteredAt`, or read `eventData.executionTimeMs` from the `STEP_EXITED` workflow event. Do not rely on `step_instances.execution_time_ms` in custom SQL or `executionTimeMs` on `/api/workflows/instances/[id]/steps` before upgrading to `0.13.0`.
