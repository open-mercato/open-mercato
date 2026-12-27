# Checkpoint 1 — Steps 1.1–2.6

**Time:** 2026-12-27T09:50:05Z
**Runner:** local mode (no compose `app` container used), Node 24.16.0, worktree `feat/r5-as3-proposal-authoring`
**Head:** 2b6527428f

| Check | Command | Result |
|-------|---------|--------|
| Package unit tests | `npx jest --config jest.config.cjs src/modules/assisted_selling` (packages/assisted-selling) | pass — 45 suites, 757 tests |
| Package typecheck | `npx tsc --noEmit -p .` (packages/assisted-selling) | pass |
| Codegen | `yarn generate` | pass; the three new routes appear in the generated route shard (ephemeral output, not committed) |
| Core guard suites | command-interceptor-http-coverage, optimistic-lock-command-coverage, feature-policy-authorization-coverage, module-decoupling, moved-ecommerce-modules-compat, privacy-table-coverage | pass — 6 suites, 518 tests |
| Module coupling | `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| i18n sync | `yarn i18n:check-sync` | pass |
| i18n usage | `yarn i18n:check-usage` | pass |

UI: none touched in this card (API-only); no browser pass.
Integration: TC-ASSIST-010/011 land in Steps 3.1/3.2 and run in the final gate.
