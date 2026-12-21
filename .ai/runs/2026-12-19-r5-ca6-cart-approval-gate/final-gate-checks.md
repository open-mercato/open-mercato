# Final gate — r5-ca6-cart-approval-gate

**When:** 2026-12-19T21:10Z · **Head:** 50c1645471 (origin/main with CA8 #13312 merged in at 884aa1b980) · **Runner:** local mode (no compose `app` container), Node 24, turbo tasks with `--force`

Checkpoint 2 (Steps 2.1–2.6) is subsumed by this gate.

| Check | Result |
|---|---|
| `yarn build:packages` → `yarn generate` → `yarn build:packages` | ✅ ✅ ✅ (generate leaves no tracked diff) |
| `yarn i18n:check-sync` | ✅ |
| `yarn i18n:check-values --baseline` | ✅ baseline matches |
| `yarn i18n:check-usage` | ✅ (advisory unused-key count only; the new `cart.optionalRequires.customer_groups` key is not listed) |
| `yarn typecheck` | ✅ 135/135 |
| `yarn test` (`turbo run test --continue`) | ⚠️ 129/132 tasks green; cart 1133 passed. 3 failing tasks are pre-existing and outside this diff: `@open-mercato/cli` (`mercato.test.ts` Polish-locale strings, passes 184/184 with `LANG=en_US.UTF-8`; `module-facts.bc-guard` CPU cap), `@open-mercato/core` (`warranty_claims/quantity.test.ts`, `staff/TimeEntryDialog.test.tsx` decimal comma, pass 88/88 with `LANG=en_US.UTF-8`), `create-mercato-app` (harness sandbox runner cases, bwrap) |
| `yarn build:app` | ✅ with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` (first try OOM'd at the default heap during type check) |
| `yarn workspace @open-mercato/cart test:pg-integration` (`OM_PG_INTEGRATION=1`, own testcontainers) | ✅ 21 suites, 156 tests (includes the new approvalGate pool-exhaustion ×2, approvalGate.realCommands, lockVsLineMutation, loginMergeVsLock, and CA8's suites) |
| `yarn check:module-coupling --fail` | ✅ 0 new blocking pairs |
| `yarn workspace @open-mercato/core test moved-ecommerce-modules-compat module-decoupling` | ✅ 505 passed |
| `yarn money:check-new-code` | ⚠️ advisory (exit 0): three `goodsGrossExact: string` function parameters in `lib/approvalGate.ts`, read from the existing `totals.grandTotalGrossAmountExact` contract; no field or column added |
| Playwright `TC-CART-APR-01` (new), `TC-CART-CONC-01-05`, `CONC-06-08`, `ADM-01-05` | ⏭️ not run locally: no running app, and the only local database is the shared dev database. CI's ephemeral integration job is the first run. The new spec typechecks with the cart package. |
| Design-system pass | ⏭️ no UI in this change |
