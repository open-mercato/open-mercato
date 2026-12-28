---
pr: 12784
surface: "Operator-backed SES, Resend, and SMTP sender selection"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/2026-06-03-pluggable-email-providers.md
---

## Operator-backed email sender identity (2026-11-18, #12784)

Operator-backed sending uses the instance sender. Allowing tenant-supplied From values through the old path would preserve sender impersonation. Tenant-owned Resend and SMTP credentials retain sender selection.

Deprecation steps 1–3 were waived by `@pkarw` on 2026-12-16 under the Emergency Security Exception (supersedes #9794). Clients and operators should follow the Migration & Backward Compatibility section of the [provider spec](../../.ai/specs/2026-06-03-pluggable-email-providers.md) and [upgrade notes](../unreleased/2026-11-18-operator-backed-email-senders.md).
