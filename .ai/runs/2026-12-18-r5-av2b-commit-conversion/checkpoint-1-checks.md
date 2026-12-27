# Checkpoint 1 — Steps 1.1–1.5

**When:** 2026-12-18T10:16:51Z
**Runner:** local mode (no compose `app` container), Node 24.16.0
**Head:** 573ae1bbf7

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/availability test` | pass — 185 passed, 36 skipped (PG suites gated by OM_PG_INTEGRATION) |
| `yarn workspace @open-mercato/availability typecheck` | pass |
| `yarn workspace @open-mercato/core jest --config jest.config.cjs src/modules/wms` | pass — 1439 passed, 45 skipped |
| `yarn workspace @open-mercato/core jest ... notification-channel-eligibility category-labels-coverage moved-ecommerce-modules-compat` | pass — 488 passed |
| `yarn i18n:check-sync` | pass |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs (after declaring `optionalRequires: ['notifications', 'sales']`) |
| `node --test apps/docs/__tests__/notification-registry.test.mjs` | fail — pre-existing only: `customer_groups.credit.reinstatement_refused` is not documented on main (bot PR #13081). The new `availability` row and the count (97) match. |

UI: skipped — no UI change in Steps 1.1–1.5 (notification type only).
