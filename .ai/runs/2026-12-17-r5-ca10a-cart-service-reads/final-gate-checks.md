# Final gate — r5-ca10a-cart-service-reads

**Runner:** local mode (no compose `app` container), Node 24, worktree `.ai/tmp/om-auto-create-pr-loop/r5-ca10a-cart-service-reads-20261217-162116` on `feat/r5-ca10a-cart-service-reads`. Turbo tasks ran with `--force` (the turbo cache is shared across worktrees). The gate ran on `62f130b362`+branch; the branch was then rebased onto `d511691ab8` (three unrelated commits: catalog, wms, and #13002 which fixes two of the failures below) and the card checks were re-run.

## validation.commands

| # | Command | Result |
|---|---------|--------|
| 1 | `yarn build:packages --force` | pass (133/133) |
| 2 | `yarn generate --force` | pass, no tracked file changed |
| 3 | `yarn build:packages --force` | pass |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass |
| 6 | `yarn i18n:check-usage` | pass |
| 7 | `yarn typecheck --force` | pass (134/134) |
| 8 | `yarn test --force --continue` | 127/131 tasks pass; failures below, none in a file this branch touches |
| 9 | `yarn build:app --force` | pass (with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`) |

### `yarn test` failures (all pre-existing, not caused by this diff)

- `@open-mercato/core` `explicit-sort-comparators.test.ts` (`scripts/ci/enterprise-contribution-guard.ts:228`) and `@open-mercato/onboarding` `onboarding-legal-entity.test.tsx`: broken on `main` at the time and fixed by #13002 (`718619d069`); both green after the rebase.
- `@open-mercato/core` `TimeEntryDialog.test.tsx`, `warranty_claims/__tests__/quantity.test.ts`; `@open-mercato/cli` `mercato.test.ts` (`init --help` text in Polish): this machine's Polish locale.
- `@open-mercato/cli` `module-facts.bc-guard.test.ts`: CPU-time cap under load (known on this machine; cap not raised).
- `create-mercato-app` `source-link-inventory`: sandbox (bwrap) noise on this machine.

`@open-mercato/cart` passes (866 tests).

## Card-specific checks (re-run after the rebase)

| Command | Result |
|---------|--------|
| `yarn workspace @open-mercato/cart test` | pass (43 suites, 866 tests) |
| `yarn workspace @open-mercato/cart typecheck` | pass |
| `yarn workspace @open-mercato/cart test:pg-integration` (testcontainers postgres:16) | pass (13 suites, 95 tests; new suite 10 tests) |
| `yarn check:module-coupling --fail` | pass, 0 new blocking pairs |
| `yarn money:check-new-code` | pass |
| `eslint` on the changed TS files | pass |
| Typecheck guard negative proof | `tsc` fails (TS2820) when one read is made required |

## Integration suite (Playwright) and DS pass

Skipped: the slice has no UI, no route and no HTTP change; the four reads have no caller yet. The real-PostgreSQL suite above is the integration coverage (pr-workflow `skip-qa` exemption). No DS pass: no UI file.
