---
kind: compatibility-record
---

## Internal CRM Calendar activities (#10405)

The Customers migration makes `customer_interactions.entity_id` nullable. Linked activities keep their CRM identifiers. Internal activities can be created without a parent, and the exported `CustomerInteraction.entity` relation can be null.

The interaction create result and the `customers.interaction.completed`, `customers.interaction.canceled`, and `customers.interaction.reverted` events retain the `entityId` key. Consumers must handle a null value before following the CRM link. The interaction ID remains available for unlinked activities.

Deploy null-aware application and worker instances before enabling unlinked activities. Rollback requires relinking or exporting and removing every unlinked row before restoring the required constraint. See the [migration specification](../../.ai/specs/2026-11-22-internal-crm-activities.md).
