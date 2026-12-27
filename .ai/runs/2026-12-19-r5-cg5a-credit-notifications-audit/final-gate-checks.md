# Final gate — r5-cg5a-credit-notifications-audit

**Timestamp:** 2026-12-19T22:48:29Z · **Head:** f9c761b370 (code at aa83c3a5ee) · **Runner:** local mode (no compose `app` container), Node 24. Turbo gate tasks run with `--force` (the `--continue` re-run of `yarn test` force-executed all but 6 tasks).

## Card gate

| Check | Result |
|---|---|
| `yarn workspace @open-mercato/customer-groups test` | pass — 76 suites / 974 tests (10 PG suites skipped) |
| `yarn workspace @open-mercato/customer-groups typecheck` | pass |
| `yarn workspace @open-mercato/customer-groups test:pg-integration` | pass — 11 suites / 80 tests |
| `yarn workspace @open-mercato/core test moved-ecommerce-modules-compat notification-channel-eligibility module-decoupling` | pass — 3 suites / 508 tests |
| `node --test apps/docs/__tests__/notification-registry.test.mjs` | pass — 7/7 |
| `yarn db:generate` | `customer_groups: no changes`; unrelated drift in communication_channels, forms, query_index, wms discarded |
| `yarn check:module-coupling --fail` | pass — 0 new blocking pairs |
| `yarn money:check-new-code` | pass |
| `yarn i18n:check-sync` / `i18n:check-values --baseline` / `i18n:check-usage` | pass / baseline matches / advisory exit 0 |
| `module-facts.bc-guard` | pass inside `yarn test --continue` (103 s); no cap raised |

## validation.commands

| Command | Result |
|---|---|
| `yarn build:packages --force` | pass — 134/134 |
| `yarn generate` | pass, no tracked diff |
| `yarn build:packages --force` | pass |
| `yarn typecheck --force` | pass |
| `yarn lint --force` | pass |
| `yarn test` | 129/132 tasks pass. The 3 failures are pre-existing and environmental. **cli** `mercato.test.ts` and **core** `TimeEntryDialog.test.tsx` + `warranty_claims/quantity.test.ts` assert English/dot-decimal output under this machine's Polish locale; with `LANG=C.UTF-8` they pass: cli 184/184, core 134/134. **create-mercato-app**: the bwrap sandbox is denied on this machine (`setting up uid map: Permission denied`). |
| `yarn build:app` | pass (`OM_BUILD_NODE_OPTIONS=--max-old-space-size=16384`). The first ephemeral build failed while it ran in parallel with data initialization; a standalone build and two ephemeral builds passed. |

## Integration (Playwright, ephemeral app with its own database)

| Run | Result |
|---|---|
| `UPGRADE_ACTIONS_ENABLED=true yarn test:integration:ephemeral 'TC-CGRP-(039\|040\|QA-CG5A)'` | 3 passed, 0 skipped. TC-CGRP-039 (9.3 s), **TC-CGRP-040 (5.6 s)**, throwaway QA spec |
| QA spec re-run with `NEXT_PUBLIC_UPGRADE_ACTIONS_ENABLED=true` (the banner is gated by this build-time flag) | 1 passed |

For these runs only, `upgrade_actions` was registered in `apps/mercato/src/modules.ts`, as AV3 did for TC-AVAIL-008. The change was reverted and regenerated afterwards. The throwaway QA spec was not committed. In CI, both TC-CGRP-039 and TC-CGRP-040 skip without `upgrade_actions`.

## Browser QA (desktop 1440×900)
- An audit finding was produced on an over-limit company account and on a person-held account. The ledger was seeded with a wrong `balance_after_amount`: rows 600/600 and 300/800, so the sum is 900 against a limit of 500. The audit job was enqueued for the organization. Result: two `credit.limit_exceeded` cards with `auditBody`, exposure 900, limit 500.
- Bell card: clicking it opens `people-v2/<id>?tab=customer_groups.injection.credit-panel` with the Credit tab selected. The company link opens `companies-v2` on the Credit tab.
- Upgrade banner: "Schedule credit exposure audit" (Version 0.12.0). Running it registered one schedule (organization scope, `0 3 * * *`), and the banner moved to the next pending action.
- A refused checkout reservation cannot be triggered over HTTP until CH6a.

## Design-system pass
Not applicable: no UI component changed. The notification card renders through the shared notification UI.
