# Checkpoint 1 — Steps 1.1 … 2.1

**Timestamp:** 2026-12-23T16:43:23Z
**Steps covered:** 1.1, 1.2, 1.3, 1.4, 1.4-review-fix, 1.5, 2.1 (39a5526992 … 4ca497e8fc)
**Touched areas:** checkout spec; checkout entities + migration Migration20261223161355_checkout + snapshot; privacy/data-exit; validators; link/template commands (link settings); new checkout.cartTemplate.* commands; link API cartTemplateLines; i18n ×5.
**Runner:** local mode (no compose app container used), Node 24.

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/checkout test` | pass — 1351 passed, 40 skipped, 0 failed |
| `yarn workspace @open-mercato/checkout typecheck` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn money:check-new-code` | pass |
| R8 guards (core `optimistic-lock-command-coverage`, `command-interceptor-http-coverage`) | pass — 12/12, no new rows needed |
| UI verification | skipped — no UI touched in this window |

Main-session review: `createLinkSchema` / `createTemplateSchema` kept as Zod objects (the executor had turned them into `z.preprocess` pipes, a type change of exported schemas); the simple-checkout `pricingMode` default moved into the commands (`withSimpleCheckoutPricingDefault`). A template update that sends only a flat rate is now checked against the stored gateway (1.4-review-fix).
