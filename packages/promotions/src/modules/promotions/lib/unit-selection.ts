import {
  addDecimals,
  compareDecimals,
  decimalToString,
  divideDecimals,
  MAX_DECIMAL_EXPONENT,
  MAX_DECIMAL_INTEGER_DIGITS,
  minDecimal,
  multiplyDecimals,
  parseDecimal,
  subtractDecimals,
  sumDecimals,
  toDecimal,
  type DecimalValue,
} from '@open-mercato/shared/lib/decimal'
import type { EnrichedEvaluateItem, EvaluationContext, NormalizedBenefit, UnitSelection } from './types'

// Step 2.3a — `selectUnits(benefit, context)` (SPEC-055 §Evaluation Engine Data Flow Pass 3,
// §Data Models "Benefit"/"Quantity caps", §Amendment — 2026-09-07 B.1-B.4). Pure: no DB
// access, no system-clock reads. Orders the benefit's qualifying units/lines by its
// `selector`, then spends the cart-wide `maxQuantity`/`maxLines`/`quantityStep` budget
// across them in the configured order, with a deterministic `lineId`-ascending tie-break.
//
// Does not compute money, does not resolve tiers, does not gate `buy_x_get_y`'s trigger
// condition — those stay `lib/effect-resolvers.ts`'s job (Step 2.3b) and read this
// function's output as an input.

type QuantityCapSelector = 'all' | 'cart_order' | 'cheapest' | 'most_expensive' | 'nth'

type QuantityCapConfig = {
  maxQuantity: number | null
  maxLines: number | null
  quantityStep: number | null
  selector: QuantityCapSelector | null
  nthPosition: number | null
}

