import { canonicalizeUnitCode } from '@open-mercato/shared/lib/units/unitCodes'
import type { SalesQuote, SalesQuoteAdjustment, SalesQuoteLine } from '../data/entities'

export type PublicQuoteLine = {
  lineNumber: number | null
  kind: string
  name: string | null
  description: string | null
  quantity: string
  quantityUnit: string | null
  normalizedQuantity: string
  normalizedUnit: string | null
  uomSnapshot: { baseUnitCode: string | null; enteredUnitCode: string | null } | null
  currencyCode: string
  unitPriceNet: string
  unitPriceGross: string
  discountAmount: string
  discountPercent: string
  taxRate: string
  taxAmount: string
  totalNetAmount: string
  totalGrossAmount: string
  unitPriceReference: {
    enabled: boolean | null
    referenceUnitCode: string | null
    baseQuantity: string | null
    grossPerReference: string | null
    netPerReference: string | null
  } | null
}

export type PublicQuoteAdjustment = {
  scope: string
  kind: string
  label: string | null
  rate: string
  amountNet: string
  amountGross: string
  currencyCode: string | null
  position: number | null
  quoteLineId: string | null
}

export type PublicQuotePayload = {
  quote: {
    quoteNumber: string
    currencyCode: string
    validFrom: string | null
    validUntil: string | null
    status: string | null
    subtotalNetAmount: string
    subtotalGrossAmount: string
    discountTotalAmount: string
    taxTotalAmount: string
    grandTotalNetAmount: string
    grandTotalGrossAmount: string
  }
  lines: PublicQuoteLine[]
  adjustments: PublicQuoteAdjustment[]
  isExpired: boolean
}

export type SerializePublicQuoteInput = {
  quote: SalesQuote
  lines: SalesQuoteLine[]
  adjustments: SalesQuoteAdjustment[]
  now?: Date
}

function serializeUnitPriceReference(line: SalesQuoteLine): PublicQuoteLine['unitPriceReference'] {
  if (!line.uomSnapshot) return null
  const reference = line.uomSnapshot.unitPriceReference
  if (!reference) return null
  return {
    enabled: reference.enabled ?? null,
    referenceUnitCode: reference.referenceUnitCode ?? null,
    baseQuantity: reference.baseQuantity ?? null,
    grossPerReference: reference.grossPerReference ?? null,
    netPerReference: reference.netPerReference ?? null,
  }
}

function serializeLine(line: SalesQuoteLine): PublicQuoteLine {
  return {
    lineNumber: line.lineNumber ?? null,
    kind: line.kind,
    name: line.name ?? null,
    description: line.description ?? null,
    quantity: line.quantity,
    quantityUnit: canonicalizeUnitCode(line.quantityUnit) ?? null,
    normalizedQuantity: line.normalizedQuantity ?? line.quantity,
    normalizedUnit: canonicalizeUnitCode(line.normalizedUnit ?? line.quantityUnit) ?? null,
    uomSnapshot: line.uomSnapshot
      ? {
          baseUnitCode: line.uomSnapshot.baseUnitCode ?? null,
          enteredUnitCode: line.uomSnapshot.enteredUnitCode ?? null,
        }
      : null,
    currencyCode: line.currencyCode,
    unitPriceNet: line.unitPriceNet,
    unitPriceGross: line.unitPriceGross,
    discountAmount: line.discountAmount,
    discountPercent: line.discountPercent,
    taxRate: line.taxRate,
    taxAmount: line.taxAmount,
    totalNetAmount: line.totalNetAmount,
    totalGrossAmount: line.totalGrossAmount,
    unitPriceReference: serializeUnitPriceReference(line),
  }
}

function serializeAdjustment(adjustment: SalesQuoteAdjustment): PublicQuoteAdjustment {
  return {
    scope: adjustment.scope,
    kind: adjustment.kind,
    label: adjustment.label ?? adjustment.code ?? null,
    rate: adjustment.rate,
    amountNet: adjustment.amountNet,
    amountGross: adjustment.amountGross,
    currencyCode: adjustment.currencyCode ?? null,
    position: adjustment.position ?? null,
    quoteLineId: adjustment.quoteLine?.id ?? null,
  }
}

/**
 * Serializes a sent quote for customer-facing surfaces (the public token page and,
 * from PR 2, the customer portal). The shape is the historical
 * `GET /api/sales/quotes/public/[token]` body; callers add `viewTracking` and `seller`.
 */
export function serializePublicQuote({ quote, lines, adjustments, now = new Date() }: SerializePublicQuoteInput): PublicQuotePayload {
  const isExpired = !!quote.validUntil && quote.validUntil.getTime() < now.getTime()
  return {
    quote: {
      quoteNumber: quote.quoteNumber,
      currencyCode: quote.currencyCode,
      validFrom: quote.validFrom?.toISOString() ?? null,
      validUntil: quote.validUntil?.toISOString() ?? null,
      status: quote.status ?? null,
      subtotalNetAmount: quote.subtotalNetAmount,
      subtotalGrossAmount: quote.subtotalGrossAmount,
      discountTotalAmount: quote.discountTotalAmount,
      taxTotalAmount: quote.taxTotalAmount,
      grandTotalNetAmount: quote.grandTotalNetAmount,
      grandTotalGrossAmount: quote.grandTotalGrossAmount,
    },
    lines: lines.map(serializeLine),
    adjustments: adjustments.map(serializeAdjustment),
    isExpired,
  }
}
