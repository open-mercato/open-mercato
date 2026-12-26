# Final gate — 2026-12-23-r5-as5-buyer-thread-routes

**Timestamp:** 2026-12-23T18:37:56Z
**Head:** 51fbce5946 (gate ran at 5621ef717e; the one gate fix 51fbce5946 was re-verified with the checks marked ★)
**Runner:** local mode (no compose `app` container); turbo tasks with `--force` (shared turbo cache across worktrees).

## Validation commands (`.ai/agentic.config.json`)

| # | Command | Result | Notes |
|---|---|---|---|
| 1 | `yarn build:packages --force` | pass | 134/134 tasks |
| 2 | `yarn generate --force` | pass | no tracked drift |
| 3 | `yarn build:packages --force` | pass | |
| 4 | `yarn i18n:check-sync` | pass | |
| 5 | `yarn i18n:check-values --baseline` | pass | |
| 6 | `yarn i18n:check-usage` | pass | |
| 7 | `yarn typecheck --force` | pass | 136/136 tasks |
| 8 | `yarn test --force` | fail → see below | First run (Polish system locale) stopped at the first failing package. Re-run with `LANG=en_US.UTF-8 --continue`: 132/135 tasks pass. |
| 9 | `yarn build:app --force` | pass with 16 GB heap | Default heap: OOM in type check (known on this machine). `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`: pass (302 s, includes the gate fix). |

### `yarn test` failures
- `@open-mercato/core` `src/__tests__/auth-null-command-context.test.ts` — **caused by this PR**: the two buyer write routes built an `auth: null` command context without `tenantId`. Fixed in Step 3.4-gate-fix (51fbce5946); the suite now passes (★ 11/11), and assisted-selling re-ran 563/563 with typecheck ★.
- `@open-mercato/cli` `module-facts.bc-guard.test.ts` — pre-existing CPU budget on this machine (102 s vs the 90 s cap). Not raised, per the wave brief.
- `@open-mercato/cli` `mercato.test.ts` (2 cases) and `@open-mercato/core` `TimeEntryDialog.test.tsx` — Polish system locale only; they pass under `LANG=en_US.UTF-8`. Pre-existing.
- `create-mercato-app` (86 node:test cases) — `bwrap: setting up uid map: Permission denied` / `Failed RTM_NEWADDR` in this sandbox. Pre-existing environment limit; this PR touches no create-app file.

## Card gate extras

| Check | Result | Notes |
|---|---|---|
| assisted-selling `test` / `typecheck` | pass ★ | 35 suites, 563 tests |
| core guard suites: command-interceptor-http-coverage, optimistic-lock-command-coverage, feature-policy-authorization-coverage, module-decoupling, moved-ecommerce-modules-compat, privacy-table-coverage | pass | 6 suites, 520 tests (checkpoint 2; no runtime file changed since except the gate fix) |
| `yarn check:module-coupling --fail` | pass | 0 new blocking pairs |
| `yarn money:check-new-code` | pass | |
| `yarn db:generate` | pass | `assisted_selling: no changes`; unrelated output for communication_channels, forms, query_index, wms deleted; no `db:migrate` |

## Integration (Playwright)
`OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384 yarn test:integration:ephemeral --filter 'TC-ASSIST-00[2689]' --no-screenshots` on its own throwaway Postgres (ephemeral container, never the shared dev database), at head 51fbce5946:

- TC-ASSIST-002 staff open and list: pass (regression)
- TC-ASSIST-006 staff thread actions: pass (regression)
- TC-ASSIST-008a/b/c buyer routes: pass
- TC-ASSIST-008d open-limit 429: skipped (runs only with `OM_TEST_RATE_LIMIT_MODE=enabled`; not run locally, a second ephemeral boot with rate limits on was not attempted). The 429 and 503 paths are covered by the unit suites on all four routes.
- TC-ASSIST-009 races: pass

6 passed, 1 skipped (16.8 min). The first attempt without the larger heap failed in the app build (OOM), before any test ran.

The full integration suite was not run locally (several hours on this machine); CI runs it. Only UI-free API routes changed.

## Design-system pass
Skipped: no UI file in this change (API routes, commands, libs, tests, docs).
