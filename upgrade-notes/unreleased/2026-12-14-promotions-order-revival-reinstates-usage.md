---
pr: 12564
spec: .ai/specs/SPEC-055-2026-02-23-promotions-module.md
---

## Promotions: reviving a cancelled order reinstates its usage, and a revival no limit can back is cancelled again (#12564)

No database migration.

- **Behaviour change.** Two new persistent subscribers, `promotions:order-confirmed-usage-reinstate` (`sales.order.confirmed`) and `promotions:order-revived-usage-reinstate` (`sales.order.revived`), count an order's reverted promotion usage (`PromotionUsage`) and code usage (`CodeUsage`, `Code.used`, `GeneratedCode.active`) again whenever the order leaves a cancelled status, to any live status, and when the undo of a delete restores it. This completes the cancel/delete revert shipped with `2026-12-12-promotions-order-cancel-reverts-usage`.
- **Automatic re-cancel.** When reinstating would exceed a promotion's `max_budget`, a single-use or capped code's global limit, or reuse a generated voucher another order has claimed, the order is cancelled again by a system actor through `sales.orders.update` (audit reason `promotions:order-confirmed-usage-reinstate:refuse:<orderId>`). This also applies to usage registered over `POST /api/promotions/usage/register` and `POST /api/promotions/codes/use`. If `sales` refuses the cancel (any `409`: held payments, shipments, an active recurring schedule), the order stays live with a discount that no usage backs.
- **New notification type `promotions.usage.reinstate_blocked`** (in-app, warning). Users holding `promotions.usage.manage` in the order's organization are told whether the order was returned to cancelled or stays live. The type id is frozen once released. One notification per order: a later outcome replaces an earlier one that is still unread or read (group key `promotions.usage.reinstate_blocked:<orderId>`).
- **Events (additive).** `promotions.code.exhausted` is emitted for the first time, with `{ organizationId, tenantId, codeId, codeName, orderId, generatedCodeId, reason }` and `reason` `generated_code_claimed` or `code_cap_exceeded`; route on `reason`. `promotions.promotion.budget_exhausted` gains `origin: 'register' | 'reinstate'`; treat a missing `origin` as `register`. `promotions.usage.registered` also fires when a reinstatement counts a row again.
- **Service methods (additive, in-process only).** `PromotionUsageService.reinstateUsage(em, { orderId }, scope, options?)` and `PromotionCodeService.reinstateCodeUse(em, { orderId }, scope, options?)` return `{ ok, reinstatedCount, blockedCount }`. New types `ReinstateCodeUseInput`, `ReinstateCodeUseResult` and `CodeExhaustedPayload` in `promotions/lib/types`. No HTTP route, no command and no facade method.
- Run `yarn generate` after upgrading so the new subscribers and the notification type are registered. Release rule: ship this together with the cancel/delete revert; do not release one without the other.
