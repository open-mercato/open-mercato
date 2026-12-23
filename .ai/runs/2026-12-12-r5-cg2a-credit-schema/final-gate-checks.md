# Final gate — r5-cg2a-credit-schema

**Time:** 2026-12-12T13:48:34Z · **Runner:** local (no compose `app` container; host locale `pl_PL.UTF-8`, load average ~19 from parallel agents) · **Head:** efb8435308

| # | Command | Result |
|---|---|---|
| 1 | `yarn build:packages` | ✅ |
| 2 | `yarn generate` | ✅ (`encryption.ts`, `privacy.ts` discovered; no tracked change) |
| 3 | `yarn build:packages` | ✅ |
| 4 | `yarn i18n:check-sync` | ✅ |
| 5 | `yarn i18n:check-values --baseline` | ✅ |
| 6 | `yarn i18n:check-usage` | ✅ |
| 7 | `yarn typecheck` | ✅ |
| + | `yarn lint` | ✅ |
| 8 | `yarn test` | ⚠️ exit 1. Every failure is environmental and outside this diff (see below). `@open-mercato/customer-groups`: 382 passed / 18 skipped (pg suites gated) |
| 9 | `yarn build:app` | ✅ |

## `yarn test` failures (none in a touched package)

- `@open-mercato/promotions`: `evaluation-engine-performance` P95 158 ms vs a 150 ms budget (timing under load; turbo stopped here, so the rest ran with `turbo run test --continue --filter=!@open-mercato/promotions`).
- `@open-mercato/core`: `formatQuantity` ×2 and `TimeEntryDialog — money`. These expect `0.125` and get `0,125` (host locale `pl_PL`). All other core tests pass: 37624 passed, including the four guards this PR touches.
- `@open-mercato/cli`: the `module-facts BC resolve guard` build-time budget took 105.7 s against a limit of 90 s (timing under load).
- `create-mercato-app`: harness evidence tests fail with `bwrap: setting up uid map: Permission denied` (sandbox).

This PR changes only `packages/customer-groups`, two core guard test files, the core compat snapshot, and docs. CI runs once the PR is ready (drafts are refused by the workflow) and is the authoritative signal.

## Additional targeted checks
- `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/customer-groups test:pg-integration`: 5 suites, 19 tests ✅ (testcontainers postgres:16)
- Core guards: privacy-table-coverage, optimistic-lock-editable-entities, record-locks-coverage, moved-ecommerce-modules-compat ✅
- `yarn money:check-new-code` ✅; `yarn db:generate` for customer_groups reports `no changes` ✅

## Integration suite (Playwright)
Left to CI (`ephemeral-integration`). This PR adds no HTTP route, page or UI; the behaviour it adds is exercised by the real-Postgres suites above.

## Design-system / style pass
Skipped: no UI or style files in the diff.
