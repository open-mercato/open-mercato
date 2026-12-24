---
pr: 14248
issue: 13924
---

## Strip payment and shipping provider secrets from sales methods, snapshots, and audit logs (#14248)

Fixes #13924. Database migration included (`Migration20261224120000_sales_strip_provider_secrets`).

### Security impact & required operator action

Previously, Stripe `secretKey` and `webhookSecret` fields entered on a Sales payment method (`SalesPaymentMethod.metadata.providerSettings`) were stored in plaintext, copied into `paymentMethodSnapshot` on every Sales order and quote, stored in Stripe surcharge adjustment metadata, logged into `action_logs`, and returned unmasked to any user holding `sales.orders.view`, `sales.quotes.view`, or `audit_logs.view_tenant` (including the seeded `employee` role).

- **Rotate affected keys immediately:** If you previously entered a real Stripe `secretKey`, `webhookSecret`, or any third-party payment or shipping provider secret in **Settings → Sales → Payment methods** or **Shipping methods**, treat those credentials as compromised and rotate/revoke them at your provider immediately.
- **Use Integrations for live gateway credentials:** The working Stripe gateway (`@open-mercato/gateway-stripe`) reads its credentials from the **Integrations** module, not from Sales payment methods. Configure live Stripe keys there.

### What changed

- Removed `secretKey` and `webhookSecret` from the built-in Stripe provider settings in `packages/core/src/modules/sales/lib/providers/defaultProviders.ts`, changed `publishableKey` to non-secret `text`, and limited Stripe surcharge adjustment metadata to non-secret fee fields (`applicationFeeFlat`, `applicationFeePercent`, `captureMethod`).
- Sanitized `providerSettings` and `metadata` on write and read for payment methods (`GET/POST/PUT /api/sales/payment-methods`) and shipping methods (`GET/POST/PUT /api/sales/shipping-methods`), stripping provider-declared `type: 'secret'` fields and secret-named keys while keeping non-secret fee and shipping settings intact.
- Built `paymentMethodSnapshot` and `shippingMethodSnapshot` from the non-secret allowlist plus sanitized non-secret `providerSettings` (dropping `metadata`) across order/quote create, update, quote-to-order conversion, document API responses, and adjustment APIs.
- Redacted payment/shipping method and document snapshot secrets in `audit_logs` (`actionLogRedaction.ts`, `sales` DI redactor, and sanitized command `redoInput` / audit snapshots).
- Added idempotent forward-only migration `Migration20261224120000_sales_strip_provider_secrets` to scrub stored plaintext secrets from `sales_payment_methods`, `sales_shipping_methods`, `sales_orders`, `sales_quotes`, `sales_order_adjustments`, `sales_quote_adjustments`, and `action_logs`, and to clear legacy encrypted `sales.payment-method` / `sales.shipping-method` `action_logs` payloads. Legacy encrypted order/quote snapshots and document audit entries are redacted on read and re-sanitized on next write.

### Rollback

`Migration20261224120000_sales_strip_provider_secrets` is forward-only; `down()` is a no-op because purged provider secrets cannot and must not be restored.
