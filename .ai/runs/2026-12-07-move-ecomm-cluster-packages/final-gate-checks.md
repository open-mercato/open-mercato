# Final gate — 2026-12-07-move-ecomm-cluster-packages

**Timestamp:** 2026-12-07T15:47:46Z
**Head:** 3f418055f0 (all Tasks rows done)
**Runner:** local mode (no compose `app` container running)

## validation.commands

| Command | Result | Time |
|---|---|---|
| `yarn build:packages` | pass | 222s |
| `yarn generate` | pass | 24s |
| `yarn build:packages` | pass (cached) | 1s |
| `yarn i18n:check-sync` | pass | 2s |
| `yarn i18n:check-usage` | pass | 5s |
| `yarn typecheck` | pass | 116s |
| `yarn test` | 74/75 turbo tasks pass | 676s |
| `yarn build:app` | pass | 265s |

`yarn test`: the only failing task is `@open-mercato/enterprise#test`, in one suite (`backups/__tests__/engine-progress.test.ts`, 7 tests). Those tests expect English progress labels but the machine locale is `pl_PL` (received `Łącznie`, expected `Overall`). The suite passes 17/17 with `LANG=en_US.UTF-8`. Not related to the move. The core suites that failed at the checkpoints passed in this full run.

## Integration (om-integration-tests, running-only)

Command: `OM_INTEGRATION_MODULES=cart,promotions,ecommerce,customer_groups,availability,assisted_selling,checkout yarn test:integration:ephemeral` (ephemeral app and database).

Result: **312 passed, 1 failed, 1 skipped** (10.8 min).

| Failing test | Evidence | Diagnosis | Owner | Next action |
|---|---|---|---|---|
| `checkout/__integration__/TC-CHKT-PRECISION-002-admin-round-trip.spec.ts` › links editor in pl | `scrollWidth - innerWidth` = 8 (expected ≤ 0) on a mobile viewport; screenshot shows the Polish header action row | Already failing: the same spec fails the same way (8 px) on a clean `origin/main` worktree (1 failed, 3 passed). This branch changes nothing in checkout, ui or the app layout. High confidence it is unrelated. | User/Product team | Track separately (pl header actions overflow on narrow viewports) |

`TC-CART-R13-01` logs `Cannot find module …/next/link` three times while bootstrapping the registry inside the Playwright worker, then passes. `origin/main` logs the same three lines, so this is not a regression.

## Design-system / style pass

Skipped: the change moves files only. It adds no UI source and edits no UI, so there is nothing new for `om-ds-guardian` to check. The repo-wide DS ESLint config was repointed in Step 3.2.

## Not run locally

- 20 prod compose tests: local Docker Compose v2.14 rejects their interpolation. Those compose files were not changed.
- The full create-app suite: the sandbox (`bwrap`) restricts it. The template parity tests ran and passed (8/8).
