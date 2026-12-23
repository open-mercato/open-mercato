import {
  absDecimal,
  addDecimals,
  compareDecimals,
  decimalsEqual,
  decimalToString,
  divideDecimals,
  isZeroDecimal,
  MAX_DECIMAL_INTEGER_DIGITS,
  minDecimal,
  multiplyDecimals,
  negateDecimal,
  padDecimalPlaces,
  parseDecimal,
  resolveIsoCurrencyDecimalPlaces,
  roundDecimal,
  subtractDecimals,
  sumDecimals,
  toDecimal,
  type DecimalInput,
  type DecimalValue,
} from '@open-mercato/shared/lib/decimal'
import { selectUnits } from './unit-selection'
import type {
  AddFreeItemEffect,
  CartDiscountEffect,
  DeliveryDiscountEffect,
  EnrichedEvaluateItem,
  EvaluationContext,
  LineDiscountEffect,
  NormalizedBenefit,
  ResolvedEffect,
  UnitSelection,
} from './types'

// Step 2.3b — `resolveEffects(benefits, context, promotionId)` (SPEC-055 §Evaluation
// Engine Data Flow Pass 3, §Data Models "Benefit"/"Quantity caps", §API Contracts
// "Resolved Effect Types"/"Invariants", §Amendment — 2026-09-07 B.1-B.6, D-R4-7, D-R4-10).
// Pure: no DB access, no system-clock reads, no catalog lookups. Dispatches on
// `benefit.type` to one handler per shipped benefit type; an unrecognized type produces
// no effect rather than throwing, so one malformed/unsupported benefit never aborts the
// rest of the promotion.

type DiscountType = 'percentage' | 'fixed'

function isDiscountType(value: unknown): value is DiscountType {
  return value === 'percentage' || value === 'fixed'
}

function readDiscountType(value: unknown): DiscountType {
  return isDiscountType(value) ? value : 'percentage'
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' ? value : fallback
}

function readNullableNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null
}

function readNullableDecimal(value: unknown): DecimalValue | null {
  return typeof value === 'string' && value.length > 0 ? parseDecimal(value) : null
}

function readDecimal(value: string): DecimalValue {
  return parseDecimal(value) ?? toDecimal(0)
}

function readLabels(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {}
  const labels: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'string') labels[key] = entry
  }
  return labels
}

type TierElement = { threshold: string; discountType: DiscountType; value: string }

function readTiers(value: unknown): TierElement[] {
  if (!Array.isArray(value)) return []
  const tiers: TierElement[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (typeof record.threshold !== 'string' || typeof record.value !== 'string') continue
    tiers.push({ threshold: record.threshold, discountType: readDiscountType(record.discountType), value: record.value })
  }
  return tiers
}

// `currencyFractionDigits` is optional on `EvaluationContext` (see `lib/types.ts`) because
// the pure evaluation engine never resolves a currency's fraction digits itself — a later
// step (the `promotionsService` facade) looks it up from `currencies.Currency.decimalPlaces`
// and passes it down. Absent, this file uses the currency's ISO 4217 minor units, then 2.
function getCurrencyFractionDigits(context: EvaluationContext): number {
  return context.currencyFractionDigits ?? resolveIsoCurrencyDecimalPlaces(context.currency) ?? 2
}

// D-R4-10: "rounded once, half-up, at the currency's fraction digits". Exact decimal
// rounding is half away from zero, so `-2.5` rounds to `-3`; the result is padded to the
// fraction digits (`-2.50`) and a rounded zero is unsigned.
function roundHalfUpToMinorUnits(amount: DecimalInput, fractionDigits: number): string {
  const rounded = roundDecimal(amount, fractionDigits)
  return padDecimalPlaces(isZeroDecimal(rounded) ? 0 : rounded, fractionDigits)
}

