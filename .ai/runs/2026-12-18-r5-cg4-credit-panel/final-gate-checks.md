# Final gate — r5-cg4-credit-panel

**Date:** 2026-12-18
**Head:** merge of origin/main (0de9d9ba40) on top of 56c2856c3f
**Runner:** local mode (no compose `app` container); worktree `.ai/tmp/om-auto-create-pr-loop/r5-cg4-credit-panel-20261218-150523`, branch `feat/r5-cg4-credit-panel`; turbo tasks with `--force`

| Command | Result |
|---------|--------|
| `yarn build:packages --force` | pass (134/134, 0 cached) |
| `yarn generate` | pass |
| `yarn build:packages` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass |
| `yarn typecheck --force` | pass (135/135, 0 cached) |
| `yarn test --force --continue` | 129/132 tasks pass; 3 pre-existing, none in files this PR touches (see below). customer-groups 851 passed, 69 skipped |
| `yarn build:app` (`OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`) | pass |
| `yarn lint` | pass (0 errors) |
| `yarn lint:ds` | pass (0 errors) |
| `yarn check:module-coupling --fail` | pass (0 new pairs; no baseline entry) |
| `yarn money:check-new-code` | pass |
| `yarn check:pagination-capped` | pass |
| core `moved-ecommerce-modules-compat` + `acl-feature-catalog.i18n` | pass (482) |
| DS style pass on the changed `.tsx` files (hardcoded status colors, arbitrary values, `dark:`, hex) | clean |

## Pre-existing `yarn test` failures (not caused by this PR)

- `@open-mercato/core`: `warranty_claims/__tests__/quantity.test.ts` and `staff/.../TimeEntryDialog.test.tsx` — Polish system locale (`0,125` vs `0.125`); both pass with `LANG=en_US.UTF-8` (134/134).
- `@open-mercato/cli`: `src/__tests__/mercato.test.ts` (2 tests) — Polish system locale (help text translated); passes with `LANG=en_US.UTF-8` (184/184).
- `create-mercato-app`: the harness live-adapter tests need the bwrap sandbox, unavailable on this machine.

## Integration

- TC-CGRP-037 4/4 pass on an ephemeral environment; TC-CGRP-018, 033, 035, 036 pass (checkpoint-2-checks.md). The full suite was not run locally: a full ephemeral run takes hours on this machine and the change is confined to the customer_groups credit panel, the ledger route's additive `orderId`, and the module's `optionalRequires`; CI's ephemeral integration job runs the full suite.

## After the review fixes (0106e64147)

customer-groups jest 855 passed; customer-groups typecheck, eslint on the panel, `lint:ds`, `check:module-coupling --fail` and `i18n:check-usage` pass; TC-CGRP-037 4/4 on a fresh ephemeral environment (9.3 min).
