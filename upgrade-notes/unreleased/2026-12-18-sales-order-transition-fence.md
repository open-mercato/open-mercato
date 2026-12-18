---
pr: 13101
spec: .ai/specs/2026-03-19-checkout-simple-checkout.md
---

## Sales: opt-in order transition fence, durable cancellation event and deferred staff notification (#13101)

**Additive.** Checkout (Release 5 steps CH4, CH5a and CH5b) will send the new inputs; nothing sends them yet.

- **`expectedStatusEntryId` on `sales.orders.update` and `PUT /api/sales/orders`.** Optional. It is compared by status value with the status read under the order row lock, before any guard, `beforeTransactionalWrite` or write. A mismatch answers `409 { error, code: "order_status_conflict", currentStatus, currentStatusEntryId }` and writes, emits, notifies and logs nothing. On its own it is not an edit (`400 update_payload_empty`); quotes refuse it (`400`). These answers reach only callers that send it. Without it nothing changes.
- **Fenced cancels are enqueue-only.** A fenced cancel that transitions emits `sales.order.cancelled` with `persistent: true, deliverInline: false` after its commit and answers only once the queue accepted it; a refused enqueue answers `503 { error, code: "order_event_not_enqueued" }` with the status committed (and no audit entry for that call). A fenced cancel that finds the order already cancelled enqueues `sales.order.cancelled` again (same `transitionId`, `previousStatus` = the expected status), then answers `409`, or `503` when the queue refuses. Only persistent subscribers see these emits; every shipped `sales.order.cancelled` subscriber is persistent. Unfenced cancels keep the default emit.
- **`transitionId` on every `sales.order.cancelled`** (additive payload field), minted in the status-writing transaction on every path that cancels an order: `sales.orders.update`, a create as cancelled, the undo restore, and the `documentStatusEntryId` writes of payments and shipments. A later cancel of a revived order gets a new id; a replay reuses the stored one. Subscribers that act once per cancellation can deduplicate on `(orderId, transitionId)`.
- **`suppressStaffNotification` on `sales.orders.create` and `POST /api/sales/orders`** (orders only, create only). A suppressed order not created as `confirmed` skips the `sales.order.created` staff notification and records it as owed; the first transition into `confirmed`, on any path, sends it once. An order created as `confirmed` is notified at create. The `sales.order.created` CRUD event is unchanged.
- **Schema (additive):** `sales_orders.cancellation_transition_id` (uuid, null) and `sales_orders.staff_notification_deferred` (boolean, not null, default `false`). No backfill: orders cancelled before the upgrade have no `transitionId`, and their replay carries none.
