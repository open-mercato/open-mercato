# Execution Plan — Distinguish Multiple vs Missing Eligible Currencies in Promotions Rule Tree Errors

- **Date:** 2026-12-11
- **Branch:** `fix/promotions-eligible-currency-error`
- **Base branch:** `main`
- **Owner:** `kmrosiek`
- **Source doc:** `.ai/specs/SPEC-055-2026-02-23-promotions-module.md` (D-R4-27)

## Goal

When saving a promotion rule tree (`PUT /api/promotions/[id]/tree`) with a fixed-amount benefit, `tiered_discount`, or `order_value`/`row_total` rule while multiple eligible currencies are selected, show a clear localized error instructing the user to select only one eligible currency and save promotion settings instead of the misleading "Add an eligible currency..." message.

## Scope

- `packages/promotions/src/modules/promotions/data/validators.ts` (`promotionCurrencyGuardSchema`): distinguish `eligibleCurrencies.length === 0` (`missing_currency`) from `eligibleCurrencies.length > 1` (`too_many_currencies`) via issue `message` and `params` (`reason`, `i18nKey`), keeping `path: ['eligibleCurrencies']` and `code: 'custom'` unchanged.
- `packages/promotions/src/modules/promotions/components/RuleTreeBuilder.tsx`: add pure helper `resolveEligibleCurrencyErrorMessage` to select `promotions.tree.errors.eligibleCurrencySingleRequired` for multi-currency rejections and fall back to `promotions.tree.errors.eligibleCurrencyRequired` for missing-currency or legacy issues without `params`.
- `packages/promotions/src/modules/promotions/i18n/{en,pl,de,es,ko}.json`: add `promotions.tree.errors.eligibleCurrencySingleRequired` in alphabetical order across all 5 locales.
- Unit tests:
  - `packages/promotions/src/modules/promotions/data/__tests__/validators.test.ts`: cover `promotionCurrencyGuardSchema` for 0, 1, and >1 eligible currencies (both message and `params`).
  - `packages/promotions/src/modules/promotions/components/__tests__/ruleTreeBuilderErrors.test.ts`: cover `resolveEligibleCurrencyErrorMessage` for missing currency, multiple currencies, legacy issue shape, and unrelated issues, plus verify localized copy.

## Non-goals

- Passing `eligibleCurrencies` props into `RuleTreeBuilder`, `RuleFieldInput`, or `BenefitCard` to display inline currency badges/banners (explicitly deferred per decision 1.A).
- Adding D-R4-27 enforcement to `commands/promotions.ts` (`promotions.promotion.update`) when editing Settings after rules exist (explicitly deferred per decision 2.A).
- Changing the underlying D-R4-27 business rule (`eligibleCurrencies.length !== 1`) or HTTP 422 response contract.

## Implementation Plan

### Phase 1: Differentiate missing vs. multiple eligible currencies in validator and UI

- **1.1** Update `promotionCurrencyGuardSchema` in `packages/promotions/src/modules/promotions/data/validators.ts` to distinguish `0` vs `>1` currencies in the Zod issue `message` and `params` (`reason`, `i18nKey`).
- **1.2** Add `promotions.tree.errors.eligibleCurrencySingleRequired` to all 5 locale files under `packages/promotions/src/modules/promotions/i18n/` and wire `resolveEligibleCurrencyErrorMessage` in `packages/promotions/src/modules/promotions/components/RuleTreeBuilder.tsx`.

### Phase 2: Unit tests and full validation

- **2.1** Add unit test coverage in `packages/promotions/src/modules/promotions/data/__tests__/validators.test.ts` and `packages/promotions/src/modules/promotions/components/__tests__/ruleTreeBuilderErrors.test.ts`.
- **2.2** Run the full configured validation gate (`validation.commands` in `.ai/agentic.config.json`).

## Risks

- Low risk: additive `params` metadata on the existing `custom` Zod issue and additive i18n key; legacy payloads without `params` retain the previous `eligibleCurrencyRequired` fallback.
- Ensure all 5 i18n files stay synchronized and every new key is statically referenced so `yarn i18n:check-sync`, `yarn i18n:check-values --baseline`, and `yarn i18n:check-usage` pass.

## Progress

PR: #12322

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Differentiate missing vs. multiple eligible currencies in validator and UI

- [x] 1.1 Update promotionCurrencyGuardSchema to distinguish missing vs multiple eligible currencies — c3269a2a9e
- [x] 1.2 Add localized multi-currency error key and map it in RuleTreeBuilder — 00214c2b3c
- [x] Sync deprecated `@open-mercato/core` compat locale shims for `promotions` — cf24e44d2a

### Phase 2: Unit tests and full validation

- [x] 2.1 Add unit tests for validator and RuleTreeBuilder currency error resolution — dcf92f2b32
- [x] 2.2 Run full validation gate — cf24e44d2a (workspace `build:packages`/`generate`/`i18n:*`/`typecheck` + scoped `promotions`/`core` build, typecheck, tests & `template:sync` green; full CI `test`/`build:app` runs upon ready)
