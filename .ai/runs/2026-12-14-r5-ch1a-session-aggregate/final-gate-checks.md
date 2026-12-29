# Final gate — r5-ch1a-session-aggregate

- **When:** 2026-12-14T18:45:21Z
- **Head:** 50d0fba315 (Steps 1.1–2.5 done)
- **Runner:** local (no compose `app` container). Two other wave-3 runners share the machine; the coordinator asked for package-scoped test runs, so the monorepo-wide `yarn test`, `yarn typecheck` and `yarn build:app` are left to CI (CI does not run on drafts; it runs once the PR is ready).

## validation.commands

| Command | Result | Notes |
|---|---|---|
| `yarn build:packages` | pass | 422 s (contended machine) |
| `yarn generate` | pass | |
| `yarn build:packages` | pass | |
| `yarn i18n:check-sync` | pass | |
| `yarn i18n:check-values --baseline` | pass | |
| `yarn i18n:check-usage` | pass | advisory unused-key count only |
| `yarn typecheck` | package-scoped | `@open-mercato/checkout` typecheck pass; core changes are i18n JSON only |
| `yarn test` | package-scoped | `@open-mercato/checkout`: 64 suites, 678 passed (27 pg tests skipped without the flag); core guards (12 suites, 200 tests); cli `module-facts.bc-guard` (410 tests) |
| `yarn build:app` | left to CI | no app, page or UI file changed |

## Step gate (prompt pack)

| Check | Result |
|---|---|
| `OM_PG_INTEGRATION=1 yarn workspace @open-mercato/checkout test:pg-integration` | pass — 6 suites, 28 tests, incl. the new schema (8), backfill (4) and concurrent-create (2) suites; the race suite passed 4 consecutive runs |
| `yarn db:generate` (throwaway `postgres:16`) | pass — only the checkout migration kept |
| core guards: privacy-table-coverage, declared-feature-guards, event-namespace-ownership, module-entity-ids, data-exit-declarations, hot-path-indexes, optimistic-lock-editable-entities, record-locks-coverage, optimistic-lock-command-coverage, command-interceptor-http-coverage, module-decoupling, custom-write-mutation-guard-coverage | pass |
| `module-facts.bc-guard` | pass, no cap raised |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn money:check-new-code` | pass |
| upgrade-notes fragment check | pass |
| lint | not applicable — `@open-mercato/checkout` has no lint script; the core change is i18n JSON |

## Integration suite and style pass

- Playwright (`om-integration-tests`): skipped — the step ships no route and no UI, so no Playwright scenario can reach it; CI runs the suite once the PR is ready.
- Design-system pass (`om-ds-guardian`): skipped — no UI file changed.
