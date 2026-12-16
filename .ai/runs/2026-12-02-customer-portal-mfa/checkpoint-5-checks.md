# Checkpoint 5 — Steps 3.1–4.3 (Phase 3 close + Phase 4 partial)

- **Recorded:** 2026-12-02T15:24:46Z
- **Steps:** 3.1–4.3 (Phase 3 close + Phase 4 partial) (bd42afe2c4..3ddf7f8cbd)
- **Touched areas:** security portal challenge routes, MFA component API base, portal pages + grace widget, gate DI, integration specs, enforcement audience API/UI, portal MFA reset command/routes/widget, core optimistic-lock guard allowlist, customer role editor

| Check | Result |
|---|---|
| `npx jest src/modules/security` (packages/enterprise) | pass — 79 suites, 860 tests (17 DB-only skipped) |
| `npx jest src/modules/customer_accounts src/modules/portal src/__tests__` (packages/core) | pass — 172 suites, 1689 tests |
| `tsc --noEmit` packages/enterprise + packages/core | pass |
| Ephemeral app (security enabled, built at d7440d8511) — `TC-SEC-PORTAL-*` | pass — 001–007, 013 (TOTP + recovery UI), 014 (security page UI), 016; 004's limiter 429 case is skipped (the integration app runs with rate limiting disabled) |
| Ephemeral regression: security + customer_accounts + portal `__integration__` (workers=3) | 120 passed, 24 failed, 2 flaky. Almost every failure is `getAuthToken('admin') → 401` from a test that mutates the shared admin while running in parallel. The admin login was 200 right after the run. The serial rerun of the failed specs was cut off by the 2 h background limit with no output. It is re-run at the final gate on a fresh ephemeral build. |
| UI | the portal challenge, security and setup pages were driven by TC-SEC-PORTAL-013/014 (pass). PR screenshots come in the QA pass. |

Review fixes: 3.5-review-fix (TC-013 hydration wait + "Log In" label), 3.3-review-fix (optimistic-lock workspace allowlist for the portal self-service MFA files).

Accepted decisions:
- The grace notice is injected at `portal:dashboard:before`; `:sections` wraps widgets in hideable cards, which would leave an empty card.
- The portal uses its own components instead of the backoffice provider details.
- Recovery codes are under "More options".
- Portal enforcement policies can be managed via the API with `security.portal_mfa.manage` alone; the backend pages still require `security.admin.manage`.
- The audience of an existing policy cannot be changed (400).
- Reset reason is capped at 500 characters.
- A "Not enrolled" neutral badge is shown when MFA is optional.
