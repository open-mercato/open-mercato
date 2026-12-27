# Sudo step-up verification allows unlimited password guessing

Risk area: authentication (step-up / sudo).

## Reproduction

Test: `packages/enterprise/src/modules/security/api/sudo/__tests__/verify-rate-limit.route.test.ts`

Recorded command: `cd packages/enterprise && npx jest src/modules/security/api/sudo/__tests__/verify-rate-limit.route.test.ts`

The test sends 50 wrong sudo passwords for one authenticated principal to `POST /api/security/sudo/verify`. A real in-memory `RateLimiterService` is wired in as the shared limiter. Every attempt reached `SudoChallengeService.verify` and returned 401; none returned 429. Expected: once a small number of attempts is used up, the route returns 429 and does not call the verifier again.

## Root cause

`packages/enterprise/src/modules/security/api/sudo/verify/route.ts` declares `metadata = { POST: { requireAuth: true } }` with no `rateLimit`, and the handler applies no limit of its own. `SudoChallengeService.verify` (`services/SudoChallengeService.ts`, around line 305) calls `passwordService.verifyPassword` or `mfaVerificationService.verifyChallenge`. On failure it emits `security.sudo.failed` and throws 401. It keeps no attempt counter and does not invalidate the pending session. `POST /api/security/sudo` can also mint new pending sessions at will. Together, a caller with a valid session gets unlimited password (or TOTP) guesses against the step-up control.

Why the fix uses a per-principal key: the IP layer of `checkAuthRateLimit` is skipped entirely with `ipCheck: 'trusted-only'` when no trusted proxy IP is present. Without that option, it falls back to one global bucket that every user shares. An IP key also lets an attacker with a stolen session rotate IPs. The fix therefore keys the shared `checkRateLimit` primitive on `tenantId:userId`.

## Blast radius

Searches: `grep -rn "verifyPassword(\|getPasswordHasher().verify" packages/*/src`, then `grep -rn "rateLimit" packages/enterprise/src/modules/security/api`, then a read of each caller's metadata and handler.

- `security/api/sudo/verify/route.ts`: **affected**, fixed here (AC-1, AC-2).
- `security/api/mfa/verify`, `mfa/recovery`, `mfa/challenge`, `mfa/prepare`: not affected. They declare `metadata.rateLimit`.
- `security/api/portal/mfa/*`: not affected. They use `checkAuthRateLimit` plus `portal-mfa-failure-limiter`.
- `auth/api/login.ts`, `customer_accounts/api/login.ts`: not affected. They use `checkAuthRateLimit`.
- `auth/api/profile/route.ts` PUT (current-password check): **affected** by the same cause (authenticated password re-check with no limit). This is a different module and a password-change flow, so it is a follow-up.
- `security/api/profile/password/route.ts` PUT → `PasswordService.changePassword`: **affected**, same cause, follow-up.
- `customer_accounts/api/portal/password-change.ts` POST: **affected**, same cause, follow-up.
- `auth/api/autologin.ts`, `auth/api/demo-accounts.ts`, `customer_accounts/api/admin/demo-accounts.ts`: demo-only paths, out of scope.
- `checkout/lib/utils.ts` pay-link password: a different flow (public pay links), not examined here.

##### AC-1: Sudo verification attempts are limited per principal
- WHEN one authenticated principal sends repeated `POST /api/security/sudo/verify` requests with wrong passwords
- THEN after the per-principal budget (default 10 per 60 s, blocked for 300 s; configurable via `RATE_LIMIT_SUDO_VERIFY_*`) the route returns 429 without calling the sudo verifier

##### AC-2: The limit is isolated per principal
- WHEN one principal has exhausted its sudo verification budget
- THEN another principal's sudo verification still reaches the verifier

## Follow-ups
- Rate limit current-password checks on authenticated password-change routes (`auth/api/profile` PUT, `security/api/profile/password` PUT, `customer_accounts/api/portal/password-change` POST): https://github.com/open-mercato/open-mercato/issues/13195
