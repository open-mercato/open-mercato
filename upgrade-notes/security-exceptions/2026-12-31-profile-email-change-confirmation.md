---
surface: "PUT /api/auth/profile self-service email change semantics and fail-closed 503 without outbound mail (STABLE §7 API routes)"
classification: STABLE
spec: .ai/specs/2026-12-31-profile-email-change-confirmation.md
---

## Confirmed self-service staff email changes (2026-12-31)

Previously, `PUT /api/auth/profile` updated a staff user's sign-in and recovery `email` immediately after checking `currentPassword`, without verifying ownership of the destination address. Any staff user with a local password could claim a colleague's unprovisioned email address (enabling account takeover when Enterprise SSO auto-link later activated for that domain, or blocking the colleague from being invited/created) or permanently lock out their account through a typo. Retaining an immediate, unconfirmed email-change bridge or opt-in toggle during a deprecation window would leave the vulnerability exploitable throughout that window.

`PUT /api/auth/profile` now keeps the current `email` active, stores a scoped pending change with a hashed, expiring, single-use token, emails a confirmation link to the new address and a notice to the old address, and fails closed with `503` when outbound mail delivery is disabled or unavailable. The address changes only upon explicit `POST /api/auth/profile/email-change/confirm` (driven by `/confirm-email-change/[token]`), which re-checks token validity, scope, uniqueness, and SSO domain rules before applying `auth.users.update` and revoking sessions. Administrator edits via `auth.users.update` remain immediate.

Clients must read `emailChangePending` / `pendingEmail` on `PUT /api/auth/profile` and handle `503` when mail is unavailable; operators must configure `APP_URL` and an outbound email transport to support self-service email changes. Named core-team waiver sign-off is pending on the PR. See the [upgrade note](../unreleased/2026-12-31-profile-email-change-confirmation.md) and [spec](../../.ai/specs/2026-12-31-profile-email-change-confirmation.md#migration--backward-compatibility).