// Raw (unrounded) signed discount amount for one side (net or gross). Percentage scales
// against `baseAmount` directly. A `fixed` amount is NOT scaled by `baseAmount` — it is
// the full configured figure for `cart_discount` (an order-scoped amount with no quantity
// dimension, `quantity: 1`, confirmed by TC-PROM-014's cart_discount worked example, which
// needs no quantity multiplication at all) but IS scaled by `quantity` for a line-targeted
// benefit (`product_discount`/`buy_x_get_y`/`tiered_discount` under `line`/`unit`), where
// `value` reads as a per-unit fixed amount off each covered unit — a judgment call neither
// config table spells out explicitly, resolved the same way for both for consistency.
function computeDiscountAmount(discountType: DiscountType, value: string, baseAmount: DecimalValue, quantity: number): DecimalValue {
  const raw = discountType === 'percentage'
    ? negateDecimal(divideDecimals(multiplyDecimals(baseAmount, readDecimal(value)), 100))
    : negateDecimal(multiplyDecimals(readDecimal(value), quantity))
  // A percentage value is capped at 100 at the validation boundary (`data/validators.ts`),
  // but a `fixed` value has no such ceiling there — it is a plain amount the admin typed,
  // and nothing stops it from exceeding the line/cart total it discounts. Clamp the
  // magnitude to `baseAmount` here so one benefit invocation can never discount more than
  // its own base is worth (review finding — a review found no clamp on this side).
  const clampedMagnitude = minDecimal(absDecimal(raw), absDecimal(baseAmount))
  return raw.lt(0) ? negateDecimal(clampedMagnitude) : clampedMagnitude
}

type RawAmountPair = { rawNet: DecimalValue; rawGross: DecimalValue }

// Net and gross are computed independently from the item's own `unitPriceNet`/
// `unitPriceGross` — never derived from one another — per the Invariants list ("cart
// always consumes amountNet/amountGross, never re-derives one from the other").
function computeRawAmountPair(
  discountType: DiscountType,
  value: string,
  baseNet: DecimalValue,
  baseGross: DecimalValue,
  quantity: number,
): RawAmountPair {
  return {
    rawNet: computeDiscountAmount(discountType, value, baseNet, quantity),
    rawGross: computeDiscountAmount(discountType, value, baseGross, quantity),
  }
}

// `max_discount` caps the total monetary discount produced by one benefit invocation
// (§Benefit "Quantity caps", §Invariants). For a single-effect invocation (`cart_discount`,
// `tiered_discount` under `order`) this is a direct `min(|rawAmount|, maxDiscount)`. For a
// multi-line invocation (`product_discount`/`buy_x_get_y`/`tiered_discount` under
// `line`/`unit`, where `selectUnits` may return several covered lines) every line's raw
// amount is scaled down by the SAME ratio so no single line absorbs the whole cut while
// the others stay at their uncapped raw value — `appliedQuantity` is never touched here
// (TC-PROM-065(b): the cap reduces the amount granted, not the units covered).
function applyMaxDiscountCap(entries: RawAmountPair[], maxDiscount: DecimalValue | null): RawAmountPair[] {
  if (maxDiscount === null) return entries
  const totalAbsNet = sumDecimals(entries.map((entry) => absDecimal(entry.rawNet)))
  if (isZeroDecimal(totalAbsNet) || totalAbsNet.lte(maxDiscount)) return entries
  const ratio = divideDecimals(maxDiscount, totalAbsNet)
  return entries.map((entry) => ({
    rawNet: multiplyDecimals(entry.rawNet, ratio),
    rawGross: multiplyDecimals(entry.rawGross, ratio),
  }))
}

// Exact sum of every item's `quantity * unitPrice`, rounded only where an effect amount is
// produced (D-R4-10), so a long cart cannot drift and a threshold comparison against it is
// exact at the boundary.
function sumQuantityPrice(items: EnrichedEvaluateItem[], field: 'unitPriceNet' | 'unitPriceGross'): DecimalValue {
  return sumDecimals(items.map((item) => multiplyDecimals(readDecimal(item.quantity), readDecimal(item[field]))))
}

