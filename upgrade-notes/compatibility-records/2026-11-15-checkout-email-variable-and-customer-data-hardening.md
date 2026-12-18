---
kind: compatibility-record
---

## Checkout email variables and public payer fields (2026-11-15, #9159)

PR #9618 narrows the STABLE public checkout submit contract (§7) and merchant email template behavior. Accepting undeclared payer fields would still allow arbitrary data into storage and gateway metadata. Expanding payer variables as Markdown or in URL attributes would still let payer input control message formatting or link destinations.

Clients must declare the fields they collect and submit valid email addresses and names of at most 100 characters. Merchants must use fixed trusted link destinations and place variables in template text. Operators must deploy updated checkout and email workers together. No database migration is required.

The emergency waiver of deprecation steps 1–3 and migration guidance were approved by `@pkarw` on 2026-12-18 ([acknowledgment](https://github.com/open-mercato/open-mercato/pull/13058#issuecomment-7845984038)). See the [checkout specification](../../.ai/specs/implemented/2026-03-19-checkout-pay-links.md#migration--backward-compatibility) and [upgrade note](../unreleased/2026-11-15-checkout-email-variable-and-customer-data-hardening.md).
