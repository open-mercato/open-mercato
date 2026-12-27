# Final gate — r5-ca8-cart-proposal-authoring

**Timestamp:** 2026-12-19T17:17:13Z
**Head:** 464e2b4580 (all Tasks rows done)
**Runner:** local mode (no compose `app` container); Node 24; turbo tasks with `--force` (worktree shares the turbo cache)

## validation.commands (.ai/agentic.config.json)
| # | Command | Result |
|---|---|---|
| 1 | `yarn build:packages --force` | pass |
| 2 | `yarn generate --force` | pass, no diff |
| 3 | `yarn build:packages --force` | pass |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass (baseline matches) |
| 6 | `yarn i18n:check-usage` | pass (advisory unused-key count only) |
| 7 | `yarn typecheck --force` | pass |
| 8 | `yarn test --force` | 129/130 tasks pass; `@open-mercato/cli#test` fails on 3 pre-existing, unrelated tests: `mercato.test.ts` ×2 (this machine's Polish locale; 184/184 pass with `LC_ALL=C.UTF-8`) and `module-facts.bc-guard` (CPU-time cap under full-suite load, known). No cart or core failure. |
| 9 | `yarn build:app --force` | first run OOM (known); pass with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384` |

## Card gate
| Command | Result |
|---|---|
| `yarn workspace @open-mercato/cart test:pg-integration` (own testcontainers Postgres) | pass — 16 suites, 124 tests |
| `yarn workspace @open-mercato/core test moved-ecommerce-modules-compat module-decoupling` | pass — 2 suites, 505 tests |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn money:check-new-code` | pass — no findings |
| `yarn agents:check-budget` | pass (advisories pre-existing, cart chain in budget) |
| Playwright, ephemeral env: `TC-CART-(SWEEP-01-04\|ADM-01-05\|7709)` | pass — 6/6 |

## Design-system / UI pass
- Skipped: no UI file changed (no route, no page, no component).
