# Checkpoint 1 — Steps 1.1–2.2

**When:** 2026-12-18T13:27:59Z
**Runner:** local mode (no compose `app` container for this worktree)
**Worktree:** .ai/tmp/om-auto-create-pr-loop/r5-ca5-cart-abandonment-codes-20261218-141309 on feat/r5-ca5-cart-abandonment-codes

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/cart test` | pass — 50 suites, 993 tests (14 real-PG suites skipped without `OM_PG_INTEGRATION`) |
| `yarn workspace @open-mercato/cart typecheck` | pass |
| `yarn workspace @open-mercato/cart test:pg-integration` (testcontainers Postgres 16, throwaway) | pass — 15 suites, 110 tests, the new `sweepers.realCommands.integration.test.ts` (7) included |
| `yarn workspace @open-mercato/core test moved-ecommerce-modules-compat module-decoupling` | pass — 2 suites, 505 tests |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn money:check-new-code` | pass — no finding |

UI: none touched; browser checks skipped (no UI in this card).
Diff size: ~200 code lines, ~1,020 test lines (split line R2: 350 / 1,200).
