---
pr: 12786
spec: .ai/specs/enterprise/2026-11-18-mfa-self-management-step-up.md
---

## MFA self-management step-up and verified Email OTP enrollment (#12786)

Backoffice MFA confirmation (`PUT /api/security/mfa/provider/:providername`), method removal (`DELETE /api/security/mfa/methods/:id`), recovery-code regeneration (`POST /api/security/mfa/recovery-codes/regenerate`), and request-backed staff command replay now require sudo step-up by default for `security.mfa.self.manage`. Confirmed compelled first enrollment with no active methods remains exempt. Existing administrator-configured sudo policies continue to apply.

**Clients.** Handle `403 { error: "sudo_required" }`, obtain a scoped challenge token for `security.mfa.self.manage`, and retry with `X-Sudo-Token`. Email OTP clients must collect the 6-digit verification code emailed during `POST /api/security/mfa/provider/otp_email` and submit `payload.code` on `PUT`. Empty confirmation payloads no longer succeed, and confirmation-time `email` no longer overrides the pending destination.

**Operators.** Verify email delivery before enabling Email OTP enrollment and restart pending enrollments after rollout. Replacement setup requests invalidate the prior pending setup and are rate-limited (`429`, fail-closed `503` if the limiter is degraded or unavailable). Existing active factors remain valid; audit suspicious enrollments and reset untrusted factors via existing administration tools. No database migration, new environment variable, or startup change is required.

Emergency Security Exception waiver granted by `@pkarw`. See [security exception record](../security-exceptions/2026-12-16-enterprise-mfa-step-up-email-otp.md) and [the MFA security spec](../../.ai/specs/enterprise/2026-11-18-mfa-self-management-step-up.md#migration--backward-compatibility).
