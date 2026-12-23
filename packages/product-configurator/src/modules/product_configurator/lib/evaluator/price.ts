import {
  addMoney,
  multiplyMoney,
  restoreMoney,
  roundMoney,
  zeroMoney,
  type MoneyRounding,
} from '@open-mercato/shared/lib/money'
import { hashConfiguration } from '../hash'
import {
  canonicalDecimal,
  PRICE_SCALE,
  QUANTITY_SCALE,
  toScaled,
  toScaledExact,
} from '../money'
import { ConfiguratorEvaluationError } from './errors'
import type { PricedBomLine, PriceResult, SkuQuantity, StructureBomLine, StructureResult } from './types'

export type PriceInput = {
  structure: StructureResult
  unitPrices: Readonly<Record<string, string>>
  currencyExponent: number
}

export function totalQuantitiesBySku(bom: readonly StructureBomLine[]): SkuQuantity[] {
  const totals = new Map<string, bigint>()
  for (const line of bom) {
    totals.set(line.sku, (totals.get(line.sku) ?? 0n) + toScaledExact(line.quantity, QUANTITY_SCALE))
  }
  return [...totals].map(([sku, quantity]) => ({ sku, quantity: canonicalDecimal(quantity, QUANTITY_SCALE) }))
}

export function evaluatePrice(input: PriceInput): PriceResult {
  const { structure, unitPrices, currencyExponent } = input
  const currency = restoreMoney({
    amount: '0',
    currencyCode: structure.currencyCode,
    currencyDecimalPlaces: currencyExponent,
  }).currency
  const rounding: MoneyRounding = { decimalPlaces: currencyExponent, mode: 'halfUp' }
  let netPrice = zeroMoney(currency)
  const bom: PricedBomLine[] = []
  const hashedBom: { sku: string; quantity: string; unitPrice: string; total: string }[] = []

  const missing = new Set<string>()

  for (const line of structure.bom) {
    const rawUnitPrice = Object.hasOwn(unitPrices, line.sku) ? unitPrices[line.sku] : undefined
    if (rawUnitPrice === undefined) {
      missing.add(line.sku)
      continue
    }
    const unitPriceScaled = toScaledExact(rawUnitPrice, PRICE_SCALE)
    const quantityScaled = toScaledExact(line.quantity, QUANTITY_SCALE)
    const unitMoney = restoreMoney({
      amount: canonicalDecimal(unitPriceScaled, PRICE_SCALE),
      currencyCode: structure.currencyCode,
      currencyDecimalPlaces: currencyExponent,
    })
    const lineTotalMoney = roundMoney(
      multiplyMoney(unitMoney, canonicalDecimal(quantityScaled, QUANTITY_SCALE)),
      rounding,
    )
    const totalScaled = toScaledExact(lineTotalMoney.amount.toFixed(currencyExponent), currencyExponent)
    netPrice = addMoney(netPrice, lineTotalMoney)
    bom.push({
      ...line,
      unitPrice: canonicalDecimal(unitPriceScaled, PRICE_SCALE),
      total: lineTotalMoney.amount.toFixed(currencyExponent),
    })
    hashedBom.push({
      sku: line.sku,
      quantity: quantityScaled.toString(),
      unitPrice: unitPriceScaled.toString(),
      total: totalScaled.toString(),
    })
  }

  if (missing.size > 0) throw new ConfiguratorEvaluationError('price_missing', { skus: [...missing] })

  const scaledCalculated: Record<string, string> = {}
  for (const [key, value] of Object.entries(structure.calculated)) {
    scaledCalculated[key] = toScaled(value, QUANTITY_SCALE).toString()
  }

  return {
    currencyCode: structure.currencyCode,
    currencyExponent,
    bom,
    skuQuantities: totalQuantitiesBySku(structure.bom),
    netPrice: netPrice.amount.toFixed(currencyExponent),
    hash: hashConfiguration({
      modelVersionId: structure.modelVersionId,
      modelVersionHash: structure.modelVersionHash,
      selections: structure.selections,
      calculated: scaledCalculated,
      forced: structure.forced,
      errors: structure.errors,
      warnings: structure.warnings,
      bom: hashedBom,
      currencyCode: structure.currencyCode,
      priceKindId: structure.priceKindId,
    }),
  }
}
