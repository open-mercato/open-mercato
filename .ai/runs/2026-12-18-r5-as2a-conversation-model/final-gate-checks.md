# Final gate — r5-as2a-conversation-model

**Timestamp:** 2026-12-18T15:28:09Z
**Head:** f3b3eadf63
**Runner:** local mode (no compose `app` container), Node 24.16.0, worktree `.ai/tmp/om-auto-create-pr-loop/r5-as2a-conversation-model-20261218-142927`. Turbo tasks ran with `--force` (the turbo cache is shared across worktrees).

## validation.commands (in order)

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass (134/134) |
| `yarn generate --force` | pass, no tracked-file drift |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass (baseline matches) |
| `yarn i18n:check-usage` | pass (advisory unused-key count only) |
| `yarn typecheck --force` | pass (135/135) |
| `yarn test` (`turbo run test --concurrency=2 --force --continue`, NODE_OPTIONS inline because cross-env is not on the root PATH) | 129/132 tasks pass; 3 failing tasks are pre-existing, see below |
| `yarn build:app` (`OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`, `--force`) | pass |

### yarn test failures (all pre-existing, none in files this PR touches)

- `@open-mercato/cli` `mercato.test.ts` (2): expects English CLI help; this machine prints Polish.
- `@open-mercato/cli` `module-facts.bc-guard.test.ts`: CPU budget 141 s > 90 s under the shared machine's load. Re-run alone: pass (418 tests, 87 s). No cap raised.
- `@open-mercato/core` `TimeEntryDialog.test.tsx`, `warranty_claims/quantity.test.ts` (3): Polish decimal comma (`0,00000001`, `2,5`).
- `create-mercato-app` harness runner tests: `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted` (sandbox).

## Card-specific checks

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/assisted-selling test` | pass — 13 suites, 159 tests |
| `yarn workspace @open-mercato/assisted-selling typecheck` | pass |
| core `command-interceptor-http-coverage`, `optimistic-lock-command-coverage`, `module-decoupling`, `privacy-table-coverage`, `moved-ecommerce-modules-compat` | pass — 518 tests, no new allowlist row |
| `yarn db:generate` | `assisted_selling: no changes`; unrelated output for communication_channels, forms, query_index, wms deleted (pre-existing drift on main); snapshot holds 5 tables and its compat copy is byte-identical |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn money:check-new-code` | pass — no monetary field |
| `eslint` on the changed .ts files | pass |

## Integration suite

No local stack: nothing listens on :3000 and no compose containers are reachable from this sandbox, so `yarn test:integration` could not run. TC-ASSIST-002 and TC-ASSIST-003 get their first run in CI. Both type-check in the package typecheck.

## Design-system pass

Skipped: the PR touches no UI file.
