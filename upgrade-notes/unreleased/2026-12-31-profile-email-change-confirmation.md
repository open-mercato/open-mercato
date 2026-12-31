---
spec: .ai/specs/2026-12-31-profile-email-change-confirmation.md
---

## Self-service staff email changes require confirmation (#14981)

Database migration: adds the `email_change_requests` table (`Migration20261231090000_auth_email_change_requests.ts`).

- **Breaking security behavior (`PUT /api/auth/profile`):** Changing a staff user's own email through `PUT /api/auth/profile` no longer updates `users.email` immediately. The endpoint keeps the current sign-in email active, stores a hashed, expiring (60-minute), single-use confirmation token in `email_change_requests` (superseding prior pending requests for the same user), sends a confirmation link (`/confirm-email-change/<token>`) to the **new** email address and a security notice to the **old** email address, and returns `200` with `email` still set to the current address alongside additive `pendingEmail`, `emailChangePending: true`, and `emailChangeExpiresAt` fields.
- **Explicit confirmation step:** The new email address takes effect only when confirmed via `POST /api/auth/profile/email-change/confirm` (submitted by the confirmation button on `/confirm-email-change/[token]`, never on `GET`), which re-validates token validity/single-use, active user/tenant/organization scope, uniqueness, and SSO domain rules inside one transaction before applying `auth.users.update` and revoking all existing sessions and auth cookies.
- **Fail-closed without outbound mail:** Installations with outbound email delivery disabled (`OM_DISABLE_EMAIL_DELIVERY=true`) or without a working outbound mail transport/configuration now receive `503` on self-service email changes instead of changing the email without verification. Administrator edits through `PUT /api/auth/users` (`auth.users.update`) remain immediate and continue to work without outbound mail.
- **Client authors:** Handle `emailChangePending: true` and `pendingEmail` on `PUT /api/auth/profile` responses (and optional `pendingEmail` / `pendingEmailExpiresAt` on `GET /api/auth/profile`) by informing the user to check their new inbox rather than assuming immediate sign-out or immediate email replacement. Handle `503` as outbound-mail unavailability and direct the user to an administrator.
- **Operators:** Ensure a working outbound email provider and `APP_URL` are configured if staff users should change their own sign-in email addresses. Run database migrations (`yarn db:migrate`) during deployment. Optional operational retention for used/expired rows can be tuned with `OM_AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_DAYS` (default `1` day; set `0` to opt out).
- **Rollback SQL (if reverting before using the feature):** `DROP TABLE IF EXISTS "email_change_requests" CASCADE;` — note that downgrading code restores unverified self-service email changes.

Emergency Security Exception record: [2026-12-31-profile-email-change-confirmation.md](../security-exceptions/2026-12-31-profile-email-change-confirmation.md) (core-team waiver pending sign-off).
