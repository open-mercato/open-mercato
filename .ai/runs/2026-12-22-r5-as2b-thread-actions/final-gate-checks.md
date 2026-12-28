# Final gate — r5-as2b-thread-actions

**Head:** d2eb5ac17d (code complete; later commits touch only the run folder)
**Runner:** local mode, worktree `/home/bernard/workspace/OpenMercatoTest/.ai/tmp/om-auto-create-pr-loop/r5-as2b-thread-actions-20261222-114515`, branch `feat/r5-as2b-thread-actions`. Every turbo task ran with `--force`.

## validation.commands

| # | Command | Result | Time |
|---|---------|--------|------|
| 1 | `yarn build:packages --force` | pass | 317 s |
| 2 | `yarn generate` | pass, no tracked drift | 21 s |
| 3 | `yarn build:packages --force` | pass | 336 s |
| 4 | `yarn i18n:check-sync` | pass | 3 s |
| 5 | `yarn i18n:check-values --baseline` | pass | 2 s |
| 6 | `yarn i18n:check-usage` | pass | 9 s |
| 7 | `yarn typecheck --force` | pass, 135/135 tasks | 487 s |
| 8 | `yarn test --force --continue` | fail, pre-existing only (see below); `@open-mercato/assisted-selling` passes | — |
| 9 | `yarn build:app --force` (`OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`) | pass | 409 s |

`yarn test` failures, none in a package this PR touches:
- `@open-mercato/core`: `warranty_claims/__tests__/quantity.test.ts` (2) and `staff/.../TimeEntryDialog.test.tsx` (1). Decimal comma from this machine's Polish locale; 138/138 pass under `LC_ALL=en_US.UTF-8`.
- `@open-mercato/customer-groups`: `CustomerGroupTermsSection.test.tsx` (1). Same locale cause; 32/32 under en_US.
- `@open-mercato/cli`: `mercato.test.ts` (2). Locale; 196/196 under en_US. Also `module-facts.bc-guard` CPU cap (pre-existing, 104–130 s vs the 90 s cap; cap not raised per R8).
- `create-mercato-app`: bwrap sandbox (`setting up uid map: Permission denied`). Known environment noise.

## Extra checks from the part

| Check | Result |
|-------|--------|
| core guard suites (command-interceptor-http-coverage, optimistic-lock-command-coverage, feature-policy-authorization-coverage, module-decoupling, moved-ecommerce-modules-compat, privacy-table-coverage) | pass, 520 tests, no allowlist row |
| `yarn check:module-coupling --fail` | pass, 0 new blocking pairs |
| `yarn money:check-new-code` | pass |
| `yarn db:generate` | `assisted_selling: no changes`; unrelated output (communication_channels, forms, query_index, wms) deleted; no `db:migrate` |

## Integration

Ephemeral environment (`yarn test:integration:ephemeral:start`, own Postgres testcontainer, not the shared DB). The first start failed in the Next build. It passed on a retry with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`.

`npx playwright test --config .ai/qa/tests/playwright.config.ts TC-ASSIST-002 TC-ASSIST-006 TC-ASSIST-007 --workers 1`: **3 passed** (TC-ASSIST-002 is included because its fixtures moved to `__integration__/helpers.ts`).

## Design-system pass

Skipped: the change has no UI.
