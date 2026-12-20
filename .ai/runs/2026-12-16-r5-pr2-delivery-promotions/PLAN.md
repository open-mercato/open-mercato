# Execution plan — r5-pr2-delivery-promotions

**Date:** 2026-12-16
**Branch:** `feat/r5-pr2-delivery-promotions`
**Mode:** Spec-implementation run (step PR2 of the eComm Release 5 re-landing plan)
**Claim run id:** `7d66b415-abe5-467d-a5d0-40b2305835b3`
**Source spec:** `.ai/specs/SPEC-055-2026-02-23-promotions-module.md` — §Data Models "Rule" (`delivery_method`, "nine shipped rule types"), "Allowed values per applies_to", "Benefit" (`delivery_discount`), §API Contracts evaluate request, "Delivery context is in-process only in Release 5 (D-R5-PR5)", "`deliveryCost` basis (D-R5-PR5, D-R5-PR8)", "Resolved Effect Types", §Public TypeScript Contract (`EvaluateInput`, `DeliveryDiscountEffect`), §UI/UX "Rule Group Tree Builder", §Migration & Compatibility "Release 5" (§2, §7), §Release 5 Re-landing (row PR2, "PR2:" port rule), §Release 5 acceptance RD1–RD6, decisions D-R5-PR5, D-R5-PR8
**Plan card:** `.ai/plans/2026-11-19-ecommerce-release-5-relanding-plan.md` §9.4 "PR2" (untracked, primary checkout) + wave-4 prompt pack `PR2.md`; owner decision **RL-23** (plan §7.3, 2026-12-16)
**Reference:** closed PR #8268 at `bdb747c36a` (diff base `b7b5309ccc`), Step 1.10 `9a6703e162`, effect-resolvers hunk of `7f1cb4119f`; old layout `packages/core/src/modules/promotions/**`

## Tasks

> Authoritative status table. `Status` is one of `todo` or `done`. On landing a Step, flip `Status` to `done` and fill the `Commit` column with the short SHA. The first row whose `Status` is not `done` is the resume point for `om-auto-continue-pr-loop`. Step ids and `Exec` cells are immutable once the plan is committed — per-Step commits touch only `Status` and `Commit`.

| Phase | Step | Title | Exec | Status | Commit |
|-------|------|-------|------|--------|--------|
| 1 | 1.1 | Evaluate delivery_method and resolve DELIVERY_DISCOUNT on a gross Money deliveryCost | inline | done | c9d741427b |
| 2 | 2.1 | Make delivery_method and delivery_discount authorable in the write path and tree builder | inline | done | e7e9add515 |
| 3 | 3.1 | TC-PROM-094 delivery promotion tree-builder round trip | inline | done | d8856a865c |
| 3 | 3.2 | TC-PROM-095 evaluate rejects delivery context | inline | done | d7597b3147 |
| 4 | 4.1 | Docs, SPEC-055 RL-23 amendment and changelog row, upgrade-notes fragment | inline | done | ff6f812b71 |
| 5 | 5.1-review-fix | TC-PROM-094: scope the Applies-to radios and assert the 422 cap issue | inline | done | 22963c9306 |
| 5 | 5.2-review-fix | Reject selector/nthPosition on delivery_discount, widen PROMOTIONS_HIDDEN_BENEFIT_TYPES, expose delivery_method in dynamic labels | inline | done | f3eb180ac4 |
| 5 | 5.3-review-fix | Delivery discount resolver tests: half-up rounding, clamp above 100 %, currency case, zero cost | inline | done | 060583ec1d |
| 5 | 5.4-review-fix | Docs: applied-with-no-effect note, selector rejection, dynamic labels, hidden-types type | inline | done | 4bf9824f54 |

`Exec` is `inline` throughout: the run is five Steps, each depends on the main session's reading of the spec, the reference and RL-23.

## Goal

Admins can author a "Delivery method" rule and a "Delivery discount" benefit. `promotionsService.evaluate()` resolves `DELIVERY_DISCOUNT` on the gross delivery charge when an in-process caller passes delivery context (`deliveryMethodCode` + a `Money` `deliveryCost`). No caller passes it until checkout step CH2b; `POST /api/promotions/evaluate` does not change.

## Scope

Paths relative to `packages/promotions/src/modules/promotions/` unless stated.

- `lib/types.ts` (`EvaluateInput`, `EvaluationContext`, `EvaluationInput` delivery fields; `DeliveryDiscountEffect` comment), `lib/promotions-service.ts` (pass-through), `lib/evaluation-engine.ts`, `lib/rule-evaluators.ts` (`evaluateDeliveryMethod`), `lib/effect-resolvers.ts` (`resolveDeliveryDiscount`).
- `data/validators.ts` (shipped/hidden tuples, `benefitRequiresSingleEligibleCurrency`).
- `components/ruleTreeTypes.ts`, `ruleFieldSpecs.ts` (+ hint), `RuleCard.tsx`, `BenefitCard.tsx`, `benefitEcho.ts` (delivery scope).
- i18n: five keys × five locales in `i18n/` and `packages/core/src/compat/locales/promotions/`.
- Unit tests listed per Step; Playwright `TC-PROM-094`, `TC-PROM-095`.
- `apps/docs/docs/api/promotions.mdx`, module `AGENTS.md`, `TC-PROM-073` header, SPEC-055, `upgrade-notes/unreleased/2026-12-16-promotions-delivery-promotions.md`.

