# Checkpoint 1 — Steps 1.1–2.3

Runner: local mode (no compose `app` container). Node 24. Worktree `fix/r5-cg5b-order-credit-lifecycle-proofs`.

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test orderCreditLifecycle` | pass — 29 tests (after Step 2.3; 33 with the cache cases before it) |
| `yarn workspace @open-mercato/customer-groups test` (full) | 1 failure, pre-existing: `CustomerGroupTermsSection.test.tsx` "falls back safely to dot decimals" expects `1234.5`, gets `1234,5` under this machine's Polish locale; passes with `LANG=en_US.UTF-8` (32/32). Untouched file. 1020 other tests pass |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass (tests excluded by the package tsconfig; the unit test file also checked with a temporary tsconfig: no errors) |
| `yarn workspace @open-mercato/customer-groups test:pg-integration` (testcontainers, throwaway `postgres:16`) | pass — 11 suites, 87 tests; `-t "order credit lifecycle"`: 9 passed (2 on main + 7 new) |
| `yarn workspace @open-mercato/core test module-decoupling moved-ecommerce-modules-compat` | pass — 505 tests |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn test:integration:ephemeral "TC-CGRP-041\|TC-CGRP-8406"` (one-shot, `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`) | pass — 5/5 (TC-CGRP-041 a, b, c; TC-CGRP-8406 1 and 2 cycles). The first attempt failed in the app build (out of memory under parallel load); the retry with the larger heap passed |
| Negative control, first attempt: TC-CGRP-041 with the flush call commented out (not committed) | pass 3/3, but **not valid**: locally the CLI loads `apps/mercato/.env`, which sets `ENABLE_CRUD_API_CACHE=false`, so the list was never cached (no `x-om-cache` header; found when the hit assertion failed on the next run) |
| Valid control: head `af01438a41` (no flush) with `ENABLE_CRUD_API_CACHE=true` exported | **pass — 5/5**; every primed read of `GET …/credit-accounts?id=` answered `x-om-cache: hit`, and every poll after a transition showed the new exposure. The stale-list defect does not reproduce |
| Run without the exported flag at `af01438a41` | 3 TC-CGRP-041 failures on the `x-om-cache: hit` assertion only (cache off locally), TC-CGRP-8406 2/2 |

## Negative control analysis

`makeCrudRoute` runs `hooks.afterList` on a cache hit (`packages/shared/src/lib/crud/factory.ts`, cache-hit branch, `await opts.hooks?.afterList?.(payload, …)`), and the credit-account `afterList` (`api/customer-groups/credit-accounts/crud.ts`) recomputes `exposure` / `available` from the ledger for every row. A lifecycle pass writes only ledger rows. So no cached field can go stale, and the flush was a no-op. Step 2.3 removed it, corrected the spec, and made TC-CGRP-041 assert that the primed read is `x-om-cache: hit`.

UI: no UI file changed; no browser screenshots (API-level Playwright spec only).
