# Final gate — r5-ca4a-cart-admin-api

**When:** 2026-12-17T17:21:42Z
**Runner:** local mode (no compose `app` container); turbo tasks run with `--force` (shared turbo cache)
**Head:** a02eb07a04 (origin/main d511691ab8 merged in; no cart change on main since the base)

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass (133/133) |
| `yarn generate --force` | pass, no tracked file changed |
| `yarn build:packages --force` | pass (133/133), again after the main merge |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass (baseline matches) |
| `yarn i18n:check-usage` | pass (advisory unused keys only) |
| `yarn typecheck --force` | pass (134/134) |
| `yarn test --force --continue` | cart 943 pass; failures all pre-existing or outside this diff, listed below |
| `yarn build:app --force` | first run OOM at the default heap; pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` |

Failures in `yarn test` (none in files this PR touches):

- core `TimeEntryDialog — money`, core `formatQuantity` ×2: Polish-locale decimal comma, pre-existing.
- cli `--help never triggers side effects`: Polish-locale CLI message; passes with `LC_ALL=en_US.UTF-8` (123/123).
- cli `module-facts.bc-guard`: jest worker OOM under the 1 GB test heap while the app build ran; passes alone (418/418).
- core `explicit-sort-comparators` and onboarding `onboarding-legal-entity`: fixed on main by #13002; pass after the merge.
- promotions P95 benchmark: timing, failed in the first run only.
- create-mercato-app: bwrap sandbox (`RTM_NEWADDR`) and OMH-071 context budget in the standalone harness, pre-existing.

Card-specific checks:

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/cart test` / `typecheck` | pass |
| `yarn workspace @open-mercato/cart test:pg-integration` (testcontainers) | 13 suites, 93 tests pass |
| core `optimistic-lock-command-coverage command-interceptor-http-coverage module-decoupling moved-ecommerce-modules-compat` | 4 suites, 517 tests pass |
| `yarn check:module-coupling --fail` | 0 new blocking pairs |
| `node scripts/money-check-new-code.mjs --base origin/main` | none outside Money (2 allowlisted, D-CA4a-1) |
| `yarn db:generate` (Step 1.1) | only this migration kept |

Integration (Playwright): `TC-CART-ADM-01-05-admin-api.spec.ts`, STORE-01 and BIND-01-06 not run: no app instance on this shared machine. CI is the first run.
DS/style pass: no UI touched.
