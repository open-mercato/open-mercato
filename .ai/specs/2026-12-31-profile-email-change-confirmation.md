# Confirmed self-service staff email changes

## TLDR

Close #14981. Self-service staff email changes through `PUT /api/auth/profile` no longer overwrite `users.email` immediately after password verification. Instead, the server stores a scoped pending email-change request with a hashed, expiring, single-use token, sends a confirmation link to the **new** address and a security notice to the **old** address, and keeps the old address active until the recipient explicitly confirms via `POST /api/auth/profile/email-change/confirm`. Outbound-mail outages fail closed (`503`). Administrator edits via `auth.users.update` stay immediate.

## Overview

`PUT /api/auth/profile` already verifies `currentPassword`, rejects reserved internal addresses, and rejects active SSO domains via `sso.block-self-email-change-into-sso-domain`. However, it still applied any free email address immediately without verifying mailbox ownership. A staff user could pre-claim a colleague's address before SSO domain verification completed (leading to account takeover on first SSO sign-in under auto-link), block an administrator from inviting or creating that colleague, or lock out their own account with a typo.

## Problem Statement

A staff account must prove ownership of the destination mailbox before its sign-in and recovery email changes. An automated link scanner performing a `GET` prefetch must never confirm the change. Installations without outbound mail must not silently fall back to unverified email changes.

## Proposed Solution

### 1. Data model (`email_change_requests`)

Add `EmailChangeRequest` (`email_change_requests`) in `packages/core/src/modules/auth/data/entities.ts` with migration `Migration20261231090000_auth_email_change_requests.ts` and updated `.snapshot-open-mercato.json`:

- `id` (`uuid`, PK, `gen_random_uuid()`)
- `user_id` (`uuid`, FK → `users(id) ON DELETE CASCADE`)
- `tenant_id` (`uuid`, nullable — preserves tenantless superadmin compatibility)
- `organization_id` (`uuid`, nullable)
- `new_email` (`text`, encrypted at rest under `auth:email_change_request` with `new_email_hash`)
- `new_email_hash` (`text`)
- `previous_email_hash` (`text`, nullable — binds the request to the current email at initiation)
- `token` (`text`, unique — HMAC-SHA256 digest via `hashAuthToken(rawToken)`; raw token is never persisted)
- `expires_at` (`timestamptz` — default TTL 60 minutes)
- `used_at` (`timestamptz`, nullable — stamped atomically on confirmation or supersession)
- `created_at` (`timestamptz`)

Privacy, data exit, and retention:

- `encryption.ts`: register `auth:email_change_request` encrypting `new_email` with `new_email_hash`.
- `privacy.ts` & `lib/privacy.ts`: register `email_change_requests` in `auth.users` data class (count/export metadata without `token` hash, lock-time invalidation, and erasure deletion) and operational retention (`OM_AUTH_EMAIL_CHANGE_REQUESTS_RETENTION_DAYS`, default 1 day).
- `data-exit.ts`: exclude `auth:email_change_request` as single-use credentials.
- `commands/users.ts` & `services/authService.ts`: retire pending `EmailChangeRequest` rows when email, password, or `isConfirmed: false` changes, on password reset confirmation, and during user deletion / create-undo cascades.

### 2. Request phase (`PUT /api/auth/profile`)

When `parsed.data.email` differs from `user.email`:

