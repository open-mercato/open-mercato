# Checkpoint 1 — Steps 1.1–1.5

**When:** 2026-12-19T18:21:35Z · **Head:** 767d916277 · **Runner:** local mode (no compose app container), Node 24

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/cart test` (jest, unit) | ✅ 51 suites, 1063 passed, 109 skipped (real-PG suites skip without OM_PG_INTEGRATION) |
| `yarn workspace @open-mercato/cart typecheck` | ✅ |
| `yarn generate` | ✅ no tracked diff |
| `yarn i18n:check-sync` | ✅ |

Notes:
- Seven hand-built unit-test containers now answer `customerGroupsService` with `undefined` (the documented "not registered" degrade); `tryResolve` rethrows a plain `Error` from a fake container.
- No UI touched; no screenshots.
