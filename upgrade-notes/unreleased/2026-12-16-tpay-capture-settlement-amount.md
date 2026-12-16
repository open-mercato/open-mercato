---
pr: 12784
---

## Tpay status reconciliation requires verified settlement amounts (#12784)

**STABLE gateway status behavior change; Emergency Security Exception approved by `@pkarw` on 2026-12-16 (supersedes #11031, closes #9477).**

`tpayAdapterV1.getStatus` no longer maps a Tpay `paid` / `correct` status to `captured` unless both `transaction.amount` and `transaction.payments.amountPaid` are present and positive, `amountPaid >= amount`, and (when `expectedAmount` / `expectedCurrency` are supplied by `payment_gateways`) the provider transaction amount and currency match the stored `GatewayTransaction`. Missing, zero, partial, agreeing positive underpayment, or currency-mismatched payloads remain `pending`.

- **Additive contract:** `GetStatusInput` gains optional `expectedAmount?: number` and `expectedCurrency?: string`, populated automatically by `PaymentGatewayService.getPaymentStatus` from the stored transaction. Existing custom gateway adapters require no changes.
- **Clients and custom Tpay callers:** pass `expectedAmount` and `expectedCurrency` when invoking `tpayAdapterV1.getStatus` directly outside `PaymentGatewayService`, and handle `pending` responses while settlement amounts are incomplete or mismatched.
- **Operators:** no database migration or configuration changes are required. Audit any historical Tpay captures with zero or mismatched `amountPaid` under standard reconciliation procedures.
- **Compatibility:** preserving capture on unverified or underpaid responses would retain the payment-integrity flaw. Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception.
