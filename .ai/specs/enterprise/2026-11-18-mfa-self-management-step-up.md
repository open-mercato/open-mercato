# MFA self-management step-up and Email OTP possession proof (#9145)

## TLDR

Require the existing sudo step-up for MFA activation, removal and recovery-code regeneration. Preserve compelled first enrollment. Activate Email OTP only after verifying a code sent to the pending destination.

## Overview and problem

An authenticated session can currently add a factor, replace the Email OTP destination at confirmation, remove factors, and rotate recovery codes without proving the actor still controls existing credentials. The Email OTP UI confirms an empty payload; no setup code is sent. Issue: https://github.com/open-mercato/open-mercato/issues/9145.

## Proposed solution and architecture

Register `security.mfa.self.manage` with the existing `auto` sudo challenge. Backoffice staff confirmations check sudo inside the existing enrollment advisory-lock transaction, before invoking the provider or activating its pending row. Only a staff user with zero active methods, an authenticated tenant context, and confirmed enforced/noncompliant policy may skip sudo. Policy lookup failure does not grant an exemption. Portal customer principals continue using portal re-authentication on their own routes. Removal and recovery-code routes validate sudo before command dispatch. Request-backed staff command execution/redo also checks step-up so replay cannot bypass the route guards. Trusted server callers without an HTTP request retain the established service/command signatures. The registered MFA target is enabled by default and respects existing administrator-configured sudo policies. Scoped token verification remains responsible for user, target, tenant, organization, expiry and effective policy bindings.

The client uses existing guarded mutation and sudo challenge mechanisms. It first tries the mutation, handles only the standard `sudo_required` response, asks for existing step-up, and retries with its token. Compelled first enrollment consequently never needs an unnecessary sudo challenge.

Email OTP setup sends a generated six-digit code using the existing email/OTP helpers. Pending setup stores a hash, creation time, owner and immutable destination. Confirmation requires the code, ignores supplied email, limits wrong attempts to five, rejects expired or consumed setup, and prevents concurrent verification/replay. Only explicit existing test mode exposes a setup code in clientData.

Email setup uses the existing DI rate limiter before hashing or sending mail: five requests per ten minutes per tenant/user and normalized destination, plus twenty per tenant/trusted IP. Without a trusted IP, the request bucket is user-scoped rather than shared among unrelated users. A degraded or unavailable limiter fails closed. Existing limiter enablement/store settings remain authoritative. The built-in provider checks limits, hashes the code and sends email before entering the enrollment transaction. Once admitted, setup replaces that user's prior in-memory challenge and reuses an existing pending Email OTP row under the enrollment advisory lock (updating both `secret` and `secretHash`), preventing repeated requests from appending inactive rows. Sudo checks reuse the resolved authenticated context.

## Data models and API contracts

No schema migration, dependency, startup or environment change. Route URLs, methods, request envelopes, response envelopes, service signatures, event IDs and ACL features remain. Provider runtime context adds an optional `commandContext` carrying the already-resolved actor/container; existing provider implementations remain compatible. The optional `prepareSetup` hook lets the Email OTP provider finish external work before the lock and return a callback to install the prepared challenge under the lock. Providers without the hook retain the existing `setup` path. New sudo target is additive. Existing provider setup `clientData` adds a test-only code using the established OTP testing seam.

## Migration & Backward Compatibility

This is intentional security narrowing: code-free Email OTP confirmation stops succeeding, confirmation-time email no longer overrides the verified destination, and affected backoffice self-management mutations require sudo by default. A bridge accepting those insecure calls would preserve the vulnerability. Custom clients must collect the code delivered during POST setup and send `payload.code` on PUT, handle `sudo_required`, and retry with `X-Sudo-Token` for the new target. Compelled first enrollment remains available without an existing factor.

Operators must ensure email delivery works before enabling Email OTP enrollment. Existing active factors are not silently invalidated; operators should audit suspicious enrollments and reset untrusted factors through existing administration/recovery procedures. Pending in-memory setup sessions are restarted after rollout as with existing provider restarts.

Upgrade guidance and the `@pkarw`-approved BC Emergency Security Exception are recorded in `upgrade-notes/unreleased/2026-12-16-enterprise-mfa-step-up-email-otp.md` and `upgrade-notes/security-exceptions/2026-12-16-enterprise-mfa-step-up-email-otp.md`.

## Integration coverage

Module unit and route/service integration tests cover missing/invalid sudo, valid-token success, target binding, compulsory first enrollment versus existing factors, provider not invoked after denial, no command dispatch after denial, missing/wrong/expired/replayed OTP, wrong user, immutable destination, rate-limiting abuse bounds, and concurrent confirmation. API Playwright coverage (`TC-SEC-017-mfa-step-up.spec.ts`) exercises setup, sudo rejection and password step-up, OTP rejection/confirmation, recovery rotation and removal.

## MCP key issuance integration (2027-01-01, PR #15124)

Passwordless staff MCP-key issuance reuses the established provider-aware `SudoChallengeModal` through the additive OSS component host `section:ai_assistant.mcp-key.sudo-challenge`; the security module registers its replacement in `widgets/components.ts`. No OSS-to-Enterprise import is introduced. Existing TOTP, email OTP and passkey provider selection, `/api/security/sudo/prepare`, challenge widgets and verification payloads remain on the existing implementation.

The `api_keys.create` target is registered with `challengeMethod: 'mfa'`. Passwordless callers must enroll a method first; a disabled/unavailable target cannot cause unverified issuance. The endpoint still validates target, authenticated user, tenant and organization bindings. Password-authenticated callers keep the existing password-confirmation flow. Closing/unmounting the host aborts pending issuance, and stale challenge callbacks are ignored.

Coverage ships in MCP component/API tests, `SudoChallengeModal.mcp.test.tsx`, `SudoChallengeService.test.ts` and `TC-SEC-MCP-PASSWORDLESS.spec.ts`. The Playwright scenario provisions its own role/user and TOTP factor, removes only that fixture user's password, rejects session-only issuance, exercises the actual provider prepare/verify/key flow and cleans up fixture credentials, keys, sessions and principal records.

This adoption does not reuse or extend the historical self-management exception waiver. PR #15124 has its own pending named-human compatibility record and operator upgrade guidance.

## Changelog

- 2027-01-01: Reuse the provider-aware step-up flow for passwordless MCP issuance with an MFA-required default target and self-contained integration coverage.

- 2026-12-16: Reconciled onto `main` post-portal-MFA (`#11510`) and secret-hash lookup (`#8987`), preserving portal MFA flows and updating `secretHash` on pending row reuse. Recorded `@pkarw` BC Emergency Security Exception waiver in `upgrade-notes/security-exceptions/2026-12-16-enterprise-mfa-step-up-email-otp.md`.
- 2026-11-18: Document requested issue #9145 hardening, compatibility impact, migration obligations and security regression matrix.
