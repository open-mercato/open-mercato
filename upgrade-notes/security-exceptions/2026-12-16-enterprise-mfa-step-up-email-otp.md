---
pr: 12786
surface: "POST/PUT /api/security/mfa/provider/:providername, DELETE /api/security/mfa/methods/:id, POST /api/security/mfa/recovery-codes/regenerate (STABLE §7)"
classification: STABLE
waiver_by: "@pkarw"
spec: .ai/specs/enterprise/2026-11-18-mfa-self-management-step-up.md
---

## MFA enrollment and self-management step-up (2026-12-16)

Code-free Email OTP confirmation and confirmation-time destination substitution permit unverified factor enrollment, and session-only MFA factor mutations permit persistent account compromise after session theft. Providing a deprecation bridge that accepts empty Email OTP confirmations or unstepped MFA self-management mutations would keep both vulnerabilities exploitable during the deprecation window.

The narrow replacement requires the emailed 6-digit verification code bound to the pending setup destination and enables scoped sudo verification by default (`security.mfa.self.manage`) for backoffice factor confirmation, removal, recovery-code regeneration, and request-backed command replay, while preserving the confirmed compelled-first-enrollment exemption and existing administrator-configured sudo policies. URLs, HTTP methods, response envelopes, database schema, portal MFA flows, and existing active factors remain unchanged.

Emergency Security Exception waiver of deprecation steps 1–3 approved by Piotr Karwatka (`@pkarw`) on 2026-12-16. See the [upgrade note](../unreleased/2026-12-16-enterprise-mfa-step-up-email-otp.md) and [compatibility rationale](../../.ai/specs/enterprise/2026-11-18-mfa-self-management-step-up.md#migration--backward-compatibility).
