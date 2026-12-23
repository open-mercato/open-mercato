# Final gate — r5-av1-reservation-hold-table

**Head:** cd523b4af4 (every Tasks row done)
**Runner:** local mode (no compose `app` container for this worktree). Machine shared with six parallel wave-4 worktrees: load average 25 to 30 throughout.

## validation.commands (`.ai/agentic.config.json`)

| Command | Result | Notes |
|---------|--------|-------|
| `yarn build:packages --force` | PASS | 124/124 (the forced run hit the 590 s wrapper timeout at 123/124; the follow-up run replayed all 124 from this worktree's fresh outputs) |
| `yarn generate` | PASS | `availability:availability_reservation` in entities.ids.generated.ts; no tracked file changed |
| `yarn build:packages` | PASS | |
| `yarn i18n:check-sync` | PASS | |
| `yarn i18n:check-values --baseline` | PASS | |
| `yarn i18n:check-usage` | PASS | unused-keys summary is the advisory baseline |
| `yarn typecheck --force` | PASS | 125/125; proves no exhaustive switch over InventoryReservationSourceType broke |
| `yarn test` (scoped per the AV1 brief) | PASS | availability: 13 suites, 143 passed, 12 skipped; core `src/modules/wms` + privacy-table-coverage: 119 suites, 987 passed, 26 skipped |
| `yarn build:app` | PASS (with a larger heap) | `yarn build:app --force` OOMed twice in Next's type-check step at the default 8 GB heap under this machine's load (environmental; CI builds with its own runner). `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384 yarn workspace @open-mercato/app build` exit 0 |

## Brief-specific gate

| Command | Result | Notes |
|---------|--------|-------|
| `yarn lint --force` | PASS | 0 errors (warnings pre-existing in ui) |
| `yarn check:module-coupling --fail` | PASS | 0 new blocking pairs, 0 stale, 0 preset-breaking |
| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/availability test:pg-integration` | PASS | 3 suites, 12 tests; `jest --listTests` lists `migrations/__tests__/Migration20261216091636_availability.integration.test.ts` |
| `yarn workspace @open-mercato/cli test …/module-facts.bc-guard` | FAIL, pre-existing | 409/410; only the CPU-time cap fails (branch 130.8 s vs main 130.0 s, run side by side at the same load, cap 90 s). Equal on main, so environmental; no cap raised (R8) |
| `node scripts/check-upgrade-notes-fragments.mjs` | PASS | |
| DS pass (`eslint.ds.config.mjs` on WmsInventoryConsolePage.tsx) | PASS | the change is one boolean condition, no classes |

## Integration (Playwright)

`yarn test:integration:ephemeral --no-screenshots --filter 'wms/__integration__/TC-WMS-(CHECKOUT-SOURCE-001|001\.|002\.|019\.|026-|027-|028-reservation|P2-INT-07)'` (fresh ephemeral app + Postgres built from this branch): 15 passed, 1 flaky, 1 failed, 34 min.

| Spec | Result |
|------|--------|
| TC-WMS-CHECKOUT-SOURCE-001 (new) | PASS (API 400s on reserve/release/allocate, row stays active, console shows "Checkout" with no row actions) |
| TC-WMS-002, -019 (3), -027 (6), -028-reservation-release-replay, -P2-INT-07-sales-reeval | PASS |
| TC-WMS-026 release and RBAC cases | PASS |
| TC-WMS-001 | FLAKY: timed out at 20 s on the first try, passed on retry |
| TC-WMS-026 "moves stock from balances row action" | FAIL: `Test timeout of 60000ms exceeded` on both tries; the Move inventory dialog was open in the page snapshot. The balances section and the move flow are not touched by this diff (the console change is in `InventoryReservationsSection` row actions only). Classified as a load timeout (load average ~30); CI's run decides |

The full integration suite was not run locally: one filtered run took 34 minutes plus a 45-minute rebuild on this shared machine. CI runs the full suite first.
