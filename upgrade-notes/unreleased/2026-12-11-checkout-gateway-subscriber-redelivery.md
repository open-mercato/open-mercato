---
pr: 12311
spec: .ai/specs/2026-03-19-checkout-simple-checkout.md
---

## Checkout gateway payment subscribers redeliver on a real failure (#12311)

No database migration.

- The persistent `payment_gateways.payment.{authorized,captured,cancelled,failed}` subscribers of `checkout` no longer acknowledge a failed `checkout.transaction.updateStatus` that a retry can fix (a non-HTTP error, a `5xx`, a lock or connection timeout, a `409` whose current status is not terminal). They report it and rethrow, so the event bus redelivers the event. `updateStatus` stays idempotent under redelivery.
- New telemetry codes for those rethrown failures: `checkout.gateway_payment_authorized_update_status_failed`, `checkout.gateway_payment_captured_update_status_failed`, `checkout.gateway_payment_cancelled_update_status_failed`, `checkout.gateway_payment_failed_update_status_failed`. Point alerts that watched only `checkout.gateway_status_sync_failed` at these codes as well.
- `checkout.gateway_status_sync_failed` and `reportGatewayStatusSyncFailure` (`@open-mercato/checkout/modules/checkout/lib/gateway-status-sync`) are unchanged and still cover the refusals that are acknowledged: every `404` and every `409` whose current status is terminal. Same-status and unpaid-to-unpaid refusals stay at debug level; a terminal status that contradicts the gateway outcome is reported as an error.
- Additive: the "Transaction not found" `404` of `checkout.transaction.updateStatus` now carries `code: 'checkout_transaction_not_found'` in its error body; the `error` message is unchanged.
- Rollback: revert the PR; no data changes.
