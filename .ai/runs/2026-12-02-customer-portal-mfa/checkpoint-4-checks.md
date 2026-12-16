# Checkpoint 4 — Steps 2.1–2.5 + 2.4-review-fix (Phase 2 close)

- **Recorded:** 2026-12-02T11:28:44Z
- **Steps:** 2.1–2.5 + 2.4-review-fix (Phase 2 close) (5d6b68537e..c3c12a2342)
- **Touched areas:** security resolver/pending token/gate/limiter/enrolment routes, TC-SEC-PORTAL-001, customer_accounts session service

| Check | Result |
|---|---|
| `npx jest src/modules/security` (packages/enterprise) | pass — 68 suites, 718 tests (17 DB-only skipped) |
| `tsc --noEmit` packages/enterprise + packages/core | pass |
| `customerSessionService.test.ts` (new `revokeOtherUserSessions`) | pass |
| TC-SEC-PORTAL-001 | typechecked; it runs at the Phase 3 ephemeral-app checkpoint |
| UI verification | skipped — Phase 2 is API-only. |

Review fix 2.4-review-fix (c3c12a2342): the enrolment route wrote `customer_user_sessions` from the security module. It now calls the additive OSS `customerSessionService.revokeOtherUserSessions(userId, keepSessionId)`.

Accepted executor decisions:
- The resolver is registered in DI now; the gate is still unregistered.
- An unresolvable principal makes the gate fail closed (503).
- The limiter fails open when platform rate limiting is disabled; the per-challenge attempt cap still applies.
- Passkey re-auth falls back to the password in Release 1.
- Re-auth also returns 429 once the failure budget is exhausted.
- `otp_email` is filtered from portal providers in Step 5.1.
