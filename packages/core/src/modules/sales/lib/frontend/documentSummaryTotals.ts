import type { MoneyInput } from '@open-mercato/shared/lib/money'
import type { SalesDocumentAmounts } from '../types'

type NullableFields<T> = {
  [K in keyof T]?: T[K] | null
}

export type SummaryTotalsRecord = NullableFields<
  Pick<
    SalesDocumentAmounts,
    | 'subtotalNetAmount'
    | 'subtotalNetAmountExact'
    | 'subtotalGrossAmount'
    | 'subtotalGrossAmountExact'
  >
> & {
  lineSubtotalNet?: MoneyInput | null
  lineSubtotalGross?: MoneyInput | null
  currencyCode?: string | null
  totalsMode?: 'computed' | 'external' | null
}

export type ResolvedDocumentSummarySubtotals = {
  subtotalNet: number | string | null | undefined
  subtotalGross: number | string | null | undefined
}

function readMatchingMoneyAmount(
  money: MoneyInput | null | undefined,
  documentCurrencyCode: string | null | undefined,
): string | null {
  if (!money || typeof money.amount !== 'string') return null
  const amount = money.amount.trim()
  if (amount.length === 0) return null
  const expectedCurrency = typeof documentCurrencyCode === 'string' ? documentCurrencyCode.trim().toUpperCase() : ''
  const moneyCurrency = typeof money.currencyCode === 'string' ? money.currencyCode.trim().toUpperCase() : ''
  if (expectedCurrency && moneyCurrency && expectedCurrency !== moneyCurrency) {
    return null
  }
  return amount
}

/**
 * Resolves the pre-adjustment line subtotals shown in the Sales document summary breakdown.
 *
 * `calculateDocumentTotals` persists post-adjustment values in `subtotalNetAmount` and
 * `subtotalGrossAmount` (equal to `grandTotalNetAmount` / `grandTotalGrossAmount`) for
 * API backward compatibility. Single-document reads attach the authoritative exact line
 * sums as `lineSubtotalNet` / `lineSubtotalGross` (`MoneyInput`), kept unrounded at the
 * document currency's precision so rounding happens only at the formatting boundary.
 *
 * Documents with `totalsMode === 'external'` always preserve their caller-supplied
 * persisted subtotal fields.
 */
export function resolveDocumentSummarySubtotals(params: {
  record: SummaryTotalsRecord
}): ResolvedDocumentSummarySubtotals {
  const { record } = params
  const fallbackNet = record.subtotalNetAmountExact ?? record.subtotalNetAmount
  const fallbackGross = record.subtotalGrossAmountExact ?? record.subtotalGrossAmount

  if (record.totalsMode === 'external') {
    return {
      subtotalNet: fallbackNet,
      subtotalGross: fallbackGross,
    }
  }

  return {
    subtotalNet: readMatchingMoneyAmount(record.lineSubtotalNet, record.currencyCode) ?? fallbackNet,
    subtotalGross: readMatchingMoneyAmount(record.lineSubtotalGross, record.currencyCode) ?? fallbackGross,
  }
}