// Shared by `product_discount`, the partial-discount branch of `buy_x_get_y`, and
// `tiered_discount` under `line`/`unit` — one `LINE_DISCOUNT` effect per covered line,
// `basis: 'net'` always (no benefit config anywhere in the model exposes a basis choice —
// the same judgment call `lib/rule-evaluators.ts` already made for `row_total`, continued
// here for consistency).
function buildLineDiscountEffects(
  lines: UnitSelection['lines'],
  discountType: DiscountType,
  value: string,
  maxDiscount: DecimalValue | null,
  appliesTo: 'order' | 'line' | 'unit',
  labels: Record<string, string>,
  currency: string,
  fractionDigits: number,
): LineDiscountEffect[] {
  if (lines.length === 0) return []

  const rawEntries = lines.map((line) => {
    const baseNet = multiplyDecimals(readDecimal(line.unitPriceNet), line.appliedQuantity)
    const baseGross = multiplyDecimals(readDecimal(line.unitPriceGross), line.appliedQuantity)
    return computeRawAmountPair(discountType, value, baseNet, baseGross, line.appliedQuantity)
  })
  const cappedEntries = applyMaxDiscountCap(rawEntries, maxDiscount)

  return lines.map((line, index) => {
    const capped = cappedEntries[index]
    return {
      type: 'LINE_DISCOUNT',
      appliesTo,
      currency,
      label: labels,
      targetLineId: line.lineId,
      targetProductId: line.productId,
      targetVariantId: line.variantId,
      lineQuantity: line.lineQuantity,
      appliedQuantity: line.appliedQuantity,
      amountNet: roundHalfUpToMinorUnits(capped.rawNet, fractionDigits),
      amountGross: roundHalfUpToMinorUnits(capped.rawGross, fractionDigits),
      basis: 'net',
    }
  })
}

// `cart_discount` is always `applies_to: 'order'` — base amount is the whole cart subtotal
// (this type has no product/category filter). A raw amount that rounds to exactly 0 (e.g.
// an empty cart) still produces an effect — only a zero-quantity LINE_DISCOUNT line is
// omitted (§Invariants "appliedQuantity ≥ 1"); CART_DISCOUNT has no quantity dimension.
function resolveCartDiscount(benefit: NormalizedBenefit, context: EvaluationContext): ResolvedEffect[] {
  const config = benefit.config
  const discountType = readDiscountType(config.discountType)
  const value = readString(config.value, '0')
  const maxDiscount = readNullableDecimal(config.maxDiscount)
  const labels = readLabels(config.labels)
  const fractionDigits = getCurrencyFractionDigits(context)

  const baseNet = sumQuantityPrice(context.items, 'unitPriceNet')
  const baseGross = sumQuantityPrice(context.items, 'unitPriceGross')
  const raw = computeRawAmountPair(discountType, value, baseNet, baseGross, 1)
  const [capped] = applyMaxDiscountCap([raw], maxDiscount)

  const effect: CartDiscountEffect = {
    type: 'CART_DISCOUNT',
    appliesTo: 'order',
    currency: context.currency,
    label: labels,
    amountNet: roundHalfUpToMinorUnits(capped.rawNet, fractionDigits),
    amountGross: roundHalfUpToMinorUnits(capped.rawGross, fractionDigits),
    basis: 'net',
  }
  return [effect]
}

function resolveProductDiscount(benefit: NormalizedBenefit, context: EvaluationContext): ResolvedEffect[] {
  const config = benefit.config
  const discountType = readDiscountType(config.discountType)
  const value = readString(config.value, '0')
  const maxDiscount = readNullableDecimal(config.maxDiscount)
  const labels = readLabels(config.labels)
  const fractionDigits = getCurrencyFractionDigits(context)

  const selection = selectUnits(benefit, context)
  return buildLineDiscountEffects(selection.lines, discountType, value, maxDiscount, benefit.appliesTo, labels, context.currency, fractionDigits)
}

