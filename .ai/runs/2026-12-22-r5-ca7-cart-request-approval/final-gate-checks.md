# Final gate — r5-ca7-cart-request-approval

- Runner: local mode (no compose `app` container). Worktree `.ai/tmp/om-auto-create-pr-loop/r5-ca7-cart-request-approval-20261222-113003`, branch `feat/r5-ca7-cart-request-approval`, head `94b6cedd7e` (every Tasks row done).
- Turbo tasks run with `--force` (shared cache); exit codes captured unpiped.

| # | Command | Result |
|---|---------|--------|
| 1 | `yarn build:packages --force` | pass |
| 2 | `yarn generate --force` | pass, no tracked diff |
| 3 | `yarn build:packages --force` | pass |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass |
| 6 | `yarn i18n:check-usage` | pass |
| 7 | `yarn typecheck --force` | pass (all 133 packages) |
| 8 | `yarn test --force --continue` | 127/132 tasks pass; 5 fail, all pre-existing / environmental (below) |
| 9 | `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384 yarn build:app --force` | pass |

Failures in row 8, none in a file this PR touches:
- `@open-mercato/core` 3 tests (`warranty_claims/__tests__/quantity.test.ts` ×2, `staff/.../TimeEntryDialog.test.tsx`), `@open-mercato/customer-groups` 1 (`CustomerGroupTermsSection.test.tsx`), `@open-mercato/cli` 2 in `mercato.test.ts`: Polish system locale (decimal comma, translated CLI strings). Re-run under `LANG=en_US.UTF-8`: all pass (core 135/135, customer-groups 32/32, cli 196/196).
- `@open-mercato/cli` `module-facts.bc-guard.test.ts`: known CPU-time cap under full-gate load.
- `@open-mercato/promotions` `evaluation-engine-performance.test.ts`: P95 150.23 ms vs 150 ms budget under load; re-run alone passes.
- `create-mercato-app` 86 harness tests: `bwrap` cannot set up namespaces in this sandbox (known).

Targeted checks:
- `@open-mercato/cart` test: 1273 passed, 173 skipped (PG suites, opt-in). Cart typecheck pass.
- `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/cart test:pg-integration` (own testcontainers): 22 suites, 174 tests pass (run after Step 3.1; no code change since).
- Core guards `optimistic-lock-command-coverage`, `command-interceptor-http-coverage`, `moved-ecommerce-modules-compat`, `module-decoupling`: pass (inside the full core run).
- `yarn db:generate`: `cart: no changes`. Unrelated pre-existing drift in communication_channels, forms, query_index, wms discarded.
- `yarn check:module-coupling --fail`: 0 new blocking pairs.
- `yarn money:check-new-code` (advisory): 1 finding, `lib/approvalGate.ts:171 goodsGrossExact: string` — a parameter carrying the existing `Cart.goodsGrossExact` column value into `createMoney`; no new field.
- `node --test apps/docs/__tests__/module-dependencies.test.mjs`: 2/2 pass. `yarn agents:check-budget`: pass.
- Integration (Playwright): not run locally (no running app); CI is the first run of TC-CART-APR-03-11, TC-CART-BIND-01-06, TC-CART-ADM-01-05, TC-CART-APR-01, TC-CART-SWEEP-01-04.
- Design-system pass: not applicable (no UI change).
