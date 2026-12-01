# Execution plan: catalog-decimal-price-typing

## Goal

Stop the product-create variant price inputs from losing characters while typing (`12,50` -> `12,0`, `1250`, `2,50`), which fails `TC-CAT-PRICES-002` ("preserves Polish decimal-comma price magnitudes") on every main-based branch.

## Scope

- Root-cause the lost keystrokes on `/backend/catalog/products/create` (product create page, `CrudForm`, shared inputs).
- Fix the product, not the integration test.
- Keep the #8574 mobile containment and the #9506/#9973 decimal-comma behavior.
- Add a unit test that reproduces the lost-character typing.

## Non-goals

- No change to price validation or the API price contract.
- No change to the `TC-CAT-PRICES-002` assertions.

## Implementation Plan

### Phase 1: Root cause and fix

- 1.1 Reproduce locally and identify the regressing commit.
- 1.2 Fix the product so every keystroke builds on the latest variant state, with a unit test.

### Phase 2: Verification

- 2.1 Run `TC-CAT-PRICES-002` against an ephemeral environment and the validation gate.

## Risks

- `CrudForm` is shared by every backend form; a fix there needs broad unit coverage.

## Progress

> Convention: `- [ ]` pending, `- [x]` done. Append ` — <commit sha>` when a step lands. Do not rename step titles.

### Phase 1: Root cause and fix

- [ ] 1.1 Reproduce locally and identify the regressing commit
- [ ] 1.2 Fix the product so every keystroke builds on the latest variant state, with a unit test

### Phase 2: Verification

- [ ] 2.1 Run TC-CAT-PRICES-002 against an ephemeral environment and the validation gate
