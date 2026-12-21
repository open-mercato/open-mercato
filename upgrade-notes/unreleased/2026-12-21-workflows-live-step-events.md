---
kind: upgrade-note
---

## Workflow run live view: step events, step sub-status and run-log messages

**Database migration (additive).** `yarn db:migrate` adds the nullable `step_instances.sub_status varchar(64)` column. No backfill. Spec: `.ai/specs/2026-12-21-workflows-live-step-events.md`.

- New event `workflows.step.changed` (`clientBroadcast`, ephemeral, `excludeFromTriggers`) is emitted on every step state transition and every reported progress change. Payload: `{ instanceId, stepInstanceId, stepId, status, previousStatus, subStatus, previousSubStatus, branchInstanceId, occurredAt, tenantId, organizationId }`. Existing `workflows.instance.*` events are unchanged. Wildcard *persistent* subscribers (webhooks, workflow triggers) do not receive it, because it is emitted ephemerally.
- New inbound event contract `workflows.step.progress_reported` — emit `{ instanceId, stepId | stepInstanceId, subStatus?, message?, tenantId, organizationId }` from any module (no import of the workflows module needed) with the trusted `{ tenantId, organizationId }` emit scope to report a running step's progress (reports without a matching scope are ignored).
- New endpoint `POST /api/workflows/instances/[id]/step-progress` (feature `workflows.instances.signal`, no ACL change) and DI service `workflowStepProgress` (`{ report }`).
- `EXECUTE_FUNCTION` functions now receive an optional `context.reportProgress({ subStatus?, message? })` when the activity runs against a step attempt. Existing functions are unaffected.
- `GET /api/workflows/instances/[id]/steps` rows gain an optional `subStatus` field. The run log renders an optional `eventData.message` for any workflow event.
- New guided-tour anchors: `workflows.instance.flow-canvas`, `workflows.instance.step-node` (`stepKey`), `workflows.instance.timeline`, `workflows.instance.step-result` (`stepKey`). `workflows.instance.step` is unchanged.
