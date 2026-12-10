# Checkpoint 3 — Steps 1.1–1.4 (Phase 1 close)

- **Recorded:** 2026-12-02T11:06:03Z
- **Steps:** 1.1–1.4 (Phase 1 close) (5aad1ef112..6d4d98ea71)
- **Touched areas:** security entities/migration/snapshot, MfaService/MfaVerificationService/MfaEnforcementService/MfaAdminService, validators, acl/setup, subscribers, core auth i18n

| Check | Result |
|---|---|
| `npx jest src/modules/security` (packages/enterprise) | pass — 62 suites, 630 tests (17 DB-only skipped), including `mfa-principal-filter-coverage` (empty allowlist; it catches removed filters) |
| `tsc --noEmit` packages/enterprise | pass |
| `npx jest src/modules/auth` (packages/core; ACL feature catalog i18n) | pass — 1275 tests |
| `yarn generate` + i18n sync (executor, pre-commit) | pass |
| Backoffice TC-SEC-001…015 regression (spec step 13) | deferred to the Phase 3 checkpoint. That is when the ephemeral app (`yarn test:integration:ephemeral:start`) boots, with the migration applied to the ephemeral DB only. |
| UI verification | skipped — no UI touched in Phase 1. |

Executor decisions accepted:
- Feature labels live in `core/auth/i18n` (the ACL catalog convention).
- `resetUserMfa` keeps its old behaviour; `resetPrincipalMfa` also expires challenges.
- `getPolicyById`/`deletePolicy` are backoffice-only until Step 4.1.
- `audit.ts` is a password-change notification subscriber, so it got a guard instead of a field.

Follow-up: the customer role editor (`customer_accounts/backend/.../roles/[id]/page.tsx`) hard-codes its portal feature list. `portal.security.mfa.manage` is added in Step 3.3.
