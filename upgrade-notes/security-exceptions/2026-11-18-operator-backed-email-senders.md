---
pr: 9794
surface: Operator-backed SES, Resend, and SMTP sender selection
classification: STABLE
waiver_by: pending
spec: .ai/specs/2026-06-03-pluggable-email-providers.md
---

## Operator-backed email sender identity (2026-11-18)

Operator-backed sending uses the instance sender. Allowing tenant-supplied From values through the old path would preserve sender impersonation. Tenant-owned Resend and SMTP credentials retain sender selection.

Clients and operators should follow the Migration & Backward Compatibility section of the [provider spec](../../.ai/specs/2026-06-03-pluggable-email-providers.md). Named maintainer approval is pending.
