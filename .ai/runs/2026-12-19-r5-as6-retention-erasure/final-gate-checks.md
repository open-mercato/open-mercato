# Final gate

**Timestamp:** 2026-12-19T22:08:10Z
**Runner:** local mode (no compose `app` container). Worktree pwd and branch `feat/r5-as6-retention-erasure` verified before each run; turbo tasks with `--force`; output redirected to files, exit codes captured unpiped.

## Full `validation.commands` (head 040a683c9e, before merging main)

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass |
| `yarn generate` | pass, no tracked drift |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key summary) |
| `yarn typecheck --force` | pass, 12m28s |
| `yarn test --force --continue` | 128/132 tasks pass; 4 failing tasks, all pre-existing or environmental (below) |
| `yarn build:app` | first run: JS heap OOM; retry with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`: pass |

### `yarn test` failures (none in files this PR touches)
- `@open-mercato/cli` `module-facts.bc-guard`: only the extraction CPU timer cap (100,994 ms against 90,000 ms under load). This is known pre-existing noise and the cap was not raised. Re-run with only that assertion removed (temporary copy, deleted): 418/418 pass, so the JSON and context caps hold.
- `@open-mercato/cli` `mercato.test.ts` (2): Polish-locale console output. Passes 184/184 with `LC_ALL=en_US.UTF-8`.
- `@open-mercato/core` `warranty_claims/quantity` (2) and `staff/TimeEntryDialog` (1): Polish-locale number formatting. Passes 134/134 with `LC_ALL=en_US.UTF-8`.
- `@open-mercato/enterprise` `maintenance/store` (1): a concurrency timing flake under load. Passes 12/12 in isolation.
- `create-mercato-app` harness tests: `bwrap` sandbox permission errors on this machine (known pre-existing).

## After merging origin/main (merge 6c962b1d44, then Step 4.1 b297ab653f)
The merge had one conflict, in `.ai/qa/gated-integration-tests.md` (append-only rows; both kept). Main brought #13332, whose guard forbids local `stableUuidFromString` copies, so Step 4.1 adopted the shared `stableScheduleUuidV5`.

| Command | Result |
|---|---|
| `yarn install` | pass |
| `yarn build:packages --force` → `yarn generate` → `yarn build:packages --force` | pass; no tracked drift |
| `yarn i18n:check-sync` | pass |
| `yarn check:module-coupling --fail` | pass (0 new pairs) |
| `yarn typecheck --force` | pass, 135/135 tasks |
| `@open-mercato/assisted-selling` test | 20 suites, 231 tests pass |
| core guards (privacy-table-coverage, moved-ecommerce-modules-compat, module-decoupling) | 506 pass |
| shared `schedule-uuid-guard` | pass |

## Other card gates
- `yarn money:check-new-code`: pass.
- `yarn db:generate`: `assisted_selling: no changes`. Unrelated output for communication_channels, forms, query_index and wms was deleted. No migrate.

## Integration suite
- TC-ASSIST-004 and TC-ASSIST-005 were not run locally: no app stack is running here, and resetting or migrating the shared dev DB is not allowed. **CI is their first run.** TC-ASSIST-005 skips unless `upgrade_actions` is registered and `UPGRADE_ACTIONS_ENABLED=true`.
- Design-system pass: not applicable (no UI files changed).