function isQuantityCapSelector(value: unknown): value is QuantityCapSelector {
  return (
    value === 'all' ||
    value === 'cart_order' ||
    value === 'cheapest' ||
    value === 'most_expensive' ||
    value === 'nth'
  )
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function readNullableNumber(value: unknown): number | null {
  return typeof value === 'number' ? value : null
}

function readQuantityCapConfig(config: Record<string, unknown>): QuantityCapConfig {
  return {
    maxQuantity: readNullableNumber(config.maxQuantity),
    maxLines: readNullableNumber(config.maxLines),
    quantityStep: readNullableNumber(config.quantityStep),
    selector: isQuantityCapSelector(config.selector) ? config.selector : null,
    nthPosition: readNullableNumber(config.nthPosition),
  }
}

// Dispatches on `benefit.type` to find the items this specific benefit's cap may ever
// discount (§Benefit application target). `cart_discount`/`free_product`/
// `delivery_discount` are always `applies_to: 'order'` only, so they — along with any
// unrecognized type — fall through to an empty set; the caller's `appliesTo === 'order'`
// check returns an empty UnitSelection regardless, so this never throws.
function selectQualifyingItems(
  benefit: NormalizedBenefit,
  context: EvaluationContext,
): EnrichedEvaluateItem[] {
  switch (benefit.type) {
    case 'product_discount': {
      const productId = readNullableString(benefit.config.productId)
      const limitToCategoryId = readNullableString(benefit.config.limitToCategoryId)
      return context.items.filter((item) => {
        if (productId !== null && item.productId !== productId) return false
        if (limitToCategoryId !== null && !item.categoryIds.includes(limitToCategoryId)) return false
        return true
      })
    }
    case 'buy_x_get_y': {
      // The reward side only — `triggerProductId`/`triggerCategoryId`/`triggerQuantity`
      // gate whether the reward condition is met at all, which is effect-resolvers.ts's
      // job, not this function's.
      const rewardProductId = readNullableString(benefit.config.rewardProductId)
      const rewardVariantId = readNullableString(benefit.config.rewardVariantId)
      return context.items.filter((item) => {
        if (rewardProductId !== null && item.productId !== rewardProductId) return false
        if (rewardVariantId !== null && item.variantId !== rewardVariantId) return false
        return true
      })
    }
    case 'tiered_discount': {
      const limitToCategoryId = readNullableString(benefit.config.limitToCategoryId)
      return context.items.filter((item) => {
        if (limitToCategoryId !== null && !item.categoryIds.includes(limitToCategoryId)) return false
        return true
      })
    }
    default:
      return []
  }
}

type LineCandidate = {
  item: EnrichedEvaluateItem
  sourceIndex: number
  quantity: DecimalValue
  lineQuantity: number
}

function buildIndexByItem(allItems: EnrichedEvaluateItem[]): Map<EnrichedEvaluateItem, number> {
  const indexByItem = new Map<EnrichedEvaluateItem, number>()
  allItems.forEach((item, index) => indexByItem.set(item, index))
  return indexByItem
}

// Price- and cart-order comparisons always finish with the `lineId`-ascending tie-break
// the Benefit table states explicitly, so a re-evaluation of an unchanged cart is
// byte-identical (TC-PROM-064).
function compareLineCandidates(a: LineCandidate, b: LineCandidate, selector: QuantityCapSelector | null): number {
  if (selector === 'cheapest' || selector === 'nth') {
    const priceDiff = compareDecimals(parseDecimal(a.item.unitPriceNet) ?? 0, parseDecimal(b.item.unitPriceNet) ?? 0)
    if (priceDiff !== 0) return priceDiff
  } else if (selector === 'most_expensive') {
    const priceDiff = compareDecimals(parseDecimal(b.item.unitPriceNet) ?? 0, parseDecimal(a.item.unitPriceNet) ?? 0)
    if (priceDiff !== 0) return priceDiff
  } else {
    // `cart_order`, `all`, and the uncapped/no-selector default all preserve cart order.
    if (a.sourceIndex !== b.sourceIndex) return a.sourceIndex - b.sourceIndex
  }
  if (a.item.lineId !== b.item.lineId) return a.item.lineId < b.item.lineId ? -1 : 1
  return 0
}

// `big.js` rounding mode 0 is ROUND_DOWN (truncation toward zero). Using it directly
// avoids float coercion and never rounds a 300-digit value up into MAX_DECIMAL_INTEGER_DIGITS.
function floorNonNegativeQuantity(parsed: DecimalValue): DecimalValue | null {
  if (parsed.lte(0)) return null
  const floored = parsed.round(0, 0)
  return floored.lte(0) ? null : floored
}

// Computes exact integer floor(dividend / divisor) for positive decimals without letting
// `divideDecimals`'s default DP=50 + ROUND_HALF_UP overshoot (e.g. 0.999...(51 nines) / 1 → 1)
// or round a diff-299 quotient up into MAX_DECIMAL_INTEGER_DIGITS.
export function floorNonNegativeQuotient(dividend: DecimalValue, divisor: DecimalValue): DecimalValue | null {
  if (dividend.lte(0) || divisor.lte(0)) return null
  if (dividend.lt(divisor)) return toDecimal(0)
  if (divisor.eq(1)) return dividend.round(0, 0)
  const expDiff = dividend.e - divisor.e
  if (expDiff >= MAX_DECIMAL_INTEGER_DIGITS) return null
  if (expDiff === MAX_DECIMAL_INTEGER_DIGITS - 1) {
    const scaled = multiplyDecimals(dividend, '0.1')
    const hi = floorNonNegativeQuotient(scaled, divisor)
    if (hi === null || hi.e >= MAX_DECIMAL_INTEGER_DIGITS - 1) return null
    const hiTimesTen = multiplyDecimals(hi, 10)
    const remainder = subtractDecimals(dividend, multiplyDecimals(hiTimesTen, divisor))
    const lo = floorNonNegativeQuotient(remainder, divisor) ?? toDecimal(0)
    const combined = addDecimals(hiTimesTen, lo)
    return combined
  }
  const precision = Math.min(MAX_DECIMAL_EXPONENT, Math.max(50, dividend.c.length + divisor.c.length + 2))
  const raw = divideDecimals(dividend, divisor, precision)
  let floored = raw.round(0, 0)
  if (floored.gt(0) && floored.e + divisor.e < MAX_DECIMAL_INTEGER_DIGITS - 1 && multiplyDecimals(floored, divisor).gt(dividend)) {
    floored = subtractDecimals(floored, 1)
  }
  if (floored.e < MAX_DECIMAL_INTEGER_DIGITS - 1 && floored.e + divisor.e < MAX_DECIMAL_INTEGER_DIGITS - 1) {
    const next = addDecimals(floored, 1)
    if (next.e + divisor.e < MAX_DECIMAL_INTEGER_DIGITS - 1 && multiplyDecimals(next, divisor).lte(dividend)) {
      return next
    }
  }
  return floored
}

function selectUnitsForLineTarget(
  qualifyingItems: EnrichedEvaluateItem[],
  allItems: EnrichedEvaluateItem[],
  cap: QuantityCapConfig,
): UnitSelection {
  const indexByItem = buildIndexByItem(allItems)
  const candidates: LineCandidate[] = []
  for (const item of qualifyingItems) {
    const quantity = parseDecimal(item.quantity)
    if (quantity === null || quantity.lte(0)) continue
    const lineQuantity = Number(decimalToString(quantity))
    if (!Number.isFinite(lineQuantity) || lineQuantity <= 0) continue
    candidates.push({
      item,
      sourceIndex: indexByItem.get(item) ?? 0,
      quantity,
      lineQuantity,
    })
  }
  const ordered = [...candidates].sort((a, b) => compareLineCandidates(a, b, cap.selector))

  if (cap.selector === 'nth') {
    const position = cap.nthPosition ?? 0
    if (!Number.isInteger(position) || position < 1) return { lines: [], totalQuantity: 0 }
    const picked = ordered[position - 1]
    if (!picked) return { lines: [], totalQuantity: 0 }
    return {
      lines: [
        {
          lineId: picked.item.lineId,
          productId: picked.item.productId,
          variantId: picked.item.variantId,
          lineQuantity: picked.lineQuantity,
          appliedQuantity: picked.lineQuantity,
          unitPriceNet: picked.item.unitPriceNet,
          unitPriceGross: picked.item.unitPriceGross,
        },
      ],
      totalQuantity: picked.lineQuantity,
    }
  }

  // Under `applies_to: 'line'`, a cap spends whole lines: cover a qualifying line only
  // when covering it in full would not exceed the remaining `maxQuantity`/`maxLines`
  // budget; otherwise skip it and keep checking the REMAINING lines (never stop at the
  // first line that does not fit — the Benefit table's own worked example requires this).
  let remainingQuantityBudget: DecimalValue | null = null
  if (cap.maxQuantity !== null) {
    const parsedMaxQuantity = parseDecimal(cap.maxQuantity)
    if (parsedMaxQuantity === null || parsedMaxQuantity.lte(0)) return { lines: [], totalQuantity: 0 }
    remainingQuantityBudget = parsedMaxQuantity
  }
  let remainingLineBudget = cap.maxLines ?? Infinity
  const appliedQuantities: DecimalValue[] = []
  const lines: UnitSelection['lines'] = []

  for (const candidate of ordered) {
    const fitsQuantity = remainingQuantityBudget === null || candidate.quantity.lte(remainingQuantityBudget)
    if (fitsQuantity && remainingLineBudget >= 1) {
      lines.push({
        lineId: candidate.item.lineId,
        productId: candidate.item.productId,
        variantId: candidate.item.variantId,
        lineQuantity: candidate.lineQuantity,
        appliedQuantity: candidate.lineQuantity,
        unitPriceNet: candidate.item.unitPriceNet,
        unitPriceGross: candidate.item.unitPriceGross,
      })
      appliedQuantities.push(candidate.quantity)
      if (remainingQuantityBudget !== null) {
        remainingQuantityBudget = subtractDecimals(remainingQuantityBudget, candidate.quantity)
      }
      remainingLineBudget -= 1
    }
  }

  const totalQuantity = appliedQuantities.length === 0 ? 0 : Number(decimalToString(sumDecimals(appliedQuantities)))
  return { lines, totalQuantity }
}

type UnitLineGroup = {
  item: EnrichedEvaluateItem
  sourceIndex: number
  lineQuantity: number
  unitCount: DecimalValue
}

// Keep one entry per qualifying line carrying its floored whole-unit count instead of
// materializing one candidate object per unit: O(lines) time and memory even for huge
// quantities, and duplicate `lineId` entries can never merge into `appliedQuantity > lineQuantity`.
function buildUnitGroups(qualifyingItems: EnrichedEvaluateItem[], allItems: EnrichedEvaluateItem[]): UnitLineGroup[] {
  const indexByItem = buildIndexByItem(allItems)
  const groups: UnitLineGroup[] = []
  for (const item of qualifyingItems) {
    const quantity = parseDecimal(item.quantity)
    if (quantity === null) continue
    const unitCount = floorNonNegativeQuantity(quantity)
    if (unitCount === null) continue
    groups.push({
      item,
      sourceIndex: indexByItem.get(item) ?? 0,
      lineQuantity: Number(decimalToString(quantity)),
      unitCount,
    })
  }
  return groups
}

function compareUnitGroups(left: UnitLineGroup, right: UnitLineGroup, selector: QuantityCapSelector | null): number {
  if (selector === 'cheapest' || selector === 'nth') {
    const priceDiff = compareDecimals(parseDecimal(left.item.unitPriceNet) ?? 0, parseDecimal(right.item.unitPriceNet) ?? 0)
    if (priceDiff !== 0) return priceDiff
  } else if (selector === 'most_expensive') {
    const priceDiff = compareDecimals(parseDecimal(right.item.unitPriceNet) ?? 0, parseDecimal(left.item.unitPriceNet) ?? 0)
    if (priceDiff !== 0) return priceDiff
  } else {
    if (left.sourceIndex !== right.sourceIndex) return left.sourceIndex - right.sourceIndex
  }
  if (left.item.lineId !== right.item.lineId) return left.item.lineId < right.item.lineId ? -1 : 1
  return left.sourceIndex - right.sourceIndex
}

function selectUnitsForUnitTarget(
  qualifyingItems: EnrichedEvaluateItem[],
  allItems: EnrichedEvaluateItem[],
  cap: QuantityCapConfig,
): UnitSelection {
  const groups = buildUnitGroups(qualifyingItems, allItems)
  const ordered = [...groups].sort((left, right) => compareUnitGroups(left, right, cap.selector))

  if (cap.selector === 'nth') {
    const position = cap.nthPosition ?? 0
    if (!Number.isInteger(position) || position < 1) return { lines: [], totalQuantity: 0 }
    const parsedPosition = parseDecimal(position)
    if (parsedPosition === null) return { lines: [], totalQuantity: 0 }
    let remaining = subtractDecimals(parsedPosition, 1)
    for (const group of ordered) {
      if (remaining.lt(group.unitCount)) {
        return {
          lines: [
            {
              lineId: group.item.lineId,
              productId: group.item.productId,
              variantId: group.item.variantId,
              lineQuantity: group.lineQuantity,
              appliedQuantity: 1,
              unitPriceNet: group.item.unitPriceNet,
              unitPriceGross: group.item.unitPriceGross,
            },
          ],
          totalQuantity: 1,
        }
      }
      remaining = subtractDecimals(remaining, group.unitCount)
    }
    return { lines: [], totalQuantity: 0 }
  }

  // Under `applies_to: 'unit'`, units are consumed in whole blocks of `quantityStep`
  // (default 1). `maxLines` counts distinct TOUCHED lines, not fully-covered lines — once
  // the touched-line budget is spent, a brand-new line is skipped even if `maxQuantity`
  // budget remains; an already-touched line keeps receiving blocks until its own run (or
  // the quantity budget) runs out.
  const stepDecimal = parseDecimal(cap.quantityStep ?? 1)
  if (stepDecimal === null || stepDecimal.lte(0)) return { lines: [], totalQuantity: 0 }
  let remainingQuantityBudget: DecimalValue | null = null
  if (cap.maxQuantity !== null) {
    const parsedMaxQuantity = parseDecimal(cap.maxQuantity)
    if (parsedMaxQuantity === null || parsedMaxQuantity.lte(0)) return { lines: [], totalQuantity: 0 }
    remainingQuantityBudget = parsedMaxQuantity
  }
  if (cap.maxLines !== null && (!Number.isFinite(cap.maxLines) || cap.maxLines <= 0)) {
    return { lines: [], totalQuantity: 0 }
  }
  const maxLinesBudget = cap.maxLines ?? Infinity
  let touchedLinesCount = 0
  const appliedQuantities: DecimalValue[] = []
  const lines: UnitSelection['lines'] = []

  for (const group of ordered) {
    if (touchedLinesCount >= maxLinesBudget) continue

    const available =
      remainingQuantityBudget === null ? group.unitCount : minDecimal(group.unitCount, remainingQuantityBudget)
    const blocks = floorNonNegativeQuotient(available, stepDecimal)
    if (blocks === null || blocks.lte(0)) continue
    const appliedDecimal = multiplyDecimals(blocks, stepDecimal)

    if (appliedDecimal.gt(0)) {
      lines.push({
        lineId: group.item.lineId,
        productId: group.item.productId,
        variantId: group.item.variantId,
        lineQuantity: group.lineQuantity,
        appliedQuantity: Number(decimalToString(appliedDecimal)),
        unitPriceNet: group.item.unitPriceNet,
        unitPriceGross: group.item.unitPriceGross,
      })
      appliedQuantities.push(appliedDecimal)
      if (remainingQuantityBudget !== null) {
        remainingQuantityBudget = subtractDecimals(remainingQuantityBudget, appliedDecimal)
      }
      touchedLinesCount += 1
    }
  }

  const totalQuantity = appliedQuantities.length === 0 ? 0 : Number(decimalToString(sumDecimals(appliedQuantities)))
  return { lines, totalQuantity }
}

export function selectUnits(benefit: NormalizedBenefit, context: EvaluationContext): UnitSelection {
  if (benefit.appliesTo === 'order') {
    return { lines: [], totalQuantity: 0 }
  }

  const qualifyingItems = selectQualifyingItems(benefit, context)
  const cap = readQuantityCapConfig(benefit.config)

  if (benefit.appliesTo === 'line') {
    return selectUnitsForLineTarget(qualifyingItems, context.items, cap)
  }

  return selectUnitsForUnitTarget(qualifyingItems, context.items, cap)
}
