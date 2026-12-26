---
pr: 14420
---

## Reject empty Stripe webhook secrets and blank required secret credentials (#14420)

No database migration.

- **Stripe webhook verification (`@open-mercato/gateway-stripe`):** `verifyStripeWebhook` now refuses missing, empty, or whitespace-only `webhookSecret` values before calling `Stripe.webhooks.constructEvent`. Inbound requests to `POST /api/payment_gateways/webhook/stripe` now return `401` even for tenants whose Stripe credentials were saved with a blank `webhookSecret` prior to this fix.
- **Stripe health check (`@open-mercato/gateway-stripe`):** `stripeHealthCheck` now requires non-empty `secretKey` and `webhookSecret` values and returns `unhealthy` (`missingCredential: 'webhookSecret'` or `'secretKey'`) when either is blank or absent.
- **Stripe credentials save (`PUT /api/integrations/gateway_stripe/credentials`):** saving non-empty Stripe credentials now requires non-empty `publishableKey`, `secretKey`, and `webhookSecret` (either newly provided or preserved via `unchangedSecretFields` / `__om_secret_unchanged__`). Passing `{}` continues to clear all credentials.
- **Required secret fields (`PUT /api/integrations/:id/credentials`):** explicitly submitting `""`, whitespace-only strings, or `null` for a `required: true` secret field — or attempting to preserve a required secret via `unchangedSecretFields` / `__om_secret_unchanged__` when no non-blank value is stored — now returns `422` with `details.fieldErrors`. Explicit empty-string clearing remains supported for optional secret fields (`required: false`); use plain omission or `{}` to clear required credentials.
- **Operator migration:** audit existing Stripe integrations and configure a valid Stripe endpoint signing secret (`whsec_...`) in `/backend/integrations/gateway_stripe` for any tenant that previously left `webhookSecret` blank.
