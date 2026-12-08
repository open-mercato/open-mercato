# Execution plan for recurring Sales QA (adopted from PR #10141)

Adopted on 2026-11-23 from PR #10141 by @pkarw against `main`.

## Goal

Resolve the remaining reproducible QA findings in the Sales flows exercised by the recurring quotes and orders pull request.

## Scope

Verify the recurring dialog keyboard behavior on the current code. Correct the saved-line editor’s Polish decimal display and verify an unchanged save preserves quantity, price, and totals.

## Non-goals

Personal Sales QA approval is a reviewer action. Broader shared Select and Dialog behavior remains tracked in #9810.

## Evidence

| Conclusion | Evidence |
| --- | --- |
| Phase 1 covers the recurrence schedule on quotes and orders. | [Recurring sales spec](../specs/2026-10-21-sales-recurring-orders.md) |
| Initial focus and Escape behavior were repaired in the schedule dialog. | [Current source review and TC-SALES-052 result](https://github.com/open-mercato/open-mercato/pull/10141#issuecomment-7072399691) |
| Saved prices and quantities reopened with dot decimals in Polish. | [QA report, case 18](https://github.com/open-mercato/open-mercato/pull/10141#issuecomment-7055444480) and [#10297](https://github.com/open-mercato/open-mercato/issues/10297) |
| Personal Sales QA was requested on the final head. | [Maintainer request](https://github.com/open-mercato/open-mercato/pull/10141#issuecomment-7100273369) |

## Assumptions

The request to fix the failing QA includes case 18, the open Sales line editor finding from the QA run. Keep the fix in the Sales editor and reuse the shared decimal formatter.

## Risks

Prices can contain more digits than JavaScript numbers preserve. Verify that reopening and saving an unchanged line retains the existing exact-price write path.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Already landed on this PR

- [x] 1.1 Implement recurring quotes and orders and address the recurrence dialog keyboard failures — 85b7944a93

### Phase 2: Final Sales QA repairs

- [x] 2.1 Redisplay saved Sales line prices and quantities in the selected locale and cover round-trip precision — 5c54fdd147
- [x] 2.2 Verify the recurring Sales flows and review the final head — 21c404ab7a

### Phase 3: Address @Kapsik89 QA findings (#10468–#10473), merge main, review & browser QA

- [x] 3.1 Implement fixes for QA findings #10468, #10469, #10470, #10471, #10472, and #10473 — 7d75e36b91
- [x] 3.2 Merge `origin/main` into branch and keep `packages/enterprise/` diff empty for Enterprise Contribution Guard — b018d76f49
- [x] 3.3 Decouple `#10472` recurrence conflict formatting in `packages/core` (`audit_logs` + `sales`) with PL/EN tests — fcb86ab6b2
- [x] 3.4 Restore `nativeUpdate` mock in `documents.tag-sync.test.ts` after merging `origin/main` — 8613b7ef20
- [x] 3.5 Fix Round 1 code-review findings (Radix Dialog / ConfirmDialog dismissal guard for `#10471`, submit-label state, `deletedAt: null` quote-line count, status normalization for `#10468`, message preview period label for `#10470`) — 6fff713a65

### Phase 4: Merge `origin/main` and resolve conflicts

- [x] 4.1 Merge `origin/main` and resolve conflict in `quotes.acceptance.test.ts` — 4e37c9792b
- [x] 4.2 Rebase PR #10141 cleanly onto `origin/main` (`87ba99dc7c`, preserving `@WojciechSoczynskiTHEY` authorship on recurring sales code without historical merge commits) and register `sales_order_recurrences`, `sales_quote_recurrences`, and `sales_recurring_periods` as `deferred` in `packages/enterprise/src/lib/rls/runtime/tableInventory.generated.ts` so both `Enterprise Contribution Guard` and `ephemeral-integration (15/15)` `TC-RLS-*` pass.

### Phase 5: Resolve remaining @Kapsik89 retest findings (#7427264090), merge `origin/main`, review & browser QA

- [x] 5.1 Merge `origin/main` (`16df9087a5`) and resolve conflict in `packages/core/src/modules/audit_logs/lib/display-helpers.tsx` — 554ccac6bb
- [x] 5.2 Fix F-04 UI (`#10473` invoiced recurring order Returns tab & dialog refusal), F-05 (`#11723` 1200px Status/summary card inline editor overflow), F-08 (`#8665` reopened accepted quote link 404 copy across 5 locales), update `scripts/i18n-values-allowlist.json`, `.ai/docs/qa-risk-checklist.md`, and add unit + Playwright regression tests — a08603a314
- [x] 5.3 Post-review fix: add same-origin `Origin` header & full Save/Cancel/hit-test assertions in `TC-SALES-052`, strengthen `ReturnsSection.recurrenceLock.test.tsx`, align all 4 summary inline editors (`Status`, `Currency`, `Channel`, `Email`) with `items-start` header rows, gate `ReturnEditDialog`, and use `text-status-error-text` — e973044b1e
- [x] 5.4 Post-review polish: deduplicate `ContactEmailInlineEditor` tab stop and disambiguate `Cancel` locator in `TC-SALES-052` — e6688b8ff0
- [x] 5.5 Fix CI shard 11/15 accessible-name regression across all 4 summary inline editors (`Status`, `Currency`, `Channel`, `Email`) using CSS Grid (`label → value/editor → Edit/Cancel` DOM order) while preserving 1200px full-width edit bounds, and assert `/^Status .+ Edit$/` in `TC-SALES-052` — 91069aead5

## Verification

- **Phase 2:** Local validation passed all eight configured commands on Node 24 and Yarn 4.17.1; isolated production app passed 32 recurring Sales integration cases; Chromium verified Polish decimal round-trip ([Browser evidence](https://github.com/open-mercato/open-mercato/pull/10141#issuecomment-7101242412)).
- **Phase 3:**
  - Full 8-command `validation.commands` gate + `yarn check:module-coupling --fail` + `yarn test:repo-wide-guards` + `yarn template:sync` + DS ESLint passed on the final head.
  - Independent code review Round 1 caught 1 blocker + 4 minors + 1 nit (all fixed in `6fff713a65`); fresh independent Round 2 returned **APPROVED** with 0 actionable findings.
  - Isolated production app with enterprise `record_locks` enabled passed **35 / 35** Playwright integration tests (`TC-SALES-045`, `046`, `048`, `052`, `053`, `054`, `055`) with 0 failures and 0 skips.
  - Live Playwright browser QA verified all 6 QA issues (`#10468`–`#10473`) plus 390px mobile responsiveness (7/7 PASS) with crisp screenshots attached inline on PR #10141.
- **Phase 4 (local mode, Node v26.12.1, Yarn 4.18.1):**
  - Resolved the single merge conflict in `packages/core/src/modules/sales/api/__tests__/quotes.acceptance.test.ts` (retained both `SalesQuoteRecurrence` and `SalesSettings` imports) and rebased onto `origin/main` (`87ba99dc7c`) as two clean commits: recurring sales implementation authored by `@WojciechSoczynskiTHEY` (zero `packages/enterprise/` files) followed by the `@pkarw`-authored RLS table inventory classification (`sales_order_recurrences`, `sales_quote_recurrences`, `sales_recurring_periods` as `deferred`).
  - Verified full workspace `yarn build:packages` (74/74), `yarn generate`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn check:module-coupling --fail`, `yarn typecheck`, `yarn build:app`, `@open-mercato/enterprise` RLS unit tests, `@open-mercato/core` `sales` + `audit_logs` unit tests, `@open-mercato/ui` `switch.test.tsx`, `yarn test:repo-wide-guards`, and `yarn template:sync`.
- **Phase 5 (local mode, Node v26.12.1, Yarn 4.18.1, commit `e6688b8ff0`):**
  - Merged `origin/main` (`16df9087a5`), resolving `packages/core/src/modules/audit_logs/lib/display-helpers.tsx` cleanly (retaining both `resourceKind`/`changeFieldLabel` and `useOptionalLocale`/`formatChangeFieldValue`), which also picked up main's CI fixes for `route.profileFallback.test.ts` and `TC-SALES-9549-document-date-sort.spec.ts`.
  - Validation: `yarn build:packages` (74/74), `yarn generate`, `yarn i18n:check-sync`, `yarn i18n:check-usage`, `yarn i18n:check-values --baseline`, `yarn check:module-coupling --fail`, `yarn test:repo-wide-guards`, `yarn template:sync`, `yarn typecheck` (76/76), `yarn lint` (76/76), `eslint.ds.config.mjs` (0 errors on touched UI files), `yarn build:app`, `@open-mercato/enterprise` RLS tests (8/8 suites, 100/100), `@open-mercato/core` `sales` + `audit_logs` unit tests (251/251 suites, 2980/2980 tests) + new regression suites (3/3 suites, 9/9 tests) + `route.profileFallback.test.ts`, and non-UTC timezone checks (`America/Los_Angeles`, `Pacific/Kiritimati`: 3/3 suites, 58/58 tests each).
  - Independent code review: Round 1 identified 1 blocker + 2 majors + minors (all fixed in `e973044b1e` and `e6688b8ff0`); Round 2 returned **APPROVE**.
  - Isolated production app (`http://127.0.0.1:58101`, `OM_OPTIMISTIC_LOCK=all`) passed Playwright integration suites `TC-SALES-052` (7/7), `TC-SALES-046` (7/7), `TC-SALES-055-recurrence-scope` (1/1), and `TC-SALES-9549` (2/2), plus 7/7 live `om-auto-qa-pr` Chromium browser checks across PL, EN, 1200×900, 1440×900, and 390×844 with inline screenshots attached to PR #10141.
- **Phase 5.5 CI root-cause fix (`91069aead5`):**
  - Diagnosed both failures in CI run `47871345321`: (1) `ephemeral-integration (11/15)` failed 5 Playwright tests (`TC-SALES-7782` x2, `TC-SALES-9812` x2, `TC-SALES-10567`) because moving the `Edit` icon button ahead of the value in DOM order changed the outer `role="button"` accessible name from `"Status <value> Edit"` to `"Status Edit <value>"`; (2) `test` failed `packages/cli/src/lib/generators/__tests__/module-facts.bc-guard.test.ts:144` (`97.98s` vs `< 90s` CPU cap) due to CI runner contention — head-to-head local benchmark showed no PR regression (`20.14s` vs `18.80s` on base, all 4 byte caps well under limit, and `main` CI run `48065266949` passed in `41.4s`), so `packages/cli` was intentionally left untouched.
  - Validation on `91069aead5`: `yarn build:packages && yarn generate && yarn build:packages`, `yarn workspace @open-mercato/core typecheck`, `eslint.ds.config.mjs` (0 errors on `documents/[id]/page.tsx`), targeted `@open-mercato/core` unit tests (3/3 suites, 9/9 passed), and isolated ephemeral Playwright runs (`OM_OPTIMISTIC_LOCK=all`) passing **14/14** tests across `TC-SALES-052` (7/7), `TC-SALES-7782` (4/4), `TC-SALES-9812` (2/2), and `TC-SALES-10567-order-undo-history` (1/1).
- Human Sales QA (`needs-human-qa`) and independent GitHub approval still gate merge.
