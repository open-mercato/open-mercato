## Payment gateway refunds cannot exceed the captured amount

Refunds now reserve against a `gateway_transactions.refunded_amount` ledger, the same way captures reserve against `captured_amount`.

- **Operators:** apply the `payment_gateways` migration that adds `refunded_amount`. Existing fully refunded rows are backfilled from succeeded refund operations, or from the captured amount (authorized amount when the captured ledger is still empty) when the status is `refunded`.
- **Clients:** `POST /api/payment_gateways/refund` returns `409` with `payment_refund_ceiling_exceeded` when the requested amount would push the refunded-to-date total past the captured amount. Concurrent refunds that lose the reservation race return `payment_refund_reservation_conflict`.
- **Rollback:** dropping `refunded_amount` restores the previous unbounded refund path.
