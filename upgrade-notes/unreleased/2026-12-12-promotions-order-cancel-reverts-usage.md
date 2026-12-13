## Promotions: cancelling or deleting an order reverts its promotion and code usage

**Behaviour change (additive).** Two persistent subscribers in `promotions` now follow the `sales` order lifecycle (SPEC-055 §Order Lifecycle Usage Subscribers, Release 5 step PR1b):

- `promotions:order-cancelled-usage-revert` on `sales.order.cancelled` and `promotions:order-deleted-usage-revert` on `sales.order.deleted` revert the order's `PromotionUsage` rows (`reverted_at` set, budget freed) and its `CodeUsage` rows (`Code.used` decremented, a code exhausted by the use reactivated, a generated voucher reactivated). Rows are never deleted.
- **API integrators:** usage registered through `POST /api/promotions/usage/register` and codes used through `POST /api/promotions/codes/use` with an `orderId` are now reverted automatically when that order is cancelled or deleted. A per-customer-limited code becomes usable again by the same customer. Pass the real sales order id as `orderId`; usage keyed by another id is never matched.
- A cancel event reverts only when the order is cancelled at delivery time (`canceled` or `cancelled`); a delete event only when the order row is gone. Stale and redelivered events are no-ops.
- Not yet: reviving a cancelled order does not reinstate its usage until the reinstate step (PR1c) lands; it must ship in the same release.
- **Service signatures (additive):** `PromotionUsageService.revertUsage(em, input, scope, options?)` and `PromotionCodeService.revertCodeUse(em, input, scope, options?)` accept an optional `{ postCommit }` collector (`createPostCommitEffects` in `promotions/lib/post-commit-effects`) that defers their cache invalidations and events until the caller's transaction commits. `revertUsage` now row-locks the rows it reverts. Existing callers need no change.

No migration, no new event ids, no ACL changes.
