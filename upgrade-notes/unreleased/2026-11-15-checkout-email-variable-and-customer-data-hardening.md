---
pr: 9618
spec: .ai/specs/implemented/2026-03-19-checkout-pay-links.md
---

## Checkout email variable and customer-data hardening (#9618)

Public checkout submissions now discard fields absent from the link's customerFieldsSchema. Nonempty email values must be valid addresses, and firstName/lastName must be strings of at most 100 characters. Clients must declare intended fields on the link and submit values within those limits; integrations relying on undeclared payer metadata must update their link configuration.

Email template variables render as single-line literal text after the merchant's Markdown is rendered. Put headings, links and emphasis in the template itself. Variables in HTML attributes, including link destinations, are no longer expanded; use trusted fixed destinations instead.

Start emails default to three per normalized recipient per hour within each tenant/organization and 100 per link per hour. Over-budget start emails are suppressed without affecting payment processing or success/error receipts. Configure RATE_LIMIT_CHECKOUT_START_EMAIL_RECIPIENT_POINTS / DURATION / BLOCK_DURATION and RATE_LIMIT_CHECKOUT_START_EMAIL_LINK_POINTS / DURATION / BLOCK_DURATION for expected traffic. These use the platform rate limiter and its global enable setting; when a shared rate-limit provider or Redis strategy is selected, they require shared storage and never use per-process insurance buckets during an outage; use a shared rate-limit provider (`OM_RATE_LIMIT_PROVIDER`) or `RATE_LIMIT_STRATEGY=redis` with the shared Redis service for budgets across worker processes. A missing or degraded limiter prevents a start-email send. With QUEUE_STRATEGY=async, failures use the queue retry handling; default local delivery runs inline and its subscriber logs the failure without scheduling a retry.

Operators must rebuild and deploy the checkout package and email workers together. No database migration or stored-data rewrite is required; queued historical values receive the same safe rendering. Previously delivered messages cannot be recalled. The narrow security exception to backward-compatibility deprecation steps 1–3 was approved by `@pkarw` on 2026-12-18 ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/13058#issuecomment-7845984038)).
