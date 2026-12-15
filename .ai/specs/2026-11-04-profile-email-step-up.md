# Profile email changes require credential verification

## TLDR

Close #8678. Step-up for real self-service email changes and session revocation already shipped with #10543. This change adds what remained: a notice to the previous address after a committed email change, and an explicit policy for accounts without a local password. Regression tests cover the full flow.

## Overview

`PUT /api/auth/profile` changes the signed-in user's email or password. Issue #8678 reported that an email-only update skipped password verification and kept existing sessions, so a stolen session could take over the recovery address.

## Problem Statement

A short-lived session compromise must not become lasting control of the recovery address. The account owner should also learn that the address changed, even if they no longer control the new one.

## State on main before this change (#10543)

- The route requires and verifies `currentPassword` whenever the email really changes or a new password is set. The API and both profile `CrudForm` pages accept a current-password confirmation with an email-only change.
- The route passes a password proof (`PROFILE_PASSWORD_PROOF`) to `auth.users.update`. The command re-checks it under a row lock.
- `auth.users.update` deletes every `Session` and unused `PasswordReset` for the user inside the same transaction when the email changes. Undo does the same.
- The route clears `auth_token` and `session_token`, and the form redirects to `/login`.
- `resolveCanonicalStaffAuthContext` rejects a JWT whose email no longer matches the user.
- Credential-changing updates cannot be replayed. Self-service email undo/redo stays limited to the account owner, and restoring a previous address also revokes sessions.

## Proposed Solution (this change)

- After the command commits, send a notice to the previous address with `sendStaffCredentialEmail`, so superadmins use the instance provider. A failure is logged and reported through `reportTelemetryError` with a sanitized `[internal]` error, so the address and provider details never reach telemetry. The response still reports success, because the identity change has already committed.
- When a sensitive change comes from an account without a local password hash (SSO-provisioned), return 403 with a translated message (`auth.profile.form.errors.managedIdentity`). The message directs the user to their identity provider or administrator. This replaces a misleading 400 "Current password is incorrect". SSO sign-in and administrator edits are unchanged.
- An unchanged email (an exact match) is a no-op. It needs no credentials, runs no command and sends no notice.

## Architecture

All changes stay in `packages/core/src/modules/auth/api/profile/route.ts`. The route already owns credential verification. The notice runs after `commandBus.execute` resolves, which is after the command transaction commits. It uses a snapshot of the previous identity taken before the command runs, so it does not depend on identity-map state. The command and session-integrity code are unchanged.

## Out of scope / deliberately kept

- Main keeps owner-only undo/redo of self-service email changes (covered by an existing test). Replay can only restore addresses the owner already set with password proof, and it revokes sessions. This change does not narrow it.
- Legacy sid-less JWTs are not changed. Main already rejects them when the email no longer matches.
- The response shape (`{ ok, email }`) is unchanged.

## Data Models

There are no schema changes, migrations or new dependencies.

## API Contracts

`PUT /api/auth/profile` keeps its URL and request and response shapes. The only change: a passwordless sensitive change returns 403, where it used to return 400.

## Migration & Backward Compatibility

The 403 status for passwordless sensitive changes is a narrow change to a STABLE route. It is recorded in `BACKWARD_COMPATIBILITY.md` and `UPGRADE_NOTES.md#profile-email-change-notice-8678`. The notice is additive. Operators need a working outbound email transport to deliver it.

## Validation

- Unit (`api/profile/__tests__/profile-email-step-up.test.ts`): missing or wrong password denial with no mutation and no notice; notice sent only after commit, to the previous address; exact no-op; passwordless 403; no notice for a password-only change; no notice after an interceptor denial or a command failure; sanitized telemetry on a notice failure.
- Unit (`commands/__tests__/users.password-changed.test.ts`): session deletion happens inside the transaction, ordinary edits keep sessions, and a revocation failure rolls back.
- Unit (`backend/profile/change-password/__tests__/page.email-step-up.test.tsx`): both profile forms accept an email-only change confirmed with the current password, and redirect to login.
- Integration (`TC-AUTH-8678`): self-contained role and user fixtures. Covers missing or wrong password denial, no-op session retention, access and refresh token revocation, login with the new address, rejection of the old address, a previous-address notice and reset delivery to the new address (gated on the test email transport), and both OSS profile UI paths.

## Risks & Impact Review

| Risk | Severity | Mitigation | Residual |
| --- | --- | --- | --- |
| Email transport down, so the notice is lost | Medium | Telemetry-reported with a sanitized error; the change itself is committed and its sessions are revoked | The owner may not be told |
| Notice leaks the new address to the old inbox | Low | The notice text does not include the new address | None |
| Passwordless 403 breaks a client relying on 400 | Low | Documented in UPGRADE_NOTES and BACKWARD_COMPATIBILITY | Waiver pending |
| Telemetry or logs capture the address or provider secrets | Medium | Reports a fixed `[internal]` error; the original error is not attached | None |

## Final Compliance Report

The change stays in the auth module, adds no new dependency, entity or migration, and puts every user-facing string through i18n (all five locales). It reuses `sendStaffCredentialEmail`, and the catch that records the error also calls `reportTelemetryError`. A human compatibility waiver is still required for the 403 status change.

## Changelog

- 2026-11-04: Initial spec and implementation draft for #8678.
- 2026-12-02: Rebased onto main after #10543 had shipped step-up and revocation. Narrowed the change to the previous-address notice and the passwordless policy.
