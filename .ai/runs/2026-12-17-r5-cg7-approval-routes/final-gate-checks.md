# Final gate — r5-cg7-approval-routes

**Timestamp:** 2026-12-17T15:17:58Z
**Head:** 57b9146905 (branch merged with origin/main 868ae59b86)
**Runner:** local mode (no compose `app` container); worktree verified with `pwd` + `git branch --show-current`; turbo tasks with `--force`.

## validation.commands

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass (133/133) |
| `yarn generate` | pass; no tracked drift |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass (baseline matches) |
| `yarn i18n:check-usage` | pass (advisory; no new CG7 key unused) |
| `yarn typecheck --force` | pass |
| `yarn test --force --continue` | 127/131 tasks pass; 4 failing tasks are pre-existing on this machine, none in CG7 files: cli `module-facts.bc-guard` CPU cap; promotions `evaluation-engine-performance` P95 under load; core `TimeEntryDialog` money + `warranty_claims/quantity` (Polish locale "2,5"); create-mercato-app live-harness sandbox tests. customer-groups 742 pass, ui 4874 pass. |
| `yarn build:app` | OOM at default heap; pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` |

## Card-specific

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test` | pass (742; real-Postgres suites skipped) |
| `yarn workspace @open-mercato/customer-groups test:pg-integration` (testcontainers postgres:16) | pass — 9 suites, 61 tests, incl. the new `route.pagination.integration.test.ts` and CG2a/CG2b/CG6 suites |
| `yarn check:module-coupling --fail` | pass (0 new blocking pairs) |
| `yarn money:check-new-code` | pass (money-allowlist unchanged) |
| `yarn lint` | pass |
| core guards (`packages/core/src/__tests__/`, `acl-feature-catalog.i18n`) | pass (970 + catalog), optimistic-lock-command-coverage unchanged |
| Playwright TC-CGRP-034 | not run locally: three wave-5 cards share the machine and an ephemeral stack would add a second full app build; CI is its first run (R7). The SSE isolation case is included. |

## Design-system pass

No UI in this change (API routes only); not applicable.
