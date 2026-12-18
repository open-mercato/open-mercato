# Notify — 2026-12-18-r5-sa4c-order-transition-fence

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-18T09:30:00Z — run started
- Brief: SA4c — fenced order transitions (`expectedStatusEntryId`, `409 order_status_conflict`, durable cancellation event with `503 order_event_not_enqueued` and replay, `transitionId` + `sales_orders.cancellation_transition_id`, `suppressStaffNotification` + `sales_orders.staff_notification_deferred`).
- External skill URLs: none
- Owner decisions: DEC-SA4c-1 = column; DEC-SA4c-2 = separate card SA4d.
- Prerequisites on origin/main `bde665a5ee`: present. Persistent-subscriber audit: all seven persistent.
