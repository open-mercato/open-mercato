# Final gate — head f9d6d6963e

Runner: local mode (no compose `app` container), Node 24. Net diff against the merge base: tests, the spec and this run folder; no runtime file changes (`lib/orderCreditLifecycle.ts` is back to main after Step 2.3).

## Card gate

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test orderCreditLifecycle` | pass — 29 |
| `yarn workspace @open-mercato/customer-groups test` | 1020 pass, 1 pre-existing failure: `components/__tests__/CustomerGroupTermsSection.test.tsx` (decimal comma under the Polish locale; 32/32 with `LANG=en_US.UTF-8`; file untouched) |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass |
| `yarn workspace @open-mercato/customer-groups test:pg-integration` (testcontainers `postgres:16`) | pass — 11 suites, 87 tests |
| `yarn workspace @open-mercato/core test module-decoupling moved-ecommerce-modules-compat` | pass — 505 |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn lint` | pass — 0 errors (warnings only, pre-existing) |
| `ENABLE_CRUD_API_CACHE=true yarn test:integration:ephemeral "TC-CGRP-041\|TC-CGRP-8406"` | pass — 5/5; primed list reads are `x-om-cache: hit` |

## validation.commands (repo gate)

| Command | Result |
|---|---|
| `yarn build:packages` → `yarn generate` → `yarn build:packages` | pass (fresh worktree, and again inside every ephemeral run) |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline`, `yarn i18n:check-usage` | not run: no i18n file changed (check-usage is known noise on main) |
| `yarn typecheck` (monorepo) | not run: only customer-groups test files and docs changed; the package typecheck passes and the test file was type-checked with a temporary tsconfig |
| `yarn test` (monorepo) | not run: the customer-groups and core suites above cover every changed file; CI runs the full suite |
| `yarn build:app` | pass at `1375aaf4d8` with `OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`; rebuilt by each ephemeral run, the last at `af01438a41` (runtime identical to this head) |

## Integration suite

The full Playwright suite was not run locally (about 45 minutes of ephemeral runtime under parallel load from other wave-8 worktrees). The two customer-groups lifecycle specs ran one-shot. CI runs the full suite.

## Style pass

Not applicable: no UI file changed.

## Local environment note

`apps/mercato/.env` (copied from `.env.example`) sets `ENABLE_CRUD_API_CACHE=false`, and the integration CLI keeps that over its own default `true`. CI sets the flag to `'true'` (`.github/workflows/ci.yml`). After review fix 3.1-review-fix, TC-CGRP-041 checks the cache hit only when the response carries `x-om-cache`, and otherwise records an annotation. Run with the cache off (local default) at the fix: 3/3 pass. The strict hit path passed 5/5 with the flag exported (above).