1. Keep existing checks: authenticated interactive session, anti-CSRF (`isCrossSiteBrowserRequest`), optimistic lock, local password presence (`403` for passwordless/SSO accounts), rate-limited `currentPassword` verification, and reserved internal email rejection.
2. Pre-check per-tenant uniqueness (excluding the caller) and run `auth.users.update` `beforeExecute` command interceptors (including `sso.block-self-email-change-into-sso-domain`) so blocked domains and duplicate addresses fail immediately before storing a token or sending mail.
3. Resolve the confirmation origin via `toSecurityEmailUrl(req, '/confirm-email-change/__token__')` and fail closed (`503`) if outbound mail delivery is disabled (`isEmailDeliveryDisabled()`).
4. If `password` or `timezone` was also provided in the same request, apply those fields via `auth.users.update` (without `email`).
5. Inside a transaction under a `User` row lock, supersede any prior unused `EmailChangeRequest` rows for the user (`used_at = now`) and insert the new request with `hashAuthToken(rawToken)`.
6. Deliver the confirmation email synchronously (`sendStaffCredentialEmailWithResult` with `delivery: 'sync'`) to the **new** address containing the `/confirm-email-change/<token>` link (with `withTenantHintUrl`).
   - **Fail-closed outbound mail policy:** if delivery is disabled, unconfigured, skipped, or throws, mark/delete the newly created request so no undelivered token remains usable, log and report a sanitized `[internal]` telemetry error, and return `503` (`auth.profile.form.errors.emailConfirmationUnavailable`). Never apply the email change without confirmation.
7. Send a best-effort security notice to the **old** address stating an email change was requested (without exposing the token or link); log/report sanitized telemetry on failure.
8. Return `200` keeping `email` set to the **current** (unchanged) address, plus additive fields `pendingEmail`, `emailChangePending: true`, and `emailChangeExpiresAt`. Do **not** revoke sessions or clear auth cookies unless `password` also changed in the same request.

`GET /api/auth/profile` returns additive optional `pendingEmail` and `pendingEmailExpiresAt` when an active unused, unexpired request exists.

### 3. Confirmation phase (`POST /api/auth/profile/email-change/confirm` + `/confirm-email-change/[token]`)

- `POST /api/auth/profile/email-change/validate` (`requireAuth: false`, IP rate-limited): non-mutating check returning `{ ok: true, valid: boolean }` so the confirmation page can render an expired/invalid state without leaking token details or consuming the token.
- `POST /api/auth/profile/email-change/confirm` (`requireAuth: false`, IP rate-limited, rejects `isCrossSiteBrowserRequest` and API keys):
  - Rejects `GET` (`404`/`405`; no `GET` handler exported) so mail scanners and link prefetchers cannot confirm.
  - Accepts JSON or form-encoded `{ token }`.
  - Rejects if the caller is signed in as a **different** user, tenant, or organization (foreign session).
  - Pre-validates active user, matching tenant/organization scope, and current `previousEmailHash`.
  - Executes `auth.users.update` with `ctx.auth` set to the target user's self-auth context (so `sso.block-self-email-change-into-sso-domain` and any custom `auth.users.update` command interceptors re-run at confirmation time) and an internal symbol proof `EMAIL_CHANGE_TOKEN_PROOF`.
  - Inside `auth.users.update`'s single PostgreSQL transaction under `LockMode.PESSIMISTIC_WRITE` on the `users` row:
    - Re-checks active user (`deletedAt === null`, `isConfirmed === true`, `kind === 'human'`, `passwordHash !== null`, active tenant), matching `tenantId`/`organizationId`, and unchanged `previousEmailHash`.
    - Atomically consumes the token (`UPDATE email_change_requests SET used_at = now WHERE id = ? AND user_id = ? AND token = ? AND used_at IS NULL AND expires_at > now`); fails with `400` and rolls back if `affected !== 1`.
    - Re-checks reserved email and per-tenant uniqueness (plus DB unique index `23505`).
    - Updates `users.email` and `users.email_hash`, deletes all `Session`, unused `PasswordReset`, unused `LoginToken`, and any remaining unused `EmailChangeRequest` rows atomically.
  - After commit, sends a best-effort "Your account email was changed" notice to the previous address, clears `auth_token` and `session_token` cookies, and returns `200 { ok: true, email: newEmail, redirect }`.
- Frontend page `packages/core/src/modules/auth/frontend/confirm-email-change/[token]/page.tsx`:
  - Renders a DS-compliant confirmation card requiring an explicit button click (`POST`) to confirm, with loading, expired/invalid, error, and confirmed states and links back to sign in.

