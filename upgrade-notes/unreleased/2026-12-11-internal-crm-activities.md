---
pr: 10405
spec: .ai/specs/2026-11-22-internal-crm-activities.md
---

## Internal CRM Calendar activities (#10405)

Non-email activities can now exist without a primary CRM record. Check
`CustomerInteraction.entity` and `entityId` in interaction lifecycle payloads
before dereferencing a CRM parent. Unlinked rows report null, and linked rows
continue to return their existing CRM identifier.

Apply the Customers migration and upgrade all application and worker instances
before creating unlinked activities. To roll back the migration, first link or
export and remove every row with a null `entity_id`. The rollback refuses to
restore the required constraint while any unlinked row remains.
