import { compareDecimals, isDecimalInput } from '@open-mercato/shared/lib/decimal'
import type { MoneyInput } from '@open-mercato/shared/lib/money'

type CartTemplatePrice = {
  currencyCode: string
  unitPriceOverride?: MoneyInput | null
}

type CartTemplatePriceLine = CartTemplatePrice & {
  productId?: string | null
  variantId?: string | null
}

export function cartTemplatePricesEqual(left: CartTemplatePrice, right: CartTemplatePrice): boolean {
  if (left.currencyCode !== right.currencyCode) return false
  const leftOverride = left.unitPriceOverride
  const rightOverride = right.unitPriceOverride
  if (!leftOverride || !rightOverride) return !leftOverride && !rightOverride
  return leftOverride.currencyCode === rightOverride.currencyCode
    && isDecimalInput(leftOverride.amount)
    && isDecimalInput(rightOverride.amount)
    && compareDecimals(leftOverride.amount, rightOverride.amount) === 0
}

export function findConflictingCartTemplatePriceIndexes(lines: readonly CartTemplatePriceLine[]): number[] {
  const firstLineByCartKey = new Map<string, CartTemplatePriceLine>()
  const conflicts: number[] = []
  lines.forEach((line, index) => {
    const key = JSON.stringify([line.productId ?? null, line.variantId ?? null, line.currencyCode])
    const firstLine = firstLineByCartKey.get(key)
    if (firstLine && !cartTemplatePricesEqual(firstLine, line)) conflicts.push(index)
    if (!firstLine) firstLineByCartKey.set(key, line)
  })
  return conflicts
}