## Non-goals

- Any caller that passes delivery context (checkout `promotionsDeliveryEvaluation.ts`, CH2b); any change to `evaluateInputSchema`, the evaluate or free-products routes (D-R5-PR5).
- Shipping-charge adjustment mapping (checkout/sales); the delivery-methods badge route (deferred); a delivery-method picker (audit G10, follow-up).
- RL-20, RL-21, the `promotion_usages` `order_id` index (plan §7.6) → PR1d.
- Issue #12689 and the other hidden types (`payment_method`, `shipping_address`, `consent_flag`, …).
- `cart` (its `promotionContext.ts` keeps dropping `DELIVERY_DISCOUNT`), `UPGRADE_NOTES.md` itself, generated files, `external/official-modules`.

## Owner decision RL-23 (2026-12-16) — overrides the prompt's PR2-D1 default

`deliveryCost` is `Money` (`@open-mercato/shared/lib/money`), not a decimal string:
- `EvaluateInput.deliveryCost?: Money | null`. promotions already depends on `@open-mercato/shared`; no new package dependency, no new `requires`.
- The resolver fails closed (no effect) when `deliveryCost.currency.code` differs from `input.currency`, or when the amount is not a valid decimal (malformed in-process value) or is negative.
- Computed from the Money amount as an exact decimal (never a JS Number), `basis: 'gross'`, `amountNet = amountGross` (D-R5-PR8), clamped to the cost.
- `POST /api/promotions/evaluate` still rejects `deliveryCost`/`deliveryMethodCode` (TC-PROM-095).
- SPEC-055: dated amendment line (RL-23; the rest of the evaluate contract stays decimal strings for now; moving the whole contract to Money is a later step) and the `EvaluateInput` contract text adjusted.
- PR body and upgrade fragment mention RL-23 (in-process consumers pass a `Money`). CH2b builds the `Money` with `resolveCurrency`.

## Differences from the card / reference (spec wins, R4)

