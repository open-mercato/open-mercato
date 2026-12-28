# Checkpoint 1 — Steps 1.1–1.5

**Timestamp:** 2026-12-19T18:36:05Z · **Head:** 41e4cf33ff · **Runner:** local mode (no compose `app` container), Node 24

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test` | pass — 75 suites / 961 tests (9 PG suites skipped without `OM_PG_INTEGRATION`) |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass |
| `yarn generate` | pass — subscriber `customer_groups:credit-limit-exceeded-notification` and worker `customer_groups:credit-exposure-audit` discovered |
| `yarn money:check-new-code` | pass — no new monetary fields outside Money/MoneyColumns |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-usage` | advisory only (exit 0), pre-existing unused-key backlog |

UI: no screen changed in Steps 1.1–1.5 (notification card content only); browser QA batched at the final gate.
