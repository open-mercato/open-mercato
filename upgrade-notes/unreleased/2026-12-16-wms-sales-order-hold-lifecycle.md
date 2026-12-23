---
pr: 12775
spec: .ai/specs/2026-08-14-availability-contract.md
---

## Sales order stock holds follow delete, revival and undo (`wms_sales`)

These changes apply to tenants with the `wms_integration_sales_order_inventory` feature toggle on. Tenants with the toggle off see no change.

- Deleting a sales order releases its active `order` stock reservations with reason `sales.order.deleted`. A `sales.order.deleted` delivered after the undo of the delete restored the order releases nothing.
- A cancelled order that is revived to any live status (for example On hold) holds again the stock it held before its cancel. This also applies to an order restored by the undo of its delete. When stock is short, it holds what is available and staff get the existing `wms.inventory.reservation_shortfall` notification; the order stays live. Stock that arrives later tops up only `confirmed` orders; for other statuses staff re-run the reservation from the order page. An order that held no stock before (for example a draft), or whose holds staff released by hand, gets no hold.
- The undo of a delete that restores an order to a live status other than `confirmed` is held again only once `sales` emits `sales.order.revived` for that restore (open PR #12644). Until then staff can re-run the reservation from the order page.
- The four order-hold handlers (`sales.order.confirmed`, `sales.order.cancelled`, `sales.order.deleted`, `sales.order.revived`), the stock-increase re-evaluation and `wms.sales-order.re-run-reservation` now serialize per order on a Postgres advisory lock. While a handler runs it holds one extra pooled connection for the lock transaction next to the reserve or release command's own. The events worker defaults to concurrency 1 (`WORKERS_EVENTS_CONCURRENCY`); if you raise it, size the database pool for two connections per concurrent handler.
- Two new persistent subscribers: `wms:sales-order-deleted-release` on `sales.order.deleted` and `wms:sales-order-revived-rehold` on `sales.order.revived`. Regenerate after the upgrade (`yarn generate`).

No migration, route, ACL feature or UI change.