| # | Card / reference | This PR | Source |
|---|---|---|---|
| D1 | `deliveryCost?: string \| null` | `deliveryCost?: Money \| null` on `EvaluateInput`, `EvaluationInput`, `EvaluationContext`; currency mismatch → no effect | RL-23 |
| D2 | `resolveDeliveryDiscount` returns `basis: 'net'` | `basis: 'gross'`; one amount on the gross cost, `amountNet = amountGross` (`computeRawAmountPair` with the same base twice); comments state the gross basis | D-R5-PR8, RD2 |
| D3 | `toDecimal(context.deliveryCost)` (can throw) | `parseDecimal(deliveryCost.amount)` → null (no effect) on a malformed value; a negative cost also yields no effect; a `DecimalValue` goes into `computeRawAmountPair`, never a Number (7f1cb4119f) | prompt; 7f1cb4119f |
| D4 | No benefit-echo change ("off — the whole order") | New `EchoScope` kind for `delivery_discount` → `promotions.benefits.echo.scope.delivery` ("the delivery charge") | spec §UI/UX echo; spec-driven addition |
| D5 | Free-text `deliveryMethodCode` without guidance | `hintKey: 'promotions.fields.deliveryMethodCodeHint'` on both specs | audit G10 (first half) |
| D6 | No Playwright ("QA does") | `TC-PROM-094` (RD5), `TC-PROM-095` (RD6) | SPEC-055 RD5/RD6 |
| D7 | `RuleCard.test.tsx` only | Also `BenefitCard.test.tsx` (exists on main, not in the reference; "all five" test renamed), `benefitEcho.test.ts`, `ruleFieldSpecs.test.ts`, currency-guard case in `validators.test.ts` | RD3, RD5 |
| D8 | i18n in five locales | Plus the byte-identical copies in `packages/core/src/compat/locales/promotions/` (#11938); two new keys (hint, echo scope); the PR1c notification keys are not re-added | #11938 |
| D9 | Reference `validators.ts` last hunk (`orderId`, `revertCodeUseInputSchema`) | Already on `main` (PR1a); delivery hunks only | R1 |
| D10 | `UPGRADE_NOTES.md` | Fragment `upgrade-notes/unreleased/2026-12-16-promotions-delivery-promotions.md` | R9 |
| D11 | Step/D-R5 essay comments | Comments kept only for invariants (fail closed without context, gross basis) | R11 |

## Already on main (proved, not re-added)

- `deliveryMethodRuleConfigSchema`, `deliveryDiscountConfigSchema` (with `...quantityCapShape`, `rejectPercentageOver100`), in `ruleInputSchemaFull`/`benefitInputSchemaFull`.
- `checkQuantityCapRules` rejects every cap under `order` (RD3's 422: test only).
- `DeliveryDiscountEffect` in `lib/types.ts`; `computeTotalDiscountAmount` sums `|amountNet|` (RD4: tests only); `computeDiscountAmount` clamps to the base.
- Strict `evaluateInputSchema` → 400 `[internal] invalid evaluate payload`; cart drops `DELIVERY_DISCOUNT`.
- Prerequisites: PR1c (`reinstateCodeUse`, `subscribers/order-confirmed-usage-reinstate.ts`), PR1a (`revertCodeUseInputSchema`), FieldSpec `hintKey`.

## Audit items for PR2 (`.ai/analysis/pre-implement-SPEC-055-2026-02-23-promotions-module-release-5.md`)

Verdict "conditional": D5, G6, S16–S18 resolved in the spec by D-R5-PR5/D-R5-PR8; G9 by the "nine" wording.
- B7 (§2 exported types grow, `PROMOTIONS_HIDDEN_BENEFIT_TYPES` → `readonly []`): upgrade fragment.
- B8 (§7 tree PUT accepts both types; evaluate unchanged): upgrade fragment, TC-PROM-094/095.
- Stale docs (`promotions.mdx`, `AGENTS.md`, `TC-PROM-073` header): Step 4.1.
- G10 (picker): follow-up; the hint is the first half (D5).

## Implementation Plan

### Phase 1 — engine

#### Step 1.1 — Evaluate delivery_method and resolve DELIVERY_DISCOUNT on a gross Money deliveryCost
- `lib/types.ts`: `deliveryMethodCode?: string | null`, `deliveryCost?: Money | null` on `EvaluateInput`, `EvaluationContext`, `EvaluationInput`; `DeliveryDiscountEffect` comment.
- `lib/promotions-service.ts` pass-through; `lib/evaluation-engine.ts` copies both into the context.
- `lib/rule-evaluators.ts`: `evaluateDeliveryMethod` + dispatcher case.
- `lib/effect-resolvers.ts`: `resolveDeliveryDiscount` (gross, Money currency check, fail-closed parse, clamp).
- Tests: `rule-evaluators.test.ts` (3, RD1), `effect-resolvers.test.ts` (reference 4 with gross + unparsable + currency mismatch, RD2), `evaluation-engine.test.ts`, `promotions-service.test.ts`, `promotion-usage-service.test.ts` (`deliveryDiscountEffect` helper + 2 cases, RD4).

### Phase 2 — authoring

#### Step 2.1 — Make delivery_method and delivery_discount authorable in the write path and tree builder
- `data/validators.ts`: move both variants to shipped; `hiddenBenefitVariants = [] as const`, `PROMOTIONS_HIDDEN_BENEFIT_TYPES = [] as const`; `benefitRequiresSingleEligibleCurrency` covers fixed `delivery_discount`.
- `components/ruleTreeTypes.ts`, `ruleFieldSpecs.ts` (+ hint), `RuleCard.tsx`, `BenefitCard.tsx`, `benefitEcho.ts` (delivery scope).
- i18n five keys × five locales × two copies.
- Tests: `validators.test.ts` (reference describe + currency guard), `RuleCard.test.tsx`, `BenefitCard.test.tsx`, `benefitEcho.test.ts`, `ruleFieldSpecs.test.ts`.

### Phase 3 — proofs

#### Step 3.1 — TC-PROM-094 delivery promotion tree-builder round trip
- Browser: add "Delivery method" rule (`standard`) + "Delivery discount" benefit (fixed, one eligible currency), save, assert PUT body, reload, assert cards + echo "… off — the delivery charge". API case: `maxQuantity` on the benefit → 422.

#### Step 3.2 — TC-PROM-095 evaluate rejects delivery context
- `POST /api/promotions/evaluate` with a TC-PROM-077-style body + `deliveryMethodCode` → 400 `unrecognized_keys`; same with `deliveryCost`.

### Phase 4 — docs

#### Step 4.1 — Docs, SPEC-055 RL-23 amendment and changelog row, upgrade-notes fragment
- `apps/docs/docs/api/promotions.mdx` (evaluate + tree PUT paragraphs), module `AGENTS.md` (hidden types, "nine", reachable `DELIVERY_DISCOUNT`), `TC-PROM-073` header.
- SPEC-055: `EvaluateInput.deliveryCost: Money` in §API Contracts / §Public TypeScript Contract, RL-23 amendment row, "step PR2 implemented" row.
- `upgrade-notes/unreleased/2026-12-16-promotions-delivery-promotions.md`.

## Risks

- §2 literal-type growth breaks a third-party exhaustive `Record<RuleTypeId|BenefitTypeId, …>`; `.includes(x)` on the empty `PROMOTIONS_HIDDEN_BENEFIT_TYPES` needs a `readonly string[]` view. Documented in the fragment.
- Engine semantics (not a regression): a non-cumulative promotion whose rules match in the cart and whose only benefit is a delivery discount counts as applied with no effect and stops later promotions.
- `Money` in a single field mixes two conventions inside `EvaluateInput` until the whole contract moves (RL-23 accepts this as the first step).
- Playwright and real-Postgres suites may first run in CI (no local throwaway DB).

## External References

None (`--skill-url` not passed).
