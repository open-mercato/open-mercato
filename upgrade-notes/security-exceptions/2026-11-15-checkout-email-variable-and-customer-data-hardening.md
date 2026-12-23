---
pr: 9618
surface: "Public checkout submit API (§7) and checkout email templates"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/implemented/2026-03-19-checkout-pay-links.md
---

## Checkout payer fields and email variables (2026-11-15, #9159)

A bridge would still let payers inject undeclared data into transactions and gateway metadata or control email formatting and link destinations. Clients must declare collected fields and validate names and email addresses. Merchants must use fixed link destinations and keep variables in template text. Operators must deploy checkout and its email workers together.

Deprecation steps 1–3 were waived and the [client and operator migration](../unreleased/2026-11-15-checkout-email-variable-and-customer-data-hardening.md) acknowledged by `@pkarw` on 2026-12-18 ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/13058#issuecomment-7845984038)). See the [compatibility record](../compatibility-records/2026-11-15-checkout-email-variable-and-customer-data-hardening.md).
