# Final gate — r5-ch2b-delivery-selection

**Time:** 2026-12-22T16:54:32Z
**Runner:** local (no compose `app` container)
**Head:** 5c8e366c6d
**Branch:** feat/r5-ch2b-delivery-selection (pwd checked before every gate command)

| # | Command | Result |
|---|---|---|
| 1 | `yarn build:packages --force` | pass |
| 2 | `yarn generate` | pass |
| 3 | `yarn build:packages --force` | pass |
| 4 | `yarn i18n:check-sync` | pass |
| 5 | `yarn i18n:check-values --baseline` | pass |
| 6 | `yarn i18n:check-usage` | pass (advisory unused keys only) |
| 7 | `yarn typecheck --force` | pass |
| 8 | `yarn test --force` | fail, pre-existing only (see below) |
| 9 | `yarn build:app --force` | first run OOM in the type-check phase; retried with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`: pass |

## Test failures (all pre-existing, none in a touched package)

The first `yarn test` run stopped at `@open-mercato/customer-groups#test`; the 19 test tasks it had not finished were re-run with `turbo run test --force --continue`. checkout (1271 passed), cart (1147), promotions (623), shared (6780) and enterprise (8415) pass.

- customer-groups `CustomerGroupTermsSection.test.tsx`: `1234,5` vs `1234.5`. This machine's locale is `pl_PL`; passes with `LANG=en_US.UTF-8`.
- core `staff/.../TimeEntryDialog.test.tsx` and `warranty_claims/__tests__/quantity.test.ts`: decimal comma, same locale cause; 92/92 pass with `LANG=en_US.UTF-8`.
- cli: `init --help` and `init command failure output` print Polish translations (locale); pass with `LANG=en_US.UTF-8`. `module-facts BC resolve guard (T2)` is the known CPU-cap failure (brief: do not raise).

## Extra checks

- `yarn check:module-coupling --fail`: 0 new blocking pairs.
- `yarn money:check-new-code`, `yarn logger:check-console`, `yarn i18n:check-hardcoded`: clean.
- `packages/core` `optimistic-lock-command-coverage` and `command-interceptor-http-coverage`: pass without new rows.
- Real PostgreSQL: `OM_PG_INTEGRATION=1 jest commands/__tests__/session.quotedTotals.integration.test.ts` (own testcontainers DB): 3/3 pass.

## Integration suite (Playwright)

Not run locally. The only database is the shared dev DB, which lacks `checkout_sessions.invalidation_reason`, and the brief forbids `yarn db:migrate` on it. CI is the first run of `TC-CHKT-057` (adjusted), `TC-CHKT-058` and `TC-CHKT-059`.

## Design-system pass

No UI touched; skipped.
