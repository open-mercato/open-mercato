# Checkpoint 1 — Steps 1.1–1.5

**Time:** 2026-12-22T15:10:24Z
**Runner:** local (no compose `app` container)
**Head:** 6cc9400169

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/checkout typecheck` | pass (exit 0) |
| `yarn workspace @open-mercato/cart typecheck` | pass (exit 0) |
| `packages/checkout: npx jest` | pass — 91 suites, 1199 tests (37 skipped: real-Postgres suites without a DB) |
| `packages/cart: npx jest` | pass — 53 suites, 1147 tests (156 skipped: real-Postgres suites) |
| `yarn db:generate` | one checkout migration kept; unrelated core output (communication_channels, forms, query_index, wms) deleted |

UI: none touched; browser pass skipped (API-only card).
Integration: TC-CHKT-057 adjusted for the additive `costGross`/`deliveryDiscount`; Playwright runs at the final gate.
