---
surface: "GET /api/onboarding/onboarding/verify and POST /api/onboarding/onboarding password handling (STABLE §7)"
classification: STABLE
spec: .ai/specs/implemented/SPEC-014-2026-01-28-onboarding-activation-login.md
---

## Onboarding verification password ownership and GET provisioning removal (2026-12-24)

Accepting and storing a password during unauthenticated `POST /api/onboarding/onboarding` and provisioning the admin user from that stored `password_hash` during `GET /api/onboarding/onboarding/verify` allowed an anonymous stranger to pre-submit a victim's email address with the stranger's own password (and name/organization). When the email owner later signed up after the 10-minute resend window and opened the verification link from their inbox, `OnboardingService.createOrUpdateRequest` retained the first request's credentials and `GET /api/onboarding/onboarding/verify` created the workspace admin with the stranger's password (#13918). Retaining a deprecation bridge, toggle, or legacy fallback that keeps provisioning pending requests from a signup-stored `password_hash` on `GET /api/onboarding/onboarding/verify` would leave this account-takeover vulnerability exploitable throughout the entire deprecation window.

This change removes only the vulnerable surface: `POST /api/onboarding/onboarding` stops collecting, hashing, and storing passwords (stripping legacy `password`/`confirmPassword` fields if supplied and writing `passwordHash: null`), and `GET /api/onboarding/onboarding/verify` redirects pending verification tokens to `/onboarding/verify?token=...` instead of provisioning on GET. The verified email owner confirms `firstName`, `lastName`, and `organizationName` and chooses their password via `POST /api/onboarding/verify`, which hashes the newly submitted password and provisions the workspace. Completed and in-flight processing recovery on `GET /api/onboarding/onboarding/verify` remains unchanged, and the nullable `onboarding_requests.password_hash` column is kept in the schema as soft-deprecated.

Core-team maintainer sign-off under `BACKWARD_COMPATIBILITY.md` Emergency Security Exception rule 5 is required in PR review before merge. See the [upgrade note](../unreleased/2026-12-24-onboarding-verify-password-setup.md) and [compatibility rationale](../../.ai/specs/implemented/SPEC-014-2026-01-28-onboarding-activation-login.md#migration--backward-compatibility).
