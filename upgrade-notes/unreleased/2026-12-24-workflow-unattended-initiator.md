## Workflow CALL_API and INVOKE_AGENT no longer fall back to the definition author (#13891)

No database migration.

- Error-handler runs inherit the failed instance's `metadata.initiatedBy` when present, otherwise stamp `error-handler:<failedInstanceId>`. Queued handlers refuse a persisted event-labelled parent whose initiator is missing or is not `trigger:<trigger_id>`.
- Process event and schedule starts stamp `process:<executionId>` instead of leaving `initiatedBy` empty.
- `CALL_API` and `INVOKE_AGENT` refuse a missing initiator and treat `trigger:`, `error-handler:`, and `process:` as unattended markers. They no longer borrow `definition.createdBy`.
- Binding or re-enabling a workflow-backed process now requires `workflows.instances.create` and an existing enabled/published workflow in the target organization; modifying `triggers` or `inputDefaults` on an enabled workflow-backed process also requires `workflows.instances.create` in the target organization.
- Action for clients / integrators: do not rely on omitted `metadata.initiatedBy` to execute `CALL_API` or `INVOKE_AGENT` under the workflow creator's roles; pass an authenticated manual initiator or declare an explicit `grantedFeatures` execution grant on the workflow definition.
- Action for operators: audit ungranted workflow definitions invoked by error handlers or process event/schedule triggers and declare least-privilege `grantedFeatures` on them before upgrading, or unattended `CALL_API` / `INVOKE_AGENT` runs will fail closed. Grant `workflows.instances.create` to roles that bind, re-enable, or edit triggers/input defaults on enabled workflow-backed processes.
