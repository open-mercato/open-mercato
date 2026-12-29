# Checkpoint 1 — Steps 1.1–2.3

**Timestamp:** 2026-12-16T09:31:47Z
**Head:** b83ffb8e71
**Runner:** local mode (no compose `app` container), Node 24.16.0, worktree `.ai/tmp/om-auto-create-pr-loop/r5-cg3a-credit-admin-api-20261216-095255`

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test` | pass — 41 suites, 544 tests (38 real-Postgres tests skipped without `OM_PG_INTEGRATION`) |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass |
| `yarn workspace @open-mercato/customer-groups test:pg-integration` (testcontainers) | pass — 6 suites, 39 tests (CG1, CG2a, CG2b suites + the new reserve/`updated_at` case) |
| `yarn workspace @open-mercato/core test record-locks-coverage optimistic-lock-command-coverage optimistic-lock-editable-entities command-interceptor-http-coverage acl-feature-catalog.i18n moved-ecommerce-modules-compat` | pass — 6 suites, 530 tests |
| `yarn generate` | pass — `command-loaders.generated.ts` lists `customer_groups.credit_account.update` |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key count is pre-existing) |
| `yarn money:check-new-code` | pass; `.ai/money-allowlist.json` unchanged |
| `yarn check:module-coupling --fail` | pass |

UI: none touched (API-only step); browser checks skipped by design.
