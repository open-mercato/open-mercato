---
pr: 13313
spec: 2026-08-14-ecommerce-suite-roadmap
---

## Undoing an order's create or quote conversion emits `sales.order.deleted`; redoing the create emits `sales.order.revived` (#13313)

The audit-log undo of `sales.orders.create` and of `sales.quotes.convert_to_order` now behaves like `sales.orders.delete` for the order-lifecycle subscribers, and the redo of an undone create behaves like the undo of a delete (roadmap ADR-6, availability contract §4.4).

What changes:

- **`sales.order.deleted` also fires after the undo of `sales.orders.create` and of `sales.quotes.convert_to_order`**, once, after the undo commits and only when the undo removed the order. Same payload (`{ id, orderId, orderNumber, tenantId, organizationId }`) and options (`persistent: true`, trusted tenant and organization) as the delete. A failed enqueue is logged and reported, never rethrown.
- **The redo of an undone create emits `sales.order.revived`** for a live status, followed by `sales.order.confirmed` for a confirmed order, or only `sales.order.cancelled` for a cancelled one. That is what the undo of a delete emits. The redo no longer sends the staff "New sales order" notification and no longer emits `sales.order.created` a second time (#13308). A redo of a log entry written before the creation snapshot existed still runs as a fresh create.
- **A quote conversion emits the lifecycle event of the order's initial status** after it commits, as `sales.orders.create` does: `sales.order.confirmed` for a confirmed order, `sales.order.cancelled` for a cancelled one, nothing for a draft (#13306). Inside a caller's transaction (quote acceptance) it is emitted after that transaction commits. The redo of a conversion runs the conversion again and emits the same.
- **The undo of a create or conversion removes the child rows a delete removes**: shipments and shipment items, payments and allocations, document addresses, notes and tag assignments (#13307). Like the delete, the create undo leaves `custom_field_values` rows of the order in place; the convert undo keeps removing them as before. The create undo also removes the order, its lines and adjustments (and any other removed rows) from the query index.

For the existing release lifecycle subscribers: with the `wms_integration_sales_order_inventory` toggle on, an undo of "Create sales order" or "Convert quote to order" releases the order's `order` stock holds, linked customer-group credit and promotion/code usage, and the redo holds and reinstates them again. A confirmed conversion now gets its stock hold, credit and usage. Tenant webhooks, workflow event triggers, business-rule triggers and agent-orchestrator process triggers bound to `sales.order.deleted`, `.revived` or `.confirmed` fire on these paths too.

No new event id, payload field, route, migration or DI key. This release repair retains the existing cancellation event payload; it does not introduce the separate main-only fenced-transition state or its schema. It does not import the payment-operation-key feature or add a public creation-key retirement command.

**What to change:** nothing for subscribers that are already state-based and idempotent (the requirement since #12307). A subscriber that treated `sales.order.deleted` as "staff deleted the order" should not assume that any more: the order may come back with the same id through a redo, followed by `sales.order.revived`.
