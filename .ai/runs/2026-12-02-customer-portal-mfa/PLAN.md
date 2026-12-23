# Execution plan — customer-portal-mfa

**Date:** 2026-12-02
**Slug:** customer-portal-mfa
**Branch:** feat/customer-portal-mfa
**Source spec:** .ai/specs/enterprise/2026-11-13-customer-portal-mfa.md
**Spec PR:** #9439 (merged) · **Tracking issue:** #7345
**Engine:** om-auto-create-pr-loop (steps: 29, --loop: no — routed by threshold 20)

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 0 | 0.1 | Add customer_accounts second-factor gate contract | dispatch | done | 4615560b12 |
| 0 | 0.2 | Extract issueCustomerSessionResponse and refactor the three session routes | dispatch | done | d4ec1b312d |
| 0 | 0.3 | Wire the gate before session creation in login, magic-link verify and invitation accept | dispatch | done | ebb5aecdf4 |
| 0 | 0.4 | Document the mfa_required branch in the three routes' OpenAPI | dispatch:cheap | done | a83eb828e5 |
| 0 | 0.5 | Portal login, magic-link and invite pages follow the mfa_required redirect | dispatch | done | a8bde21a3e |
| 0 | 0.6 | Add the customer_accounts.portal-user.detail:sections injection spot | dispatch:cheap | done | 4a38ca590c |
| 0 | 0.7 | Guard tests for createSession call sites and customer_accounts decoupling | dispatch:cheap | done | c8d3b79dd1 |
| 0 | 0.8 | OSS integration test TC-PORTAL-MFA-OSS-001 plus BC and upgrade notes | dispatch | done | b6dea20eda |
| 1 | 1.1 | Add principal_type and audience columns, constants and migration | dispatch:capable | done | 5aad1ef112 |
| 1 | 1.2 | Make MFA services principal-aware with MfaPrincipal overloads | dispatch:capable | done | bdf3e8127a |
| 1 | 1.3 | Add portal MFA ACL features and default role grants | dispatch:cheap | done | 4c98cccd18 |
| 1 | 1.4 | Subscriber principal guards and customer-user deletion cleanup | dispatch | done | 6d4d98ea71 |
| 2 | 2.1 | Add CustomerMfaPrincipalResolver | dispatch | done | 5d6b68537e |
| 2 | 2.2 | Add the portal MFA pending token library | dispatch | done | 99ec7381b2 |
| 2 | 2.3 | Implement PortalMfaGate and the per-principal failure limiter (unregistered) | dispatch:capable | done | 1f2fef58c9 |
| 2 | 2.4 | Portal enrolment API routes (customer mode) | dispatch:capable | done | f4f8b92a33 |
| 2 | 2.5 | Integration test TC-SEC-PORTAL-001 (portal enrolment) | dispatch | done | 82f7c42114 |
| 2 | 2.4-review-fix | Revoke other portal sessions through customerSessionService instead of writing its table | inline | done | c3c12a2342 |
| 3 | 3.1 | Portal challenge routes and pending-token enrolment support | dispatch:capable | done | bd42afe2c4 |
| 3 | 3.2 | MfaApiBaseProvider and API-base-aware MFA components | dispatch | done | 5244cfb8c1 |
| 3 | 3.3 | Portal challenge, forced-setup and Security pages plus grace notice | dispatch:capable | done | b8083a4ac3 |
| 3 | 3.4 | Register customerAuthSecondFactorGate in security DI | dispatch | done | d7440d8511 |
| 3 | 3.5 | Portal challenge integration tests (TC-SEC-PORTAL-002..007, 013, 014, 016) | dispatch:capable | done | ecb5883060 |
| 3 | 3.5-review-fix | Wait for portal login hydration and use the real Log In label in TC-SEC-PORTAL-013 | inline | done | 66ded5f88b |
| 3 | 3.3-review-fix | Record the optimistic-lock decision for the portal MFA security page and client | inline | done | bcc1b7b075 |
| 4 | 4.1 | Accept the portal audience in enforcement API, form, list and compliance | dispatch:capable | done | a5d1bc77d2 |
| 4 | 4.2 | Portal MFA reset command, status/reset routes and sudo target | dispatch | done | ad1bf0dac7 |
| 4 | 4.3 | Admin portal-user MFA section widget | dispatch | done | 3ddf7f8cbd |
| 4 | 4.4 | Admin enforcement and reset integration tests (TC-SEC-PORTAL-008..011, 015, 017) | dispatch:capable | done | 62db9776f8 |
| 5 | 5.1 | Passkey provider portal audience and portal rpId resolution | dispatch | done | e6393750f5 |
| 5 | 5.2 | Integration test TC-SEC-PORTAL-012 (portal passkey) | dispatch | done | 56e0a2a435 |
| 6 | 6.1 | Enterprise README, roadmap, docs and spec status update | inline | done | 24e95b11dd |
| 6 | 6.1-gate-fix | Rename local `Notice` type flagged by the deprecated-Notice guard | inline | done | e8312d0217 |
| 6 | 6.1-gate-fix-2 | Final-gate integration fixes: TC-SEC-PORTAL-012 passkey button label, TC-SEC-PORTAL-015 policy form as superadmin | inline | done | 9eafbe98f4 |
| 6 | 6.1-review-fix-1 | Enforce portal MFA policy methods and keep existing factors required | inline | done | 583cdfa827 |
| 6 | 6.1-review-fix-2 | Harden portal recovery, enrolment confirm and reset scoping | inline | done | 274f3325e9 |
| 6 | 6.1-review-fix-3 | Re-review follow-ups (passwordless first factor, recovery codes on partial confirm, gate DI, customer-mode policy) | inline | done | 9816d360be |
| 6 | 6.1-review-fix-4 | Portal specs: next-window TOTP after enrolment (replay protection from #9642), sudo-first reset assertion | inline | done | 83fa017bf3 |
| 6 | 6.1-ci-fix | Declare `security` requires `customer_accounts` and `portal` (CI module-coupling baseline) | inline | done | 558f940cbc |

## Goal

Ship Release 1 of the enterprise customer-portal MFA spec: portal users (`customer_users`) can enrol TOTP, passkeys and recovery codes; every portal session-minting path is gated by a second factor when the enterprise `security` module is enabled; admins can enforce portal MFA by audience and reset a customer user's MFA. OSS behaviour stays byte-identical.

## Scope

- **OSS (`packages/core`)** — `customer_accounts`: gate contract (`lib/secondFactorGate.ts`), session-issuance helper (`lib/sessionIssuance.ts`), three routes wired, portal pages follow `redirect`, new injection spot on the portal-user detail page, guard tests, OSS integration test. `BACKWARD_COMPATIBILITY.md` + `UPGRADE_NOTES.md` entries.
- **Enterprise (`packages/enterprise/src/modules/security`)** — additive columns + migration, principal-aware services, ACL, subscriber guards, resolver, pending token, `PortalMfaGate`, `/api/security/portal/mfa/*`, admin `/api/security/portal/users/[id]/mfa/*`, portal pages, admin widget, audience-aware enforcement, passkeys on portal.
- **Docs** — `packages/enterprise/README.md` (Security Bundle bullet), `packages/enterprise/ROADMP.md` (portal MFA marked Included), spec changelog/status.

## Non-goals

- Phase 6 / Release 2: `otp_email` on the portal audience, customer-facing "MFA reset/enrolled" emails, TC-SEC-PORTAL-018.
- Customer-company (portal admin) self-managed enforcement (Q2 = no).
- "Remember this device", adaptive MFA.
- Running `yarn db:migrate` (migration file + snapshot only).

## Implementation Plan

Spec step numbers in brackets. Every Step = one commit; each executor must read the spec sections cited.

### Phase 0 — OSS seams (`packages/core`)

- **0.1 Add customer_accounts second-factor gate contract** [1] — `customer_accounts/lib/secondFactorGate.ts` per spec §"OSS seam contract": types, `CUSTOMER_AUTH_SECOND_FACTOR_GATE_DI_KEY`, `resolveCustomerSecondFactorGate(container)` (soft tryResolve; throwing resolver ⇒ null), `applySecondFactorGateDecision(decision, res)` that sets gate cookies (rejects names not starting `customer_mfa_`) and clears `customer_auth_token`/`customer_session_token`. Unit tests.
- **0.2 Extract issueCustomerSessionResponse and refactor the three session routes** [2] — first add `api/magic-link/__tests__/verify.route.test.ts` pinning current body+cookies; then `lib/sessionIssuance.ts` (`issueCustomerSessionResponse({ user, tenantId, request, container, status?, emailVerified?, emitLoginSuccess? })` resolving features, `createSession`, emitting `customer_accounts.login.success` where the route does today, cookies with today's options); refactor `api/login.ts`, `api/magic-link/verify.ts`, `api/invitations/accept.ts` to call it with identical event order/body/cookies/status (invitation keeps 201 and its own `user.created`/`invitation.accepted` events, no login.success). Existing route tests pass unchanged.
- **0.3 Wire the gate before session creation** [3] — after primary auth, before the helper: resolve gate; `evaluate({ user, tenantId, organizationId, flow, orgSlug, request })`; `intercept` ⇒ return the gate body/status with `applySecondFactorGateDecision` (no `createSession`); throw ⇒ 503 generic translated error (`customer_accounts.errors.secondFactorUnavailable`), fail closed. `flow` = `password`/`magic_link`/`invitation`; `orgSlug` from request body/header if available else null. Unit tests with fake gate for all three routes.
- **0.4 OpenAPI mfa_required branch** [4] — add the `mfa_required` 200 schema (`mfa_required`, `mfa_step`, `challenge_id`, `available_methods`, `redirect`) as an alternative 200 response on all three routes, plus 503.
- **0.5 Portal pages follow redirect** [5] — `portal/frontend/[orgSlug]/portal/{login,magic-link,invite}`: when `result.mfa_required === true` and `redirect` is a same-origin relative path (starts with `/`, not `//`), `router.replace(redirect)`. Shared tiny helper + component/unit tests.
- **0.6 Injection spot** [6] — `<InjectionSpot spotId="customer_accounts.portal-user.detail:sections" context={{ customerUserId, tenantId, organizationId }} />` in `PortalUserDetailPageClient.tsx`, below existing sections; register the spot id where the module declares spots (`extension-points.ts` if that's the pattern).
- **0.7 Guard tests** [7] — core unit test scanning non-test `packages/*/src/**` for `customerSessionService.createSession(` / `.createSession(` on the customer session service outside `customer_accounts/lib/sessionIssuance.ts`; `@internal — use issueCustomerSessionResponse` JSDoc on `createSession`; extend `module-decoupling.test.ts` asserting `customer_accounts` never imports `@open-mercato/enterprise`.
- **0.8 OSS integration test + BC docs** [8] — `customer_accounts/__integration__/TC-PORTAL-MFA-OSS-001.spec.ts` (security disabled: login + magic-link verify ⇒ 200 with `user`, both cookies, no `mfa_required`, no `customer_mfa_pending`); skip itself when the security module is enabled. `BACKWARD_COMPATIBILITY.md` (API response shapes) + `UPGRADE_NOTES.md`.

### Phase 1 — Principal-aware core (security)

- **1.1 Columns + migration** [9] — constants `PrincipalType` (`user`,`customer_user`), `EnforcementAudience` (`backoffice`,`portal`), `MfaChallengeStep` (`challenge`,`enroll`); entity columns per spec §Data Model (indexes replaced as specified); hand-written migration `MigrationYYYYMMDDHHMMSS_portal_mfa.ts` with check constraints + updated `.snapshot-open-mercato.json`. No `db:migrate`.
- **1.2 Principal-aware services** [10] — `lib/mfa-principal.ts` (`MfaPrincipal`, `toPrincipal(userIdOrPrincipal)`, `principalFilter(principal)`); overloads on `MfaService`, `MfaVerificationService.createChallenge(principal, { flow, step, organizationId })`, `MfaEnforcementService.resolveEffectivePolicy(tenantId, orgId, audience)` + `checkPrincipalCompliance`, `MfaAdminService.resetPrincipalMfa`. Every query on the four entities spreads `principalFilter`/`audience`. Existing single-id signatures keep meaning `user`. Unit tests incl. a filter-inspection test over `services/`. Enforcement validator still rejects `audience='portal'` (pinned by test).
- **1.3 ACL** [11] — `security.portal_mfa.manage`, `security.portal_mfa.reset` in `acl.ts` + `setup.ts` `defaultRoleFeatures`; customer feature `portal.security.mfa.manage` in `defaultCustomerRoleFeatures` (portal_admin, buyer, viewer). i18n labels.
- **1.4 Subscriber guards + cleanup** [12] — `principalType`/`audience` in event payloads; existing notification subscribers early-return for `customer_user`/`portal`; audit records the field; new subscriber on `customer_accounts.user.deleted` soft-deleting methods + deleting recovery codes for that principal. Unit tests.

### Phase 2 — Portal enrolment API + gate (unregistered)

- **2.1 CustomerMfaPrincipalResolver** [14] — soft-resolves `customerUserService`/`customerSessionService`/`customerRbacService`; loads `CustomerUser` tenant-scoped with `findOneWithDecryption`; returns `MfaProviderUser` or null. Unit tests.
- **2.2 Pending token lib** [15] — `lib/portal-mfa-pending.ts`: sign/verify `customer_mfa_pending` (audience-bound JWT, TTL = `challengeTtlMs`), claims `{ sub, tenantId, orgId, challengeId, step, flow, orgSlug }`, cookie name/path constants (`Path=/api/security/portal/mfa`). Unit tests: wrong audience, expiry, tamper.
- **2.3 PortalMfaGate** [16] — implements `CustomerAuthSecondFactorGate` per the decision table (emergency bypass first) + per-principal failure limiter (`portal-mfa:{tenantId}:{customerUserId}`, env-tunable). Unit test every row. NOT registered in DI.
- **2.4 Enrolment routes** [17] — `api/portal/mfa/{providers,methods,status,provider/[providername],methods/[id],recovery-codes/regenerate}` customer mode: zod validators, cross-site check, rate limits, `portal.security.mfa.manage`, re-auth (password or fresh factor) when principal already has an active method, first-method revocation of other portal sessions, `openApi`. 404 when customer_accounts services unavailable. Unit tests.
- **2.5 TC-SEC-PORTAL-001** [18].

### Phase 3 — Portal challenge + UI, gate switched on

- **3.1 Challenge routes** [19] — `api/portal/mfa/{challenge,prepare,verify,recovery}` (pending auth) completing the session via `issueCustomerSessionResponse` (re-load user, `isActive`/lockout/tenant checks, single-use challenge, clears pending cookie, 401/410/429); pending `step=enroll` support on providers/provider routes (enroll completion issues session).
- **3.2 MfaApiBaseProvider** [20] — `components/mfa-api-context.tsx`; `MfaChallengePanel`, `GenericProviderSetup`, `*ProviderDetails`, `useMfaStatus` read it (default `/api/security/mfa` unchanged). Unit test default path.
- **3.3 Portal pages** [21] — `frontend/[orgSlug]/portal/mfa/challenge`, `.../mfa/setup`, `.../security` (+ `page.meta.ts`), grace-notice widget on `portal:dashboard:sections`, i18n keys (all locales), `yarn generate`.
- **3.4 Register gate** [22] — `customerAuthSecondFactorGate` in `security/di.ts`.
- **3.5 Integration tests** [23] — TC-SEC-PORTAL-002…007, 013, 014, 016.

### Phase 4 — Admin enforcement + reset

- **4.1 Audience enforcement** [24] — validator/API accept `audience`; `security.portal_mfa.manage` path; `EnforcementPolicyForm` Audience select first; list column + filter; `?audience=portal` compliance; allowed-methods options filtered by provider audiences.
- **4.2 Reset** [25] — command `security.admin.portal_mfa.reset`, routes `api/portal/users/[id]/mfa/{status,reset}`, sudo target in `security.sudo.ts`, revokes portal sessions.
- **4.3 Admin widget** [26] — `widgets/injection/portal-user-mfa-section` at `customer_accounts.portal-user.detail:sections`.
- **4.4 Integration tests** [27] — TC-SEC-PORTAL-008…011, 015, 017; extend 014 with last-method-under-enforcement.

### Phase 5 — Passkeys on the portal

- **5.1** [28] — `MfaProviderSetup.audiences?`; passkey declares both, `otp_email` backoffice only; portal rpId resolution (request host if app host or active domain mapping, else env); host label suffix. Unit tests.
- **5.2** [29] — TC-SEC-PORTAL-012 (CDP virtual authenticator, Chromium).

### Phase 6 — Docs

- **6.1** — `packages/enterprise/README.md` Security Bundle bullet "Customer portal MFA"; `packages/enterprise/ROADMP.md`: new **Included** row for customer-portal MFA (PR link) and the "MFA hardening" row narrowed to SMS OTP; spec status → implemented (Release 1) + changelog; docs page under `apps/docs/docs/enterprise/security/` if MFA docs exist there.

## Risks

- Principal filter missed in a service query → cross-principal access. Mitigation: filter-inspection unit test + TC-SEC-PORTAL-016.
- Backoffice MFA regression from service refactor → keep overloads; run security unit + TC-SEC suites at checkpoints.
- Integration tests need a running app with enterprise security enabled; if the env cannot boot, UI verification is recorded as skipped (never blocks).
- Safety checkpoint after ~20 steps: the operator asked for the complete spec unattended, so the run continues past it, logging in NOTIFY.

## External References

none
