# Final gate — r5-cg3a-credit-admin-api

**Timestamp:** 2026-12-16T14:27:20Z
**Gate head:** 9dcf555344 (code); fixture fix ccf48e08a7 re-verified by the Playwright re-run
**Runner:** local mode (no compose `app` container), Node 24.16.0, turbo tasks with `--force`. `OM_BUILD_NODE_OPTIONS=--max-old-space-size=12288` as in `.github/workflows/ci.yml` (the 8 GB default OOMs in the Next type-check step on this machine).

## validation.commands

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass |
| `yarn generate --force` | pass |
| `yarn build:packages --force` | pass |
| `yarn i18n:check-sync` | pass |
| `yarn i18n:check-values --baseline` | pass |
| `yarn i18n:check-usage` | pass (advisory unused-key count, pre-existing) |
| `yarn typecheck --force` | pass |
| `yarn lint --force` | pass |
| `yarn test --force --continue` | fail, none in this PR's area — see below. `@open-mercato/customer-groups`: 544 passed, 38 real-Postgres skipped |
| `yarn build:app --force` | pass (12 GB heap, as CI) |

### `yarn test` failures (all outside customer_groups)

- `core` `warranty_claims/__tests__/quantity.test.ts`, `staff/.../TimeEntryDialog.test.tsx`: Polish locale (`2,5`); pass with `LANG=en_US.UTF-8`. Pre-existing environment.
- `core` `CreateDealForm.stageProbability.test.tsx`, `promotions` `evaluation-engine-performance.test.ts`, `ai-assistant` `http-server-auth-boundary` + `package-exports`: timing under load (load average ~45 from parallel runs); all pass when re-run alone.
- `create-mercato-app` harness live-runner tests: environment/sandbox; no file of this PR is involved.
- `cli` `module-facts.bc-guard` CPU bound: 107 s and 129 s against the 90 s cap (the test notes ~7.3 s on a workstation, ~30 s on CI). This is a hardware/load timing guard; the size caps pass. Cap not raised; CI is authoritative.

## Card gate

| Command | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test:pg-integration` (testcontainers, own DB) | pass — 39 tests incl. the new reserve/`updated_at` case |
| core guards: record-locks-coverage, optimistic-lock-command-coverage, optimistic-lock-editable-entities, command-interceptor-http-coverage, acl-feature-catalog.i18n, moved-ecommerce-modules-compat | pass — 530 tests |
| `yarn money:check-new-code` | pass |
| `yarn check:module-coupling --fail` | pass |
| Playwright TC-CGRP-036 (`yarn test:integration:ephemeral`) | pass |
| Playwright TC-CGRP-035 | first run failed on fixture user creation (password under the 12-char policy); fixed in 3.4-gate-fix, re-run pass |

The full integration suite was not run locally (a cold ephemeral run per spec takes ~20 min on this loaded machine); only the two new specs ran. CI runs the full suite. UI: none touched, no DS pass needed.
