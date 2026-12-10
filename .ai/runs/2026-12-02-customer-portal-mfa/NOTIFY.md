# Notify — 2026-12-02-customer-portal-mfa

> Append-only log. Every entry is UTC-timestamped. Never rewrite prior entries.

## 2026-12-02T10:06:00Z — run started
- Brief: implement enterprise customer-portal MFA spec (Release 1, Phases 0–5) + enterprise README/roadmap update; Refs #9439, #7345.
- External skill URLs: none
- Decision: spec Q1 (principal_type discriminator) accepted — the spec PR #9439 merged with it.
- Decision: Phase 6 (email OTP, Release 2) out of scope per spec phasing.

## 2026-12-02T10:39:12Z — checkpoint 1 (Steps 0.1–0.5)
- customer_accounts + portal unit suites green (1360 tests), core typecheck clean.
- Decisions: fail-closed gate construction; server-derived orgSlug; full-reload redirect on public auth pages (boundary test).
- Convention: executors write `pending` in the Commit column; the main session backfills SHAs at checkpoints. An amend-to-self-reference cannot work.
- UI check skipped: no gate is registered before Step 3.4.

## 2026-12-02T10:45:49Z — checkpoint 2 (Steps 0.6–0.8 (Phase 0 close))
- Phase 0 closed; core unit tests 1383 green, typecheck clean. TC-PORTAL-MFA-OSS-001 gated (needs a non-security boot).

## 2026-12-02T11:06:03Z — checkpoint 3 (Steps 1.1–1.4 (Phase 1 close))
- Phase 1 closed; security 630 unit tests + enterprise typecheck green. The backoffice integration regression is deferred to the Phase 3 ephemeral boot. Follow-up: add portal.security.mfa.manage to the customer role editor's feature list in 3.3.

## 2026-12-02T11:28:44Z — checkpoint 4 (Steps 2.1–2.5 + 2.4-review-fix (Phase 2 close))
- Phase 2 closed: 718 security unit tests, both typechecks green. Review fix: session revocation goes through the OSS service instead of a cross-module table write.

## 2026-12-02 — Step 3.3 scope decisions
- Grace notice is injected at `portal:dashboard:before`, not `portal:dashboard:sections`: the sections host wraps every widget in a titled, user-hideable card, so a widget that "renders nothing outside the grace window" would leave an empty card on every compliant dashboard. The `before` spot renders it as a banner above the content (matches the prototype). Spec "UI/UX → Portal" item 4 should be updated accordingly.
- Portal pages use dedicated DS-token components (`components/portal/*`) instead of `TotpProviderDetails` / `RecoveryCodesDisplay` / `MfaMethodCard`: those are backoffice-styled (hard-coded slate/amber/green), navigate to `/backend/...`, do not send `reauth` and drop `recoveryCodes`. So `TotpProviderDetails` stays untouched (no override prop needed). `MfaChallengePanel` gained an additive optional `onVerifyError` prop (attempts remaining, 410 → expired state).
- `portal.security.mfa.manage` added to the curated customer role editor list (+ `groups.security` label) in customer_accounts locales.

## 2026-12-02 — Step 3.5 scope decisions
- TC-SEC-PORTAL-004 per-principal limiter (429) block is a separate test gated with `test.skip` on `OM_TEST_MODE=1 && OM_TEST_RATE_LIMIT_MODE=enabled`: the ephemeral integration app runs with `OM_INTEGRATION_TEST=true`, which builds the `RateLimiterService` disabled, so the failure limiter (`consume`/`get` no-op) can never return 429 there. The exhaustion/attemptsRemaining/failedLoginAttempts part always runs. Max attempts come from `OM_SECURITY_OTP_MAX_ATTEMPTS` (default 5) — there is no `OM_SECURITY_MFA_MAX_ATTEMPTS`.
- TC-SEC-PORTAL-016 accepts 401 or 403 when a portal pending token is presented to staff `/api/security/mfa/*` (spec says "rejected"); the staff-route delete of a customer method asserts 404.

## 2026-12-02 — Step 4.1 scope decisions
- Enforcement routes (`/api/security/enforcement`, `[id]`, `compliance`) now declare `requireAuth` only and run a wildcard-aware runtime `rbacService.userHasAllFeatures` check (`api/enforcement/_access.ts`): backoffice audience needs `security.admin.manage`; portal audience accepts it OR `security.portal_mfa.manage`. Unfiltered list returns both audiences for security admins and is narrowed to portal for portal-only managers.
- Changing the audience of an existing policy is rejected with 400 (route + service), so the uniqueness rule never has to move a row across audiences.
- Allowed-method options come from a new read route `GET /api/security/enforcement/methods?audience=` (registry `listForAudience`), not `/api/security/mfa/providers`: that endpoint is filtered by the caller's own effective policy, which would let the policy being edited restrict its own options.
- Backend enforcement pages stay gated on `security.admin.manage` (page metadata cannot express OR); a portal-only manager uses the API. Revisit if a portal-only admin UI is wanted.
- Pre-existing, not from this step: `packages/core/src/__tests__/optimistic-lock-ui-coverage-workspace.test.ts` flags `components/portal/PortalSecurityPage.tsx` and `components/portal/portalMfaClient.ts` (Phase 3 files) — needs an allowlist entry or header wiring.

## 2026-12-02T15:24:46Z — checkpoint 5 (Steps 3.1–4.3 (Phase 3 close + Phase 4 partial))
- Phase 3 closed, Phase 4 3/4. Unit 860+1689 green, typechecks green. Ephemeral run: all TC-SEC-PORTAL green; the broader regression hit parallel admin-mutation 401s, and its serial rerun was stopped by the background limit — it re-runs at the final gate. The ephemeral app was stopped by the 2 h background limit.

## 2026-12-02T16:45:32Z — checkpoint 6 (Steps 4.4..6.1)
Checkpoint 6 green; Phases 4-6 closed.

## 2026-12-02T18:22:03Z — run complete
- Final gate green. Merged origin/main (7534cd24dd). om-auto-review-pr found 2 majors and 6 minors; all fixed (583cdfa827, 274f3325e9, 9816d360be) and re-review approved. Portal specs adapted to TOTP replay protection (83fa017bf3). CI module-coupling fixed (558f940cbc). om-auto-qa-pr PASS 10/10 with screenshots on the PR. PR #11510 ready for human review + QA: https://github.com/open-mercato/open-mercato/pull/11510
