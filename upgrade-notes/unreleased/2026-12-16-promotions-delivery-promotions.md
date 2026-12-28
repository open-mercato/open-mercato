---
pr: 12766
spec: .ai/specs/SPEC-055-2026-02-23-promotions-module.md
---

## Promotions: delivery-method rules and delivery discounts can be authored (#12766)

No database migration.

- **Behaviour change.** Admins can add a "Delivery method" rule and a "Delivery discount" benefit in the promotion tree builder. They take effect only once checkout supplies delivery context (step CH2b); until then no caller passes it, no `DELIVERY_DISCOUNT` resolves, and `cart` still drops any such effect. A promotion whose other rules match and whose only benefit is a delivery discount still counts as applied with no effect: its tags apply and, when it is not cumulative, it stops later promotions, in the cart as at checkout (existing engine behaviour for a benefit that resolves nothing).
- **Exported types (§2).** `RELEASE_4_SHIPPED_RULE_TYPES` gains `'delivery_method'` and `RELEASE_4_SHIPPED_BENEFIT_TYPES` gains `'delivery_discount'`, so the `RuleTypeId` and `BenefitTypeId` unions grow. `PROMOTIONS_HIDDEN_RULE_TYPES` loses `'delivery_method'`. `PROMOTIONS_HIDDEN_BENEFIT_TYPES` becomes an empty `readonly string[]` (it was the tuple `readonly ['delivery_discount']`; `.includes(x)` still compiles). A third-party exhaustive `Record<RuleTypeId, …>` or `Record<BenefitTypeId, …>` must add the new keys.
- **API routes (§7).** `PUT /api/promotions/{id}/tree` accepts both types. A `delivery_discount` targets `order` only; a quantity cap, `selector` or `nthPosition` on it is rejected with `422`; a fixed amount needs exactly one eligible currency. `GET /api/promotions/dynamic-labels` lists a `delivery_method` condition with its `deliveryMethodCode`. `POST /api/promotions/evaluate` is unchanged and still rejects `deliveryMethodCode` and `deliveryCost` with `400`.
- **In-process evaluate (additive).** `EvaluateInput` gains optional `deliveryMethodCode?: string | null` and `deliveryCost?: Money | null` (`@open-mercato/shared/lib/money`, owner decision RL-23). In-process consumers pass a `Money` for the gross delivery charge, built with `resolveCurrency`; every other amount of `EvaluateInput` stays a decimal string for now. `DELIVERY_DISCOUNT` resolves only with both fields, for a matching method code and a cost in the request `currency`, with `basis: 'gross'` and `amountNet` equal to `amountGross`. Do not treat its `amountNet` as a tax-exclusive figure.
