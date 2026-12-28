# Checkpoint 1 — Steps 1.1–1.5

**Timestamp:** 2026-12-17T13:03:26Z
**Head:** 037f8c1a8d
**Runner:** local mode (no compose `app` container), worktree `.ai/tmp/om-auto-create-pr-loop/r5-cg7-approval-routes-20261217-134220`

| Check | Result |
|---|---|
| `yarn build:packages` → `yarn generate` → `yarn build:packages` (fresh worktree) | pass |
| `yarn generate` after the routes | pass; the seven routes appear in `apps/mercato/.mercato/generated/openapi.generated.json` and `modules.runtime.generated.ts`; no tracked drift |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass |
| `yarn workspace @open-mercato/customer-groups test` | pass — 60 suites, 742 tests (57 real-Postgres tests skipped without `OM_PG_INTEGRATION`) |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs (`customer_accounts` declared in `optionalRequires`) |
| `yarn i18n:check-sync` / `i18n:check-usage` / `i18n:check-values --baseline` | pass / pass (no new key unused) / pass |
| core guards (`npx jest src/__tests__/` in packages/core: optimistic-lock-command-coverage unchanged, moved-ecommerce-modules-compat, declared-feature-guards, feature-policy-authorization-coverage, module-decoupling, custom-write-mutation-guard-*, …) | pass — 58 suites, 970 tests |
| `auth/__tests__/acl-feature-catalog.i18n.test.ts` | pass |

UI: none in this step (API only); no browser pass.
