## Workflow CALL_API and INVOKE_AGENT no longer fall back to the definition author (#13891)

No database migration.

- Error-handler runs inherit the failed instance's `metadata.initiatedBy` when present, otherwise stamp `error-handler:<failedInstanceId>`. Queued handlers refuse a persisted event-labelled parent whose initiator is missing or is not `trigger:<trigger_id>`.
- Process event and schedule starts stamp `process:<executionId>` instead of leaving `initiatedBy` empty.
- `CALL_API` and `INVOKE_AGENT` refuse a missing initiator and treat `trigger:`, `error-handler:`, and `process:` as unattended markers. They no longer borrow `definition.createdBy`.
- Binding a process to a workflow now requires `workflows.instances.create` and an existing workflow in the caller's organization.
- Action for operators: ungranted workflows that relied on the author fallback for unattended `CALL_API` / `INVOKE_AGENT` must declare an execution grant, or the run will fail closed.
