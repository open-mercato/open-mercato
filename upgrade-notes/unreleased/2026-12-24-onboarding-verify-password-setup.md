---
spec: .ai/specs/implemented/SPEC-014-2026-01-28-onboarding-activation-login.md
---

## Require verified email owner to set password and confirm workspace details during onboarding verification (#13918)

No database migration.

Self-service onboarding (`SELF_SERVICE_ONBOARDING_ENABLED=true`) no longer collects or stores a password during unauthenticated signup (`POST /api/onboarding/onboarding`). Instead, the verified email owner confirms their first name, last name, and organization name and chooses their password after opening the verification link:

- **`POST /api/onboarding/onboarding`**: No longer requires `password` or `confirmPassword` (if sent by older clients, they are stripped and never hashed or persisted; `onboarding_requests.password_hash` is always written as `null`).
- **`GET /api/onboarding/onboarding/verify?token=...`**: For `pending` requests, now redirects (`307`) to `/onboarding/verify?token=...` instead of provisioning the workspace on GET. Pre-upgrade pending requests with a stored `password_hash` also redirect to `/onboarding/verify` and ignore the stored hash. Already-`completed` and `processing` recovery links continue redirecting to `/onboarding/preparing` or `/login` with the status cookie.
- **`GET /api/onboarding/verify` and `POST /api/onboarding/verify`**: New verification step endpoints that return the pending profile details for confirmation (`GET`) and complete provisioning with the owner-confirmed name, organization name, and chosen password (`POST`), setting the `om_onboarding_status` and `om_login_tenant` cookies on the response.

- **Clients.** Automated clients or custom onboarding UIs that previously submitted `password`/`confirmPassword` to `POST /api/onboarding/onboarding` and triggered provisioning with `GET /api/onboarding/onboarding/verify?token=...` must now follow the verification link to `POST /api/onboarding/verify` with `{ token, firstName, lastName, organizationName, password, confirmPassword }`, retaining the response's `om_onboarding_status` cookie for status polling.
- **Operators.** Deploy the updated onboarding routes and frontend pages together across all replicas so verification links land on `/onboarding/verify` and `POST /api/onboarding/verify` is available. Pre-upgrade pending `onboarding_requests` rows remain usable — when the email owner opens their link, they will be prompted to confirm their details and set their password, and any previously stored `password_hash` is ignored and cleared. No database migration or environment variable change is required.

Deprecation steps 1–3 for `GET /api/onboarding/onboarding/verify` (pending provisioning on GET) and signup-time `passwordHash` acceptance are covered under the Emergency Security Exception in [the security exception record](../security-exceptions/2026-12-24-onboarding-verify-password-setup.md) and [compatibility rationale](../../.ai/specs/implemented/SPEC-014-2026-01-28-onboarding-activation-login.md#migration--backward-compatibility).
