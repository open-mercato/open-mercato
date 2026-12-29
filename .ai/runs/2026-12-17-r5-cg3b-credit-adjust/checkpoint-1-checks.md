# Checkpoint 1 — r5-cg3b-credit-adjust

**Timestamp:** 2026-12-17T11:10:00Z
**Steps covered:** 1.1–2.2 (all Steps)
**Runner:** local mode (no compose `app` container), Node 24.16.0

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test` (whole package) | pass — 704 passed, 57 real-Postgres skipped |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass |
| `tsc` over the new unit-test files (the package tsconfig excludes `__tests__`) | pass |
| `yarn workspace @open-mercato/customer-groups test:pg-integration` (testcontainers, own DB) | pass — 8 suites, 58 tests (CG2a/CG2b/CG3a/CG6 suites unchanged) |
| core guards: command-interceptor-http-coverage, optimistic-lock-command-coverage, record-locks-coverage, acl-feature-catalog.i18n, moved-ecommerce-modules-compat | pass — 5 suites, 498 tests |
| `yarn money:check-new-code` | pass — no new money field outside Money/MoneyColumns |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, `yarn i18n:check-usage` | pass (usage: advisory unused-key count only; none of this PR's keys) |
| `yarn generate` | pass — route, openApi and the `customer_groups.credit.adjust` command loader registered |

UI: none touched; no browser checks.
