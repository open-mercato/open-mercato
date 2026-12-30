---
spec: .ai/specs/implemented/2026-03-19-checkout-pay-links.md
---

## Pay-link payment-failure email budgets (#14632)

No database migration.

- Pay-link payment-failure (`error`) emails now enforce dedicated tenant/organization-scoped send budgets separate from pre-payment start emails: **3 emails per normalized recipient per hour** across links and **100 emails per pay link per hour** across recipients (`checkout-error-email-recipient` and `checkout-error-email-link`).
- Configure limits with `RATE_LIMIT_CHECKOUT_ERROR_EMAIL_RECIPIENT_{POINTS|DURATION|BLOCK_DURATION}` and `RATE_LIMIT_CHECKOUT_ERROR_EMAIL_LINK_{POINTS|DURATION|BLOCK_DURATION}`.
- Over-budget failure emails are suppressed cleanly; if the rate limiter is degraded or unavailable (for example during a Redis outage), payment-failure emails fail open and still send so buyers continue receiving failure notices.
- Payment-success receipts remain outside both budgets. Rebuild and deploy `@open-mercato/checkout` and email workers together.
