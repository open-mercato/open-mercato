---
spec: .ai/specs/2026-04-15-wms-phase-2-inbound-putaway.md
---

## WMS putaway tasks check the assignee

No database migration.

- `POST /api/wms/putaway-tasks`, `POST /api/wms/putaway-tasks/create-from-balance` and `POST /api/wms/putaway-tasks/{id}/assign` now return `400 { "error": "putaway_assignee_not_found" }` when `assignedTo` is not an existing, non-deleted user of the task's tenant. Assigning the task to yourself, or creating it without an assignee, is unaffected.
- API clients or scripts that sent ids that are not users of the task's tenant must send a valid user id instead.
- Tasks that already carry such an assignee are not changed; reassign them to a real user.
