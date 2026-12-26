---
kind: compatibility-record
---

## Workflow task responses and schedule validation (2026-12-26)

Portal task responses keep the nullable fields of the task row. Internal values are redacted. A successful completion can confirm the authenticated customer's own ID. Existing workflow schemas retain their read behavior, including extension fields in draft graphs. New write validators enforce serialized byte budgets. Schedule duration parsing remains available independently of next-run date bounds.

See the [migration and helper mapping](../../.ai/specs/2026-12-26-workflow-and-schedule-compatibility.md#migration--backward-compatibility) for #14415.