// `free_product` is always `applies_to: 'order'` with no monetary amount (§Resolved Effect
// Types). `config.categoryId` is the alternative to `config.productId` — "any product in
// this category" — and resolving that to one concrete product needs a catalog lookup,
// explicitly out of scope for this pure function (`cart` performs that check per the
// Invariants list). Only the concrete `productId` branch is handled; the category-only
// case emits no effect rather than guessing a product.
function resolveFreeProduct(benefit: NormalizedBenefit, context: EvaluationContext, promotionId: string): ResolvedEffect[] {
  const config = benefit.config
  const productId = readNullableString(config.productId)
  if (productId === null) return []

  const effect: AddFreeItemEffect = {
    type: 'ADD_FREE_ITEM',
    appliesTo: 'order',
    currency: context.currency,
    label: readLabels(config.labels),
    productId,
    variantId: null,
    quantity: readNumber(config.quantity, 0),
    reason: 'FREE_PRODUCT',
    promotionId,
  }
  return [effect]
}

function computeTriggerQuantityAvailable(config: Record<string, unknown>, context: EvaluationContext): DecimalValue {
  const triggerProductId = readNullableString(config.triggerProductId)
  const triggerCategoryId = readNullableString(config.triggerCategoryId)
  const quantities: DecimalValue[] = []
  for (const item of context.items) {
    if (triggerProductId !== null && item.productId !== triggerProductId) continue
    if (triggerCategoryId !== null && !item.categoryIds.includes(triggerCategoryId)) continue
    const parsed = parseDecimal(item.quantity)
    if (parsed === null || parsed.lte(0)) continue
    quantities.push(parsed)
  }
  return sumDecimals(quantities)
}

