# Checkpoint 2 — Steps 3.1–3.3

**Timestamp:** 2026-12-07T14:45:31Z
**Steps:** 3.1–3.3 (6ab34e53c6..aba0489e0a)
**Runner:** local mode (no compose `app` container running)
**Touched areas:** app activation, create-app template, Docker/compose, CI workflow and scope, kernel-package lists, allowlists, cross-package tests (core, cli, search, upgrade-actions, six packages).

| Check | Result | Notes |
|---|---|---|
| `turbo run typecheck` (core, cli, search, upgrade-actions, six packages) | pass | 10/10 |
| `turbo run test` — six packages | pass | cart 522, promotions 387, ecommerce 968, customer-groups 363, availability 127, assisted-selling 76 |
| `turbo run test` — cli / search / upgrade-actions | pass | 3290 / 946 / 143 |
| `turbo run test` — core | 5 suites fail, all unrelated | restore-instance-defaults, warranty_claims quantity and TimeEntryDialog also fail on the primary `main` checkout; the two imap-credential-destinations suites fail on jest resolution of `@open-mercato/channel-imap` |
| Template parity (`template-modules-parity`, `template-module-dependency-parity`, `template-dependency-drift`) | pass | 8/8 |
| `yarn template:sync` | pass | modules.ts re-synced |
| `yarn generate` | pass | no tracked generated file changed |
| dockerfile-runtime-copy, packed-kernel-boot, resolve-ci-scope, repo-wide-guards, check-pagination-capped | pass | executor 3.2 / 3.3 |
| `yarn check:module-coupling --fail`, `yarn agents:check-budget` | pass | baseline unchanged |
| pg-integration (cart, promotions, customer-groups money migrations; core remaining money test) | pass | Docker Postgres, executor 3.3 |
| turbo cycle check | pass | no cycle |
| UI verification | skipped | no UI source change (move-only); browser smoke at the final gate |

Not run locally: 20 compose tests on untouched prod compose files fail because local Docker Compose v2.14 rejects their interpolation; the create-app full suite has sandbox-related (bwrap) failures unrelated to this change.
