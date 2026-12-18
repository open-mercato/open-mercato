---
spec: .ai/specs/2026-07-15-secure-workflow-user-task-access-and-personal-inbox.md
---

## Checkout demo task assignment

No database migration. New uncustomized checkout demo runs assign Customer Information
to the workflow initiator, using the additive `{{workflow.initiatedBy}}` interpolation
key backed by instance metadata. Existing task authorization remains enforced.

Reassign already-created ownerless tasks through the existing audited task reassignment
action. If the demo definition was customized in the database, set the customer_info
step's `userTaskConfig.assignedTo` to `{{workflow.initiatedBy}}` explicitly, or use the
existing reset-to-code action after reviewing local customizations. No automatic task
or customized-definition rewrite is performed.
