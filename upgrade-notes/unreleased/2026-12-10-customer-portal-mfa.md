---
pr: 11510
---

## Customer portal second-factor sign-in branch

Portal sign-in can now be interrupted by a second factor. Without the enterprise `security` module (`OM_ENABLE_ENTERPRISE_MODULES_SECURITY` unset) nothing changes: no gate is registered and the routes answer exactly as before.

With it enabled, `POST /api/customer_accounts/login`, `POST /api/customer_accounts/magic-link/verify` and `POST /api/customer_accounts/invitations/accept` answer a user who has enrolled a factor, or falls under portal MFA enforcement, with `200 { ok: true, mfa_required: true, mfa_step: 'challenge' | 'enroll', challenge_id, available_methods, redirect }`. That response sets no `customer_auth_token` / `customer_session_token` cookies; it sets a short-lived `customer_mfa_pending` cookie instead. If the registered gate fails, the routes answer `503` rather than issuing a session.

- API clients and custom portal sign-in pages must check `mfa_required` before reading `user`, and send the browser to `redirect` to finish sign-in. A client that ignores the branch gets no session.
- The first-party portal login, magic-link and invitation pages already follow `redirect`.
- When the gate intercepts, `customer_accounts.login.success` is emitted after the factor is verified, not at password or link check. Subscribers that count sign-ins see the event once, at completion.
- Issue portal sessions through `issueCustomerSessionResponse` from `@open-mercato/core/modules/customer_accounts/lib/sessionIssuance` (cookie names, lifetimes and flags in one place). `CustomerSessionService.createSession` is now `@internal`; calling it directly skips the second factor.
- Modules can provide their own gate by registering `customerAuthSecondFactorGate` in DI (types in `customer_accounts/lib/secondFactorGate.ts`). Gates that use the enterprise pending challenge flow must implement `evaluateContinuation(input)` to decide whether to issue a session or require enrollment after successful verification. Modules can add sections to the portal-user detail page through the `customer_accounts.portal-user.detail:sections` spot.

No database migration is required for OSS installations; enterprise installations apply the `security` module migrations as usual.
