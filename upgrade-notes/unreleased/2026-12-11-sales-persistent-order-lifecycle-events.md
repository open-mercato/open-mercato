---
pr: 12307
spec: SPEC-055-2026-02-23-promotions-module
---

## Sales order lifecycle events are persistent and fire on every status path (#12307)

`sales.order.confirmed`, `sales.order.cancelled`, `sales.order.deleted` and the new `sales.order.revived` are now emitted with `persistent: true`, and the order's `tenantId`/`organizationId` travel as trusted emit options (`ctx.tenantId`/`ctx.organizationId` in subscribers) besides the payload.

What changes for subscribers:

- **Delivery moves to the events worker.** Under single-delivery (`OM_EVENTS_SINGLE_DELIVERY`, default on) persistent subscribers of these ids run in the events worker and are retried when they throw. `sales` enqueues the events after the transaction commits and before the command returns, in order (`revived` before `confirmed`). An enqueue failure is logged and reported to telemetry but does not fail the request, and nothing re-enqueues it. They no longer run inline in the request that changed the order. An install without a running events worker delays them until a worker drains the queue. Every persistent subscriber of these ids must be idempotent and should re-read the order's current status rather than trust the event (a late or retried `cancelled` can arrive after the order was revived).
- **`sales.order.deleted` is now emitted** after `sales.orders.delete` commits (`{ id, orderId, orderNumber, tenantId, organizationId }`). It was declared before but never emitted.
- **`confirmed`/`cancelled` fire on more paths:** the undo of `sales.orders.update`, `sales.orders.delete`, order line upsert/delete/bulk upsert and order adjustment upsert/delete, and a payment or shipment create/update that changes the order status through `documentStatusEntryId`. The undo of a delete emits the restored status (`previousStatus: null`).
- **New `sales.order.revived`** (lifecycle category) fires whenever an order leaves a cancelled status (`canceled` or `cancelled`) for any other status, through a status change or an undo. Payload `{ id, orderId, orderNumber, tenantId, organizationId, previousStatus, status }`. A revival straight to `confirmed` emits `revived` and then `confirmed`; the undo of a delete never emits `revived`.
- **Tenant webhooks, workflow event triggers, business-rule triggers and agent-orchestrator process triggers** bound to these ids now fire where they did not before (undo, delete, payment/shipment status changes, revivals).
- **wms** skips a `sales.order.cancelled` delivery when the order exists and is no longer cancelled, so a stale or retried cancellation no longer releases a revived order's stock. A deleted order still releases.

New shared helper: `isCancelledOrderStatus` is exported from `@open-mercato/shared/lib/sales/orderStatus`, so other modules can test both spellings without importing `sales`. `@open-mercato/core/modules/sales/lib/orderCancellationGuard` keeps re-exporting it.

**What to change:** make persistent subscribers of these four ids idempotent and state-based, and run an events worker (`AUTO_SPAWN_WORKERS` or a separate worker process) wherever these subscribers must run promptly.
