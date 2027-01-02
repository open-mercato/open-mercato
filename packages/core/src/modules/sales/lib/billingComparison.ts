import { z } from 'zod'
import { decimalToString, isDecimalInput, isNegativeDecimal } from '@open-mercato/shared/lib/decimal'
import { createMoney, moneyInputSchema, type Currency } from '@open-mercato/shared/lib/money'
import { resolveAnchorDay, type RecurrenceSchedule } from './recurrence'
import { recurrenceInputSchema } from './recurrenceInput'

export const billingComparisonLineLimit = 200
const currencyCode = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/)
const exactDecimal = z.string().refine(isDecimalInput).transform((value) => decimalToString(value))
const lineNumber = z.number().int().min(0).max(2147483647)
const nonNegativeDecimal = exactDecimal.refine((value) => !isNegativeDecimal(value))
const nonNegativeMoney = moneyInputSchema.refine((money) => !isNegativeDecimal(money.amount))
const storedLine = z.object({
  id: z.string().uuid(),
  lineNumber,
  name: z.string().nullable(),
  quantityUnit: z.string().trim().nullable().optional(),
  quantity: exactDecimal,
  currencyCode,
  unitPriceNet: exactDecimal,
  discountAmount: exactDecimal,
})

export const billingComparisonSource = z.object({
  currencyCode,
  discountTotalAmount: exactDecimal,
  recurrence: recurrenceInputSchema.nullable(),
  cancelEffectiveOn: z.string().date().nullable().optional(),
  lines: z.array(storedLine).max(billingComparisonLineLimit),
})

export const billingComparisonQuote = z.object({
  quote: billingComparisonSource.pick({ currencyCode: true, discountTotalAmount: true }).extend({
    id: z.string().uuid(),
    tenantId: z.string().uuid(),
    organizationId: z.string().uuid(),
  }),
  lines: billingComparisonSource.shape.lines,
  recurrence: billingComparisonSource.shape.recurrence,
})

export const signedBillingTermsSchema = z.object({
  currencyCode,
  discountTotal: nonNegativeMoney,
  recurrence: recurrenceInputSchema.nullable(),
  lines: z.array(z.object({
    lineNumber,
    name: z.string().trim().min(1).max(300),
    quantityUnit: z.string().trim().max(60).optional(),
    quantity: nonNegativeDecimal,
    unitPrice: nonNegativeMoney,
    discount: nonNegativeMoney,
  })).min(1).max(billingComparisonLineLimit),
}).refine(({ lines }) => new Set(lines.map((line) => line.lineNumber)).size === lines.length)
  .refine(({ currencyCode: code, discountTotal, lines }) => (
    discountTotal.currencyCode === code && lines.every((line) => line.unitPrice.currencyCode === line.discount.currencyCode)
  ))

export type SignedBillingTerms = z.infer<typeof signedBillingTermsSchema>
type Source = z.infer<typeof billingComparisonSource>

const fields = [
  'currency', 'documentDiscount', 'frequency', 'startsOn', 'anchorDay', 'periodCount', 'cancellation',
  'line', 'lineNumber', 'item', 'quantity', 'quantityUnit', 'unitPrice', 'lineDiscount',
] as const

export const billingDifferenceSchema = z.object({
  field: z.enum(fields),
  lineNumber: lineNumber.nullable(),
  quote: z.string().nullable(),
  signed: z.string().nullable(),
  billing: z.string().nullable(),
})

export type BillingDifference = z.infer<typeof billingDifferenceSchema>

function recurrenceValues(schedule: RecurrenceSchedule | null) {
  return {
    frequency: schedule?.frequency ?? 'one_time',
    startsOn: schedule?.startsOn ?? null,
    anchorDay: schedule && schedule.frequency !== 'weekly' ? String(resolveAnchorDay(schedule)) : null,
    periodCount: schedule ? (schedule.periodCount == null ? 'open_ended' : String(schedule.periodCount)) : null,
  }
}

export function compareBillingTerms(quote: Source, signed: SignedBillingTerms, billing: Source, currencies: ReadonlyMap<string, Currency>): BillingDifference[] {
  const differences: BillingDifference[] = []
  function add(field: BillingDifference['field'], values: [string | null, string | null, string | null], lineNumber: number | null = null) {
    const [quote, signed, billing] = values
    if (quote !== signed || quote !== billing) differences.push({ field, lineNumber, quote, signed, billing })
  }
  function amount(value: string, code: string) {
    const currency = currencies.get(code)
    if (!currency) throw new Error('[internal] Billing comparison currency was not resolved')
    const money = createMoney(value, currency)
    return `${money.amount.toFixed()} ${money.currency.code}`
  }

  add('currency', [quote.currencyCode, signed.currencyCode, billing.currencyCode])
  add('documentDiscount', [
    amount(quote.discountTotalAmount, quote.currencyCode),
    amount(signed.discountTotal.amount, signed.discountTotal.currencyCode),
    amount(billing.discountTotalAmount, billing.currencyCode),
  ])
  const schedules = [quote.recurrence, signed.recurrence, billing.recurrence].map(recurrenceValues)
  for (const field of ['frequency', 'startsOn', 'anchorDay', 'periodCount'] as const) {
    add(field, [schedules[0][field], schedules[1][field], schedules[2][field]])
  }

  add('cancellation', [null, null, billing.cancelEffectiveOn ?? null])

  const quotedIds = new Set(quote.lines.map((line) => line.id))
  const billingById = new Map(billing.lines.map((line) => [line.id, line]))
  const signedLines = new Map(signed.lines.map((line) => [line.lineNumber, line]))
  function compareLine(number: number, original?: Source['lines'][number], current?: Source['lines'][number]) {
    const contract = signedLines.get(number)
    if (!original || !contract || !current) {
      add('line', [
        original ? original.name?.trim() || 'present' : null,
        contract?.name ?? null,
        current ? current.name?.trim() || 'present' : null,
      ], number)
    } else {
      add('lineNumber', [String(number), String(number), String(current.lineNumber)], number)
      add('item', [original.name?.trim() || null, contract.name, current.name?.trim() || null], number)
      add('quantity', [original.quantity, contract.quantity, current.quantity], number)
      add('quantityUnit', [original.quantityUnit || null, contract.quantityUnit || null, current.quantityUnit || null], number)
      add('unitPrice', [
        amount(original.unitPriceNet, original.currencyCode),
        amount(contract.unitPrice.amount, contract.unitPrice.currencyCode),
        amount(current.unitPriceNet, current.currencyCode),
      ], number)
      add('lineDiscount', [
        amount(original.discountAmount, original.currencyCode),
        amount(contract.discount.amount, contract.discount.currencyCode),
        amount(current.discountAmount, current.currencyCode),
      ], number)
    }
    signedLines.delete(number)
  }

  // Conversion copies line IDs. A replacement or renumbered line can reuse a number.
  for (const original of quote.lines) {
    compareLine(original.lineNumber, original, billingById.get(original.id))
  }
  for (const current of billing.lines) {
    if (!quotedIds.has(current.id)) compareLine(current.lineNumber, undefined, current)
  }
  for (const number of signedLines.keys()) compareLine(number)
  return differences
}
