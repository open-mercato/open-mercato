# Checkpoint 1 — Steps 1.1–1.6

**Runner:** local mode (no compose `app` container), worktree `.ai/tmp/om-auto-create-pr-loop/r5-sa4c-order-transition-fence-20261218-102327`, branch `feat/r5-sa4c-order-transition-fence`, head `ba02af221c`. Recorded 2026-12-18T09:43:51Z.

| Command | Result |
|---------|--------|
| `yarn workspace @open-mercato/core test src/modules/sales` | ✅ 258 suites passed (11 env-gated skipped), 3036 tests passed |
| `npx tsc --noEmit -p packages/core/tsconfig.json` | ❌ first run: `deliverInline` not on the module emitter's `EmitOptions` → fixed in Step 1.6; ✅ rerun clean |
| `yarn db:generate` | ✅ sales: only the two `sales_orders` columns kept; unrelated communication_channels / forms / query_index / wms drift and the snapshot churn (collation keys, column order) deleted; sales snapshot = main + the two columns |
| `jest src/modules/sales/__tests__/data-exit.test.ts` | ✅ (passes with and without the two allowFields; added for export completeness) |

UI: not touched (no browser pass). Real-Postgres and Playwright suites come in Steps 2.4/2.5.
