---
pr: 14702
spec: .ai/specs/implemented/2026-03-19-checkout-pay-links.md
---

## Checkout pay-link daily custom email text budget (#14702)

No database migration.

- All three checkout pay-link transactional emails (`start`, `success`, and `error`) now share a tenant-scoped daily custom-text budget (`checkout-custom-email-text`, defaulting to `20` emails per `86400` seconds across all links and organizations within a tenant).
- Once a tenant's daily custom-text budget is exhausted — or when the shared rate limiter is degraded or unavailable — emails permitted by their send budgets still send so buyers continue to receive payment receipts (including during Redis outages), but fall back to built-in template copy without the tenant's custom subject, custom Markdown body, link title, or submitted `firstName` greeting value.
- Start and payment-failure (`error`) emails continue to enforce their separate hourly send budgets (`RATE_LIMIT_CHECKOUT_START_EMAIL_*` and `RATE_LIMIT_CHECKOUT_ERROR_EMAIL_*`) before checking custom-text quota; success receipts remain outside both send budgets.
- Operators whose trusted tenants require more than 20 custom-text pay-link emails per day can configure `RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_POINTS`, `RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_DURATION`, and `RATE_LIMIT_CHECKOUT_CUSTOM_EMAIL_TEXT_BLOCK_DURATION` (set `POINTS=0` to always use built-in copy). When a shared rate-limit provider (`OM_RATE_LIMIT_PROVIDER`) or `RATE_LIMIT_STRATEGY=redis` is enabled, this budget requires shared storage and never falls back to per-process memory insurance buckets during an outage. Explicitly disabling the global rate limiter (`RATE_LIMIT_ENABLED=false`) disables this budget as well.
