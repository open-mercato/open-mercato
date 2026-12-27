# Final gate

**Date:** 2026-12-16
**Head:** 6c672ea1c1 (code), run-folder commits after it
**Runner:** local mode (no compose `app` container used); worktree `.ai/tmp/om-auto-create-pr-loop/r5-ca2b-cart-trusted-path-20261216-095448`, branch `feat/r5-ca2b-cart-trusted-path`, verified with `pwd` / `git branch --show-current` before each run. Turbo tasks ran with `--force` (the turbo cache is shared across worktrees). Exit codes were captured unpiped. Machine load average was 20–32 throughout (other wave-4 runs in parallel).

## `validation.commands`

| # | Command | Result |
|---|---|---|
| 1 | `yarn build:packages --force` | pass — 124/124 tasks |
| 2 | `yarn generate --force` | pass — no tracked drift |
| 3 | `yarn build:packages --force` | pass — 124/124 tasks |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass — baseline matches |
| 6 | `yarn i18n:check-usage` | exit 0 — 9719 unused keys, advisory, pre-existing on `main` |
| 7 | `yarn typecheck --force` | pass |
| 8 | `yarn test` (`--force`, then `--continue`; the `test` task is `cache: false`) | exit 1 — 120/124 tasks pass, including `@open-mercato/cart` (695 passed, 69 PG-skipped) and `@open-mercato/ui` (4727). The 4 failing tasks are host noise in packages this branch does not change, see below |
| 9 | `yarn build:app --force` | pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=12288`, the heap `.github/workflows/ci.yml` sets for every build. Two runs at the script's local default (8 GB) ran out of heap in Next's TypeScript phase, which is why CI raises it |

### `yarn test` failures (none in code this branch changes)

| Task | Failure | Classification |
|---|---|---|
| `@open-mercato/cli#test` | `module-facts.bc-guard`: CPU budget 141,992 ms > 90,000 ms | host load (~30). The test documents this bound as hardware-dependent |
| `@open-mercato/core#test` | 5 tests: `warranty_claims` `formatQuantity` ×2 and `TimeEntryDialog` money (`0,125` / `0,00000001` — Polish decimal comma); `documents.create-redo-omnibus` 150-line wall-clock bound ×2 (7291 ms > 5000 ms) | pre-existing locale noise + host load. Rerun in isolation with `LANG=en_US.UTF-8`: 300/300 pass |
| `@open-mercato/promotions#test` | `evaluation-engine-performance` P95 345 ms (rerun alone: 182 ms) > 150 ms | host load; no promotions code changed |
| `create-mercato-app#test` | 86 of 1393: `bwrap: … Operation not permitted` / `uid map: Permission denied` in harness oracles, and 120 s timeouts | pre-existing sandbox noise; `harness:check-source-link-inventory` passes on its own |

## Additional checks (part file)

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/cart test:pg-integration` | pass — 10 suites, 70 tests (testcontainers PostgreSQL), including `trustedPath.realCommands.integration.test.ts` (TRUST-01…05, N1) and the CA0b/CA1/CA2 suites on the extended harness |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs, 0 stale, 0 preset-breaking |
| `yarn money:check-new-code` | pass — no new monetary fields (after Step 2.4 dropped two `*Exact` type members it first flagged) |
| `packages/core` `jest moved-ecommerce-modules-compat` | pass — 381 tests (after Step 2.4 synced the compat snapshot copy, as #12389 did) |
| `packages/cli` `jest module-facts.bc-guard` | fails 1 of 410: the CPU-time budget `extractionCpuDurationMs < 90000` measured 114,526 ms (standalone) and 141,091 ms (inside `yarn test`) at load average ~30. The test documents this bound as hardware-sensitive (~7.3 s on a workstation, ~30 s on CI). This branch adds no module, route, extension or fact surface, so this is host contention, not a regression; the JSON/markdown/delta caps all pass |

## Integration suite

No Playwright spec was added: the TRUST cases need a `system` command context that no HTTP route builds, so they run on real PostgreSQL in `trustedPath.realCommands.integration.test.ts`, and the HTTP half of TRUST-02 is `api/current/__tests__/unit-price-override-body.test.ts`. The full Playwright suite (`yarn test:integration`) was not run locally: it needs the new migration applied, and the shared dev database must not be migrated (`yarn db:migrate` is Ask First). CI's ephemeral integration job is its first full run.

## Design-system pass

No UI touched; skipped.
