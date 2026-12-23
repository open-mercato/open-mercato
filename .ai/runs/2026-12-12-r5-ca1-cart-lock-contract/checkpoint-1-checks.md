# Checkpoint 1 — Steps 1.1–2.4

**Recorded:** 2026-12-12T12:47:05Z
**Head:** 2e04ebaea3
**Runner:** local mode (no compose `app` container)

## Targeted validation

| Check | Result |
|---|---|
| `npx tsc --noEmit -p packages/cart/tsconfig.json` | pass, no errors |
| `yarn workspace @open-mercato/cart test` | pass — 34 suites passed, 4 skipped (pg-gated); 599 passed, 29 skipped |
| `yarn workspace @open-mercato/cart test:pg-integration` | pass — 5 suites, 30 tests (ENC-01 migration, Migration20261027113555, promotionContext, statusTransitionRaces (CA0), promotionWritesVsLock real commands (CA0b)) |
| `yarn generate` | run after Step 2.1 (new event id); registry lists `cart.lock.extended` |
| `yarn db:generate` | run at Step 1.1; only `alter table "carts" add "lock_purpose" text null;` kept, unrelated forms/query_index/wms output discarded |

## Size against the split rule

Packages diff vs origin/main after Step 2.4: +405 code lines (migration snapshot and migrations included), +855 test lines. Budget about 400 / 900, split threshold about twice that. No split.

## UI

Skipped: no UI surface in this step (commands, sweeper, migration only).
