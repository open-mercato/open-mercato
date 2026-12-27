# Final gate — r5-as3-proposal-authoring

**Time:** 2026-12-27T13:01:21Z
**Runner:** local mode, Node 24.16.0, worktree on `feat/r5-as3-proposal-authoring` at `dbe34510f4` (checked by the gate script); turbo tasks with `--force`; `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`.

## validation.commands
| # | Command | Result |
|---|---------|--------|
| 1 | `yarn build:packages --force` | pass (324 s) |
| 2 | `yarn generate --force` | pass |
| 3 | `yarn build:packages --force` | pass |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass |
| 6 | `yarn i18n:check-usage` | pass |
| 7 | `yarn typecheck --force` | pass |
| 8 | `yarn test --force` | fail, pre-existing only (below); assisted-selling 757/757, ecommerce 1000 passed. turbo stopped at the first failing package, so the 15 packages it had not run were re-run with `--continue` |
| 9 | `yarn build:app --force` | pass |

### `yarn test` failures (all outside this diff, all pre-existing on this machine)
- Polish system locale (they pass with `LANG=en_US.UTF-8`, re-run here):
  - cli `mercato.test.ts`: 2 tests (199/199 under en);
  - core `warranty_claims/quantity.test.ts` and `staff/.../TimeEntryDialog.test.tsx`: 3 tests (92/92 under en);
  - customer-groups `CustomerGroupTermsSection`: 1 test (38/38 under en).
- cli `module-facts.bc-guard.test.ts`: a build-time budget under CPU contention (known noise).
- create-mercato-app: the agent-harness sandbox cases (bwrap; known noise).

This diff touches only `packages/assisted-selling`, `packages/core/src/compat/locales/assisted_selling/*.json`, the spec, an upgrade note and this run folder.

## Additional checks
| Check | Result |
|-------|--------|
| core guard suites (command-interceptor-http-coverage, optimistic-lock-command-coverage, feature-policy-authorization-coverage, module-decoupling, moved-ecommerce-modules-compat, privacy-table-coverage) | pass, 518 tests (checkpoint 1; no core or contract change since) |
| `yarn check:module-coupling --fail` | pass, 0 new pairs |
| `yarn money:check-new-code` | pass |
| `db:generate` | not run: no entity, migration, ACL, setup or events file changed (`git diff origin/main...HEAD`) |

## Integration (ephemeral runner, own specs only, never `--keep`)
- `yarn test:integration:ephemeral --filter "TC-ASSIST-01[01]" --no-screenshots`: **15 passed** (TC-ASSIST-010: 9, TC-ASSIST-011: 6), 0 failed, 0 flaky.
- The full integration suite was not run; per the run brief, the ephemeral runner covers only this card's TC-ASSIST specs. CI runs the rest.

## Design-system pass
Not applicable: no UI files are in this diff.
