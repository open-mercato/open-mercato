# Autologin bypasses the staff MFA admission gate

## Reproduction
Unit test `packages/core/src/modules/auth/api/__tests__/autologin.test.ts` (AC-1, AC-2, AC-3), recorded with
`node .ai/sdd/sdd.mjs repro --command "cd packages/core && npx jest src/modules/auth/api/__tests__/autologin.test.ts"`.

With demo autologin configured (`OM_AUTOLOGIN_EMAIL` / `OM_AUTOLOGIN_PASSWORD`) and the enterprise security module
registering `loginMfaAdmissionService`, `GET /api/auth/autologin` for an account whose MFA admission returns
`challenge` still creates a session and sets a full (non-`mfa_pending`) `auth_token` cookie and redirects into
`/backend`. It should not issue any session and fall back to the manual `/login` form, where the password login
interceptor enforces the second factor. When the admission decision throws (MFA service unavailable), autologin
also issues the full session instead of failing closed.

Source: Striga finding 4941f495-c073-4a06-8e96-0190e0aba7aa (requires non-default configuration: autologin plus
enterprise MFA enforced for the autologin account).

## Root cause
`packages/core/src/modules/auth/api/autologin.ts` mints the staff JWT with `signJwt` and sets `auth_token`
directly. The staff MFA gate is the `security.auth.login.mfa-challenge` after-interceptor
(`packages/enterprise/src/modules/security/api/interceptors.ts`), registered only for `targetRoute: 'auth/login'`,
and the SSO callback calls the `loginMfaAdmissionService` DI port explicitly. Autologin does neither, so it never
consults `resolveLoginMfaAdmission`.

## Blast radius
Searched every staff session minter: `grep -rn "signJwt(\|issueStaffSessionToken(\|signAudienceJwt('staff'" packages apps` (excluding tests/integration fixtures).

- `packages/core/src/modules/auth/api/autologin.ts`: affected. Fixed here.
- `packages/core/src/modules/auth/api/login.ts`: not affected; gated by the `auth/login` MFA interceptor.
- `packages/enterprise/src/modules/sso/services/ssoService.ts` (+ OIDC callback): not affected; calls `loginMfaAdmissionService.admit` via `tryResolve`.
- `packages/core/src/modules/auth/api/session/refresh.ts`: not affected; refuses to refresh while an `mfa_pending` token is present (`carriesMfaPendingToken`), and login clears `session_token` when the challenge replaces the token.
- `packages/enterprise/src/modules/security/api/mfa/_shared.ts`: not affected; issues the verified token after the factor is checked.
- `packages/documents/src/modules/documents/lib/collabToken.ts`: not affected; collaboration token with its own audience, not a staff session.

##### AC-1: Autologin refuses a session when MFA requires a challenge
- WHEN autologin credentials resolve to a valid user and `loginMfaAdmissionService.admit` returns `challenge`
- THEN no session is created, no `auth_token` cookie is set, and the visitor is redirected to `/login`

##### AC-2: Autologin fails closed when the MFA admission decision fails
- WHEN `loginMfaAdmissionService.admit` throws
- THEN no session is created, no cookie is set, and the visitor is redirected to `/login`

##### AC-3: Autologin still signs in when MFA does not require a challenge
- WHEN `loginMfaAdmissionService.admit` returns `not_required` (or the service is not registered)
- THEN autologin signs the visitor in as before

## Follow-ups
- None
