---
pr: 11237
spec: .ai/specs/2026-11-20-workflow-event-emission-scope.md
---

## Workflow example event IDs (#11237)

Shipped demos use `workflows.example.*` IDs. The migration updates up to four
matching activities in version 1 of `sales_pipeline_v1`, including seeds that
stored their event ID under `config.eventType`. It recognizes the shipped name,
Sales category, shopping-cart icon and original tags on rows with no recorded
creator or code owner. An older import with the same identifying data can also
match because those releases recorded no seed marker.

For saved copies, other versions, renamed or retagged seeds, and older
database-backed Simple Approval workflows, set `config.eventName` on each
affected `EMIT_EVENT` activity using the table below and publish the revised
definition. Let in-flight demo runs that depend on the old IDs finish before
upgrading. Rolling back the migration leaves the rewritten event names in place.

| Previous demo ID | Replacement |
| --- | --- |
| `approval.completed` | `workflows.example.approval_completed` |
| `approval.requested` | `workflows.example.approval_requested` |
| `checkout.started` | `workflows.example.checkout_started` |
| `fulfillment.ready` | `workflows.example.fulfillment_ready` |
| `order.approved` | `workflows.example.order_approved` |
| `order.created` | `workflows.example.order_created` |
| `oze.install.failed` | `workflows.example.oze_install_failed` |
| `oze.quote.sent` | `workflows.example.oze_quote_sent` |
| `sales.pipeline.completed` | `workflows.example.sales_pipeline_completed` |

If a webhook or workflow trigger uses one of the previous demo IDs, declare a
dedicated workflow-emittable event in the owning module and update the activity
and subscription together. The example events are excluded from triggers and
outbound webhooks. The three `sales.order.approval.*` IDs retain their names and
are now declared by Sales.