// `buy_x_get_y` is the one benefit type that can emit either `ADD_FREE_ITEM` or
// `LINE_DISCOUNT`. The trigger condition is checked against the UNFILTERED cart first;
// each firing of the trigger (`floor(triggerQuantityAvailable / triggerQuantity)`, capped
// by `maxApplications`) grants `rewardQuantity` reward units, for a total entitlement of
// `applications * rewardQuantity`. A fully-free (100% off) reward has no existing line to
// attribute a discount to, so it is always `ADD_FREE_ITEM` regardless of `applies_to`
// (§Benefit application target: "...because there is no existing line to attribute it
// to"). A partial discount instead discounts the reward product's existing cart line(s),
// via `selectUnits`, further trimmed to the trigger-derived entitlement — a second,
// independent cap on top of whatever `selectUnits` already applied.
function resolveBuyXGetY(benefit: NormalizedBenefit, context: EvaluationContext, promotionId: string): ResolvedEffect[] {
  const config = benefit.config
  const triggerQuantity = parseDecimal(readNumber(config.triggerQuantity, 0))
  if (triggerQuantity === null || triggerQuantity.lte(0)) return []

  const rewardQuantity = parseDecimal(readNumber(config.rewardQuantity, 0))
  if (rewardQuantity === null || rewardQuantity.lte(0)) return []
  const maxApplications = readNullableNumber(config.maxApplications)
  const triggerQuantityAvailable = computeTriggerQuantityAvailable(config, context)
  if (triggerQuantityAvailable.lte(0) || triggerQuantityAvailable.e - triggerQuantity.e >= MAX_DECIMAL_INTEGER_DIGITS) {
    return []
  }

  const rawApplications = divideDecimals(triggerQuantityAvailable, triggerQuantity)
  let applicationsDecimal = rawApplications.round(0, 0)
  if (
    applicationsDecimal.e < MAX_DECIMAL_INTEGER_DIGITS - 1 &&
    applicationsDecimal.e + triggerQuantity.e < MAX_DECIMAL_INTEGER_DIGITS - 1
  ) {
    const nextApplication = addDecimals(applicationsDecimal, 1)
    if (
      nextApplication.e + triggerQuantity.e < MAX_DECIMAL_INTEGER_DIGITS - 1 &&
      multiplyDecimals(nextApplication, triggerQuantity).lte(triggerQuantityAvailable)
    ) {
      applicationsDecimal = nextApplication
    }
  }
  if (maxApplications !== null) {
    const parsedCap = parseDecimal(maxApplications)
    if (parsedCap === null || parsedCap.lte(0)) return []
    const flooredCap = parsedCap.round(0, 0)
    if (flooredCap.lte(0)) return []
    applicationsDecimal = minDecimal(applicationsDecimal, flooredCap)
  }
  if (applicationsDecimal.lte(0)) return []

  const totalRewardQuantityDecimal = multiplyDecimals(applicationsDecimal, rewardQuantity)
  const discountType = readDiscountType(config.discountType)
  const value = readString(config.value, '0')
  const labels = readLabels(config.labels)

  if (discountType === 'percentage' && decimalsEqual(readDecimal(value), 100)) {
    const effect: AddFreeItemEffect = {
      type: 'ADD_FREE_ITEM',
      appliesTo: 'order',
      currency: context.currency,
      label: labels,
      productId: readString(config.rewardProductId, ''),
      variantId: readNullableString(config.rewardVariantId),
      quantity: Number(decimalToString(totalRewardQuantityDecimal)),
      reason: 'BUY_X_GET_Y',
      promotionId,
    }
    return [effect]
  }

  const selection = selectUnits(benefit, context)
  if (selection.lines.length === 0) return []

  let remainingEntitlement = totalRewardQuantityDecimal
  const trimmedLines: UnitSelection['lines'] = []
  for (const line of selection.lines) {
    if (remainingEntitlement.lte(0)) break
    const lineApplied = parseDecimal(line.appliedQuantity)
    if (lineApplied === null || lineApplied.lte(0)) continue
    const appliedDecimal = minDecimal(lineApplied, remainingEntitlement)
    if (appliedDecimal.gt(0)) {
      trimmedLines.push({ ...line, appliedQuantity: Number(decimalToString(appliedDecimal)) })
      remainingEntitlement = subtractDecimals(remainingEntitlement, appliedDecimal)
    }
  }
  // A <100%-off reward discounts an existing line; after trimming to the trigger-derived
  // entitlement there may be nothing left to attribute it to. Not resolved further here —
  // just emit no effect rather than inventing a line.
  if (trimmedLines.length === 0) return []

  const maxDiscount = readNullableDecimal(config.maxDiscount)
  const fractionDigits = getCurrencyFractionDigits(context)
  return buildLineDiscountEffects(trimmedLines, discountType, value, maxDiscount, benefit.appliesTo, labels, context.currency, fractionDigits)
}

// `tiered_discount` picks the highest tier whose `threshold` is met against the qualifying
// base amount (every item, or category-narrowed by `limitToCategoryId`), then applies that
// tier's own `discountType`/`value` exactly like the other types. Under `applies_to:
// 'order'` the base amount IS the effect's base (a category-limited order-scope tiered
// discount still emits one CART_DISCOUNT, computed against the narrowed base — the effect
// shape has no target-line/category field to narrow further). Under `line`/`unit`,
// `selectUnits` supplies the covered lines (it already applies the same category filter).
function resolveTieredDiscount(benefit: NormalizedBenefit, context: EvaluationContext): ResolvedEffect[] {
  const config = benefit.config
  const limitToCategoryId = readNullableString(config.limitToCategoryId)
  const tiers = readTiers(config.tiers)
  const maxDiscount = readNullableDecimal(config.maxDiscount)
  const labels = readLabels(config.labels)
  const fractionDigits = getCurrencyFractionDigits(context)

  const qualifyingItems =
    limitToCategoryId === null ? context.items : context.items.filter((item) => item.categoryIds.includes(limitToCategoryId))
  const baseForThreshold = sumQuantityPrice(qualifyingItems, 'unitPriceNet')

  let winningTier: TierElement | null = null
  for (const tier of tiers) {
    const threshold = parseDecimal(tier.threshold)
    if (threshold !== null && compareDecimals(threshold, baseForThreshold) <= 0) winningTier = tier
  }
  if (winningTier === null) return []

  if (benefit.appliesTo === 'order') {
    const baseGross = sumQuantityPrice(qualifyingItems, 'unitPriceGross')
    const raw = computeRawAmountPair(winningTier.discountType, winningTier.value, baseForThreshold, baseGross, 1)
    const [capped] = applyMaxDiscountCap([raw], maxDiscount)
    const effect: CartDiscountEffect = {
      type: 'CART_DISCOUNT',
      appliesTo: 'order',
      currency: context.currency,
      label: labels,
      amountNet: roundHalfUpToMinorUnits(capped.rawNet, fractionDigits),
      amountGross: roundHalfUpToMinorUnits(capped.rawGross, fractionDigits),
      basis: 'net',
    }
    return [effect]
  }

  const selection = selectUnits(benefit, context)
  return buildLineDiscountEffects(
    selection.lines,
    winningTier.discountType,
    winningTier.value,
    maxDiscount,
    benefit.appliesTo,
    labels,
    context.currency,
    fractionDigits,
  )
}

