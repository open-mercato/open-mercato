# Checkpoint 2 — Steps 2.1–3.2

**Timestamp:** 2026-12-19T19:06:29Z · **Head:** aa83c3a5ee · **Runner:** local mode (no compose `app` container), Node 24

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test` | pass — 76 suites / 974 tests (10 PG suites skipped without `OM_PG_INTEGRATION`) |
| `yarn workspace @open-mercato/customer-groups test:pg-integration` | pass — 11 suites / 80 tests (the new `creditExposureAudit.integration.test.ts` has 3) |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass (after 2.1, 2.2, 2.3 and 2.4) |
| `yarn workspace @open-mercato/core test moved-ecommerce-modules-compat notification-channel-eligibility module-decoupling` | pass — 3 suites / 508 tests |
| `node --test apps/docs/__tests__/notification-registry.test.mjs` | pass — 7/7 (count 2 of 99) |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn money:check-new-code` | pass |
| `yarn i18n:check-sync` / `i18n:check-values --baseline` / `i18n:check-usage` | pass / baseline matches / advisory exit 0 |

UI: no screen changed; TC-CGRP-040 is API-only. Browser QA (bell card, Credit tab on companies-v2 and people-v2, upgrade banner) runs at the final gate in an ephemeral app with its own database.
