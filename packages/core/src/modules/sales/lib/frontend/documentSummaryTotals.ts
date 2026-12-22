import {
  DEFAULT_AMOUNT_DECIMAL_PLACES,
  decimalToString,
  resolveExactDecimal,
  roundDecimal,
  toDecimal,
  type DecimalValue,
} from '@open-mercato/shared/lib/decimal'

const ZERO = toDecimal(0)

export type SummaryAdjustmentInput = {
  kind: string
  scope?: string | null
  amountNet?: number | null
  amountNetExact?: string | null
  amountGross?: number | null
  amountGrossExact?: string | null
}

export type SummaryTotalsRecord = {
  subtotalNetAmount?: number | null
  subtotalNetAmountExact?: string | null
  subtotalGrossAmount?: number | null
  subtotalGrossAmountExact?: string | null
  grandTotalNetAmount?: number | null
  grandTotalNetAmountExact?: string | null
  grandTotalGrossAmount?: number | null
  grandTotalGrossAmountExact?: string | null
  totalsMode?: 'computed' | 'external' | null
}

export type ResolvedDocumentSummarySubtotals = {
  subtotalNet: number | string | null | undefined
  subtotalGross: number | string | null | undefined
}

function readExact(exact: unknown, fallback: unknown): DecimalValue | null {
  const resolved = resolveExactDecimal(exact, fallback)
  return resolved === null ? null : toDecimal(resolved)
}

function readAdjustmentNet(adj: SummaryAdjustmentInput): DecimalValue {
  return readExact(adj.amountNetExact, adj.amountNet) ?? readExact(adj.amountGrossExact, adj.amountGross) ?? ZERO
}

function readAdjustmentGross(adj: SummaryAdjustmentInput, fallback: DecimalValue): DecimalValue {
  return readExact(adj.amountGrossExact, adj.amountGross) ?? fallback
}

/**
 * Derives the pre-adjustment lines subtotal shown in the document summary breakdown.
 *
 * `calculateDocumentTotals` persists post-adjustment values in `subtotalNetAmount` and
 * `subtotalGrossAmount` (equal to `grandTotalNetAmount` / `grandTotalGrossAmount`).
 * When showing itemized discounts, shipping, surcharges, tax, and returns, reversing
 * those adjustments keeps the visible summary arithmetically reconcilable without
 * changing the backend calculation contract or API payloads.
 *
 * Falls back to the persisted record values for external-amounts documents, truncated
 * adjustment lists, rows missing `scope`, subtotals that already differ from grand total,
 * or clamped totals where reversal would produce a negative subtotal.
 */
export function resolveDocumentSummarySubtotals(params: {
  record: SummaryTotalsRecord
  adjustments: readonly SummaryAdjustmentInput[]
  adjustmentsTruncated?: boolean
  decimalPlaces?: number
}): ResolvedDocumentSummarySubtotals {
  const { record, adjustments, adjustmentsTruncated = false } = params
  const fallbackNet = record.subtotalNetAmountExact ?? record.subtotalNetAmount
  const fallbackGross = record.subtotalGrossAmountExact ?? record.subtotalGrossAmount
  const fallback: ResolvedDocumentSummarySubtotals = {
    subtotalNet: fallbackNet,
    subtotalGross: fallbackGross,
  }

  if (record.totalsMode === 'external' || adjustmentsTruncated || adjustments.length === 0) {
    return fallback
  }

  const decimalPlaces = params.decimalPlaces ?? DEFAULT_AMOUNT_DECIMAL_PLACES
  const subtotalNet = readExact(record.subtotalNetAmountExact, record.subtotalNetAmount)
  const subtotalGross = readExact(record.subtotalGrossAmountExact, record.subtotalGrossAmount)
  const grandTotalNet = readExact(record.grandTotalNetAmountExact, record.grandTotalNetAmount)
  const grandTotalGross = readExact(record.grandTotalGrossAmountExact, record.grandTotalGrossAmount)

  if (!subtotalNet || !subtotalGross || !grandTotalNet || !grandTotalGross) {
    return fallback
  }

  const netMatchesGrand = subtotalNet.eq(grandTotalNet)
  const grossMatchesGrand = subtotalGross.eq(grandTotalGross)
  if (!netMatchesGrand && !grossMatchesGrand) {
    return fallback
  }

  let deltaNet = ZERO
  let deltaGross = ZERO

  for (const adj of adjustments) {
    // Require explicit scope on non-return rows so line-level adjustments are never reversed twice.
    if (adj.kind !== 'return' && adj.scope === undefined) {
      return fallback
    }

    const rawNet = readAdjustmentNet(adj)
    const rawGross = readAdjustmentGross(adj, rawNet)

    if (adj.kind === 'return') {
      deltaNet = deltaNet.minus(rawNet.abs())
      deltaGross = deltaGross.minus(rawGross.abs())
      continue
    }

    if (adj.scope && adj.scope !== 'order') {
      continue
    }

    switch (adj.kind) {
      case 'discount':
        deltaNet = deltaNet.minus(rawNet.abs())
        deltaGross = deltaGross.minus(rawGross.abs())
        break
      case 'tax': {
        const taxValue = rawGross.eq(0) ? rawNet : rawGross
        deltaGross = deltaGross.plus(taxValue.abs())
        break
      }
      case 'shipping':
        deltaNet = deltaNet.plus(rawNet.abs())
        deltaGross = deltaGross.plus(rawGross.abs())
        break
      case 'surcharge': {
        const netValue = rawNet.eq(0) ? rawGross : rawNet
        const grossValue = rawGross.eq(0) ? rawNet : rawGross
        deltaNet = deltaNet.plus(netValue.abs())
        deltaGross = deltaGross.plus(grossValue.abs())
        break
      }
      default:
        deltaNet = deltaNet.plus(rawNet)
        deltaGross = deltaGross.plus(rawGross)
        break
    }
  }

  const derivedNet = roundDecimal(grandTotalNet.minus(deltaNet), decimalPlaces)
  const derivedGross = roundDecimal(grandTotalGross.minus(deltaGross), decimalPlaces)

  return {
    subtotalNet: netMatchesGrand && !derivedNet.lt(0) ? decimalToString(derivedNet) : fallbackNet,
    subtotalGross: grossMatchesGrand && !derivedGross.lt(0) ? decimalToString(derivedGross) : fallbackGross,
  }
}
