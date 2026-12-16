---
pr: 12891
---

## Payment gateway webhook claims commit with the status update (#12891)

No database migration.

- `processPaymentGatewayWebhookJob` (sync route and the `payment-gateways-webhook` worker) and the `gateway-stripe` webhook worker no longer write the `gateway_webhook_events` claim in a separate commit before the status update. The claim is staged inside the `syncTransactionStatus` transaction, after the transaction row lock, so it commits or rolls back together with the status change. A process that dies between the two steps (SIGKILL, OOM, a restart during a deploy) no longer leaves a claim without its effect, and the queue redelivery or the provider's retry of the same event is applied instead of being skipped as a duplicate.
- Additive: `PaymentGatewayService.syncTransactionStatus` accepts an optional `webhookEvent.claimProviderKey`. When set, the delivery is recorded under that provider key in the same transaction, and an already recorded delivery is skipped. The method now resolves to `{ duplicate: boolean }` (`PaymentGatewayStatusSyncResult`) instead of `void`; callers that ignore the result are unaffected, but a custom implementation or test double of `PaymentGatewayService` typed with a `void`-returning `syncTransactionStatus` must return `{ duplicate: false }` to typecheck. Only a unique violation of `gateway_webhook_events_idempotency_unique` is reported as a duplicate; any other failure rolls back and is rethrown.
- `claimWebhookProcessing` and `releaseWebhookClaim` (`@open-mercato/core/modules/payment_gateways/lib/webhook-utils`) stay exported and unchanged for custom processors. Custom webhook processors that claim before calling `syncTransactionStatus` keep the old gap; pass `claimProviderKey` instead to close it.
- Duplicates of one event now wait for the transaction row lock instead of being skipped before it, and a duplicate is logged after "Payment gateway webhook received". A delivery that never reaches the status update is no longer recorded: an event for which no adapter is registered (a redelivery after the adapter is registered is then processed), and a Stripe event that maps to no status (`unknown`; its redeliveries are logged as processed again instead of "Duplicate Stripe webhook skipped", with no state change).
- A failure after the status commit (for example while writing the integration log) no longer releases the claim, so the retry is skipped as a duplicate. The status is already applied, so the outcome matches the old retry, which found no transition to apply.
- Claims orphaned by a crash before this fix stay in `gateway_webhook_events` and still block their event key. Recover such a transaction with `POST /api/payment_gateways/status` or the `payment-gateways:status-poller` worker.
- Rollback: revert the change; no data changes.