// The delivery charge in the evaluation currency, or null — no effect — when the caller
// omits it, passes a malformed or negative amount, or a cost in another currency.
function readDeliveryCost(context: EvaluationContext): DecimalValue | null {
  const cost = context.deliveryCost
  if (cost == null) return null
  if (cost.currency?.code !== context.currency.trim().toUpperCase()) return null
  const amount = parseDecimal(cost.amount)
  if (amount === null || amount.lt(0)) return null
  return amount
}

// `deliveryCost` is the GROSS delivery charge, tax included (D-R5-PR8). Promotions has no
// tax rate for it, so the one amount computed on that figure is reported as both
// `amountGross` (authoritative) and `amountNet`, with `basis: 'gross'`; the consumer
// derives net and tax from the shipping tax rate. Without delivery context, or for another
// method code, no effect resolves (not a zero effect).
function resolveDeliveryDiscount(benefit: NormalizedBenefit, context: EvaluationContext): ResolvedEffect[] {
  if (context.deliveryMethodCode == null) return []
  const deliveryCost = readDeliveryCost(context)
  if (deliveryCost === null) return []

  const config = benefit.config
  const deliveryMethodCode = readNullableString(config.deliveryMethodCode)
  if (deliveryMethodCode === null || deliveryMethodCode !== context.deliveryMethodCode) return []

  const discountType = readDiscountType(config.discountType)
  const value = readString(config.value, '0')
  const fractionDigits = getCurrencyFractionDigits(context)
  const raw = computeRawAmountPair(discountType, value, deliveryCost, deliveryCost, 1)
  const amountGross = roundHalfUpToMinorUnits(raw.rawGross, fractionDigits)

  const effect: DeliveryDiscountEffect = {
    type: 'DELIVERY_DISCOUNT',
    appliesTo: 'order',
    currency: context.currency,
    label: readLabels(config.labels),
    deliveryMethodCode,
    amountNet: amountGross,
    amountGross,
    basis: 'gross',
  }
  return [effect]
}

export function resolveEffects(benefits: NormalizedBenefit[], context: EvaluationContext, promotionId: string): ResolvedEffect[] {
  const effects: ResolvedEffect[] = []

  for (const benefit of benefits) {
    switch (benefit.type) {
      case 'cart_discount':
        effects.push(...resolveCartDiscount(benefit, context))
        break
      case 'product_discount':
        effects.push(...resolveProductDiscount(benefit, context))
        break
      case 'free_product':
        effects.push(...resolveFreeProduct(benefit, context, promotionId))
        break
      case 'buy_x_get_y':
        effects.push(...resolveBuyXGetY(benefit, context, promotionId))
        break
      case 'tiered_discount':
        effects.push(...resolveTieredDiscount(benefit, context))
        break
      case 'delivery_discount':
        effects.push(...resolveDeliveryDiscount(benefit, context))
        break
      default:
        // An unrecognized benefit type produces no effect and never aborts the rest of
        // the promotion's other benefits.
        break
    }
  }

  return effects
}