### 4. Profile UI updates

Update both OSS profile pages (`backend/profile/change-password/page.tsx` and `backend/auth/profile/page.tsx`):

- Display a DS-compliant pending confirmation notice when `GET` or `PUT` reports a pending email change (showing the pending address and noting the current sign-in email remains active until confirmed).
- On email-only submission, stay signed in (do not redirect to `/login`), reset the dirty form cleanly with the unchanged current email, and show a confirmation-sent flash message.
- On combined password + email submission, flash both outcomes and redirect to `/login` (because the password change revoked sessions).
- Ship translations across all five supported locales (`en`, `pl`, `es`, `de`, `ko`).

## Migration & Backward Compatibility

- **Contract surface affected:** `PUT /api/auth/profile` (STABLE API route, `BACKWARD_COMPATIBILITY.md` §7).
- **Behavioral change:** Self-service email changes no longer take effect immediately on `PUT /api/auth/profile`; `email` in the `200` response remains the current address until `POST /api/auth/profile/email-change/confirm` succeeds, and installations without working outbound mail fail closed with `503`.
- **Emergency Security Exception:** Retaining an unverified immediate self-service email-change bridge or toggle would leave unauthorized email claiming and SSO auto-link account takeover exploitable throughout deprecation. Recorded in `upgrade-notes/security-exceptions/2026-12-31-profile-email-change-confirmation.md` (core-team waiver pending sign-off) and `upgrade-notes/unreleased/2026-12-31-profile-email-change-confirmation.md`.
- **Database schema:** Additive-only new table `email_change_requests` (`Migration20261231090000_auth_email_change_requests.ts`). Administrator user edits (`PUT /api/auth/users` / `auth.users.update`) are unchanged.

## Validation & Integration Coverage

- **Unit tests:**
  - `api/profile/__tests__/profile-email-step-up.test.ts` (updated for pending flow, supersession, fail-closed `503` when mail unavailable/disabled, old-address notice, combined password+email, reserved/duplicate/SSO rejection).
  - `api/profile/__tests__/profile-email-change-confirm.test.ts` (confirm POST happy path, `GET` not exported/405, expired/used/malformed/foreign-session/moved-scope/SSO-blocked/duplicate-email rejection, atomic rollback).
  - `backend/profile/change-password/__tests__/page.email-step-up.test.tsx` & `page.test.tsx` (pending confirmation UI on both profile pages).
  - `migrations/__tests__/Migration20261231090000_auth_email_change_requests.integration.test.ts` (PostgreSQL migration up/idempotent/cascade/down/re-up).
  - `lib/__tests__/privacy.test.ts`, `lib/__tests__/retention.test.ts`, `__tests__/data-exit.test.ts`, `__tests__/encryption.test.ts`, `commands/__tests__/users.delete-atomic.test.ts`, `commands/__tests__/users.password-changed.test.ts`.
- **Integration / Playwright tests:**
  - `packages/core/src/modules/auth/__integration__/TC-AUTH-14981-profile-email-change-confirmation.spec.ts` (self-contained fixtures: old email stays active after `PUT`, confirmation email delivered to new address + notice to old address, `GET` confirmation route does not mutate, explicit `POST` / confirmation page button switches email and revokes sessions, expired/used/foreign-user tokens rejected, superseding older pending token invalidates it, UI pending banner on profile form).
  - Update `packages/core/src/modules/auth/__integration__/TC-AUTH-8678-profile-email-step-up.spec.ts`, `TC-AUTH-019.spec.ts`, and `packages/enterprise/src/modules/sso/__integration__/api/TC-SSO-010-self-email-sso-domain.spec.ts` (lines 82–88) to follow the confirmed email-change flow and verify SSO re-check at confirmation time.

## Changelog

- 2026-12-31: Initial spec for #14981 confirmed self-service profile email changes.
