---
pr: 12784
spec: .ai/specs/2026-08-01-tpay-status-reconciliation.md
surface: "Tpay payment gateway status reconciliation (`tpayAdapterV1.getStatus`, STABLE §3/§7)"
classification: STABLE
waiver_by: "@pkarw"
---

## Tpay settlement amount and underpayment verification (2026-12-16, #12784)

STABLE §3/§7: `tpayAdapterV1.getStatus` now requires positive, usable `amount` and `payments.amountPaid` fields matching the stored transaction's expected amount and currency before mapping a `paid`/`correct` Tpay response to `captured`; missing, zero, underpaid, or mismatched responses remain `pending`. Retaining a deprecation bridge that maps unverified or underpaid Tpay responses to `captured` would preserve premature/underpaid order capture.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #11031, closes #9477). See the [upgrade notes](../unreleased/2026-12-16-tpay-capture-settlement-amount.md) and [specification](../../.ai/specs/2026-08-01-tpay-status-reconciliation.md).
