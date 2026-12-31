## Sales payment and shipment order-status writes require `sales.orders.manage` (#14656)

No database migration.

- `sales.payments.create` (`POST /api/sales/payments`), `sales.payments.update` (`PUT /api/sales/payments`), `sales.shipments.create` (`POST /api/sales/shipments`), and `sales.shipments.update` (`PUT /api/sales/shipments`) now require the `sales.orders.manage` feature in the target order's tenant and organization scope whenever a request supplies `documentStatusEntryId` or `lineStatusEntryId`.
- Requests from users or API keys holding only `sales.payments.manage` or `sales.shipments.manage` without `sales.orders.manage` now receive HTTP `403 Forbidden` before any payment, shipment, order, or order-line write occurs.
- Payment and shipment requests that omit both `documentStatusEntryId` and `lineStatusEntryId` continue to work with only `sales.payments.manage` or `sales.shipments.manage`.
- `PaymentDialog` and `ShipmentDialog` now hide the **Status changes** section (`documentStatusEntryId` / `lineStatusEntryId`) and skip loading order/line status options when the current user lacks `sales.orders.manage`.
- Compatibility: route URLs, HTTP methods, request fields, and feature IDs are unchanged. Custom roles or integrations that intentionally update order or order-line statuses through payment or shipment endpoints must be granted `sales.orders.manage` (or omit `documentStatusEntryId` and `lineStatusEntryId`).
