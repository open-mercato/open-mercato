## WMS putaway assignment checks the assignee

No database migration.

- `POST /api/wms/putaway-tasks/{id}/assign` (command `wms.putaway-tasks.assign`) now returns `400 { "error": "putaway_assignee_not_found" }` when `assignedTo` is not an existing, non-deleted user of the task's tenant. Assigning the task to yourself is unaffected.
- API clients or scripts that assigned tasks to ids that are not users of the task's tenant must send a valid user id instead.
- Tasks that already carry such an assignee are not changed; reassign them to a real user.
