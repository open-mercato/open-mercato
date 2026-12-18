# Checkpoint 1 — Steps 1.1–1.6

**Runner:** local mode (no compose `app` container), Node 24, worktree `.ai/tmp/om-auto-create-pr-loop/r5-ca10a-cart-service-reads-20261217-162116` on `feat/r5-ca10a-cart-service-reads`.

| Command | Result |
|---------|--------|
| `yarn workspace @open-mercato/cart test` | pass (43 suites, 866 tests; 12 real-PG suites skipped without `OM_PG_INTEGRATION`) |
| `yarn workspace @open-mercato/cart typecheck` | pass |
| Typecheck guard negative proof (`getProposalCartLines` made required locally, then reverted) | `tsc` fails with TS2820 in `lib/cartService.typecheck.ts`, as intended |
| `yarn workspace @open-mercato/cart test:pg-integration` (testcontainers postgres:16) | pass (13 suites, 95 tests, incl. the new `cartService.reads.integration.test.ts`, 10 tests) |
| `yarn check:module-coupling --fail` | pass, 0 new blocking pairs |
| `yarn money:check-new-code` | pass, no new monetary field |
| `eslint` on the four changed TS files | pass |
| `git status` after `yarn generate` | clean, no generated-file drift |

UI: none in this slice; browser checks skipped (no UI file touched).
