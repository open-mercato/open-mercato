# Checkpoint 6 — Steps 4.4..6.1

- **Recorded:** 2026-12-02T16:45:32Z
- **Steps:** 4.4..6.1 (62db9776f8..9eafbe98f4)
- **Touched areas:** enterprise security (portal passkeys, admin enforcement/reset tests), docs, README, roadmap, spec

| Check | Result |
|---|---|
| `npx jest src/modules/security` (packages/enterprise) | pass — 79 suites, 874 tests (17 DB-only skipped) |
| `tsc --noEmit` packages/enterprise | pass |
| Integration TC-SEC-PORTAL-008…012, 014, 015, 017 (ephemeral app, `--workers=1`) | pass after `9eafbe98f4`. TC-012 used the wrong passkey button label. TC-015's policy form needs a superadmin session, because the tenant picker lists tenants only for superadmins (existing behaviour). |
| UI screenshots | taken by the `om-auto-qa-pr` evidence pass after the final gate |
