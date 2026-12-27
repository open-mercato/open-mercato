---
pr: 14415
spec: .ai/specs/2026-12-26-workflow-and-schedule-compatibility.md
---

## Workflow task redaction and write validation (#14415)

No separate database migration is needed for these API changes.

- Portal clients should refresh cached task rows and use detail `canComplete` to enable completion. Internal history, roles, links and host completion fields remain present as null. Only the assignee's own completion receipt can include their ID in `completedBy`.
- Existing drafts stay readable. Export oversized drafts before editing. Reduce the draft definition to 1 MiB and additional `metadata.editor` fields to 64 KiB of compact UTF-8 JSON. Samples, annotations and fixtures have separate limits. A rejected write leaves the prior record intact.
- For writes use `workflowMetadataWriteSchema`, `createWorkflowDefinitionWriteSchema`, `updateWorkflowDefinitionWriteSchema`, `workflowDefinitionDraftDataWriteSchema` and `upsertWorkflowDefinitionDraftWriteSchema`. Existing read and import validators remain available.
- Schedule writers should use `isValidBoundedScheduleInterval` or `parseBoundedScheduleInterval` from `@open-mercato/shared/lib/schedule/interval`. The original helpers only parse durations and check format and minimum duration. Correct schedules that would produce an invalid next date before enabling them. Long representable intervals such as `4000d` still work.

The [compatibility spec](../../.ai/specs/2026-12-26-workflow-and-schedule-compatibility.md#migration--backward-compatibility) maps each legacy helper to its write validator. Deprecated write usage remains supported for at least one minor release, with no removal before 0.14.0.
