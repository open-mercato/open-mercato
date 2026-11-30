import {
  addDecimals,
  compareDecimals,
  countDecimalPlaces,
  decimalToString,
  decimalsEqual,
  isNegativeDecimal,
  isZeroDecimal,
  sumDecimals,
  type DecimalInput,
} from '@open-mercato/shared/lib/decimal'

/** Ledger journal amounts are non-negative decimal strings with at most four decimal places. */
export const LEDGER_AMOUNT_SCALE = 4

export const POSTABLE_LINE_KINDS = ['product', 'service', 'shipping'] as const

/**
 * The exact decimal strings `ExactDecimalType` maps the `sales` numeric columns
 * to (the values the sales API exposes as `<field>Exact`). They are never
 * converted to a JavaScript number.
 */
export type InvoiceAmountSource = {
  grandTotalGrossAmount: string
}

export type InvoiceLineAmountSource = {
  id: string
  kind: string
  totalNetAmount: string
  taxAmount: string
}

export type PostingAccountIds = {
  receivableAccountId: string
  vatOutputAccountId: string
}

export type JournalLineDraft = {
  accountId: string
  debit?: string
  credit?: string
}

export type UnpostableReason =
  | 'amount_scale'
  | 'negative_revenue'
  | 'negative_tax'
  | 'nonpositive_receivable'
  | 'too_few_lines'

export type JournalLinesResult =
  | { ok: true; lines: JournalLineDraft[] }
  | { ok: false; reason: UnpostableReason }

export function isPostableLineKind(kind: string): boolean {
  return (POSTABLE_LINE_KINDS as readonly string[]).includes(kind)
}

/** Whether the header gross total equals the sum of line net totals plus line taxes, exactly. */
export function invoiceTotalsBalance(
  invoice: InvoiceAmountSource,
  lines: ReadonlyArray<InvoiceLineAmountSource>,
): boolean {
  const lineNet = sumDecimals(lines.map((line) => line.totalNetAmount))
  const lineTax = sumDecimals(lines.map((line) => line.taxAmount))
  return decimalsEqual(invoice.grandTotalGrossAmount, addDecimals(lineNet, lineTax))
}

/** Whether a stored amount carries a non-zero digit beyond the ledger's four decimal places. */
export function exceedsLedgerScale(value: DecimalInput): boolean {
  return countDecimalPlaces(value) > LEDGER_AMOUNT_SCALE
}

function isPositive(value: DecimalInput): boolean {
  return compareDecimals(value, 0) > 0
}

/**
 * Builds the base-currency journal lines of one invoice: a receivable debit for
 * the gross total, one revenue credit per line with a positive net total on the
 * line's assigned account, and one aggregated output VAT credit when the line
 * taxes sum to a positive amount. Zero amounts produce no line. The caller has
 * already checked the line kinds, the account assignment and the balance
 * identity; this function only refuses amounts the ledger cannot book.
 */
export function buildInvoiceJournalLines(
  invoice: InvoiceAmountSource,
  lines: ReadonlyArray<InvoiceLineAmountSource>,
  accountByLineId: ReadonlyMap<string, string>,
  accounts: PostingAccountIds,
): JournalLinesResult {
  const amounts = [invoice.grandTotalGrossAmount, ...lines.flatMap((line) => [line.totalNetAmount, line.taxAmount])]
  if (amounts.some(exceedsLedgerScale)) return { ok: false, reason: 'amount_scale' }
  if (lines.some((line) => isNegativeDecimal(line.totalNetAmount))) return { ok: false, reason: 'negative_revenue' }
  const taxTotal = sumDecimals(lines.map((line) => line.taxAmount))
  if (isNegativeDecimal(taxTotal)) return { ok: false, reason: 'negative_tax' }
  if (!isPositive(invoice.grandTotalGrossAmount)) return { ok: false, reason: 'nonpositive_receivable' }

  const journal: JournalLineDraft[] = [
    { accountId: accounts.receivableAccountId, debit: decimalToString(invoice.grandTotalGrossAmount) },
  ]
  for (const line of lines) {
    if (isZeroDecimal(line.totalNetAmount)) continue
    const accountId = accountByLineId.get(line.id)
    if (!accountId) throw new Error(`[internal] No revenue account assigned to invoice line ${line.id}`)
    journal.push({ accountId, credit: decimalToString(line.totalNetAmount) })
  }
  if (isPositive(taxTotal)) {
    journal.push({ accountId: accounts.vatOutputAccountId, credit: decimalToString(taxTotal) })
  }
  if (journal.length < 2) return { ok: false, reason: 'too_few_lines' }
  return { ok: true, lines: journal }
}
