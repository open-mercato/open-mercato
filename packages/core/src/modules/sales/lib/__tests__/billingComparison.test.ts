import { resolveCurrency } from '@open-mercato/shared/lib/money'
import { billingComparisonSource, compareBillingTerms, signedBillingTermsSchema } from '../billingComparison'

const scope = { tenantId: 'tenant', organizationId: 'organization' }
const currencies = async () => new Map(await Promise.all(['USD', 'EUR'].map(async (code) => [
  code,
  await resolveCurrency({
    resolve: <T,>() => ({ getCurrency: () => ({ code, decimalPlaces: 2, symbol: null }) }) as T,
  }, { ...scope, code }),
] as const)))

const line = {
  id: 'ed419e2b-5767-4f8c-a527-f52cec84bb99',
  name: 'Support seats',
  lineNumber: 1,
  currencyCode: 'USD',
  quantity: '5.0000',
  unitPriceNet: '90071992547409.931',
  discountAmount: '12.10',
}
const recurrence = { frequency: 'monthly', startsOn: '2027-02-28', periodCount: 12, anchorDay: 31 }
const source = { currencyCode: 'USD', discountTotalAmount: '12.10', recurrence, lines: [line] }
const signed = {
  currencyCode: 'USD',
  discountTotal: { amount: '12.1', currencyCode: 'USD' },
  recurrence,
  lines: [{
    lineNumber: 1,
    name: 'Support seats',
    quantity: '5',
    unitPrice: { amount: '90071992547409.9310', currencyCode: 'USD' },
    discount: { amount: '12.1', currencyCode: 'USD' },
  }],
}

describe('quote, signed terms and billing basis', () => {
  it.each([
    ['quantity', { lines: [{ ...signed.lines[0], quantity: '-2' }] }],
    ['unit price', { lines: [{ ...signed.lines[0], unitPrice: { amount: '-50', currencyCode: 'USD' } }] }],
    ['line discount', { lines: [{ ...signed.lines[0], discount: { amount: '-0.01', currencyCode: 'USD' } }] }],
    ['total discount', { discountTotal: { amount: '-7', currencyCode: 'USD' } }],
  ])('rejects a negative signed %s', (_field, override) => {
    expect(signedBillingTermsSchema.safeParse({ ...signed, ...override }).success).toBe(false)
  })

  it('accepts zero signed amounts', () => {
    const zero = { amount: '0', currencyCode: 'USD' }
    expect(signedBillingTermsSchema.safeParse({
      ...signed,
      discountTotal: zero,
      lines: [{ ...signed.lines[0], quantity: '0', unitPrice: zero, discount: zero }],
    }).success).toBe(true)
  })

  it('matches equivalent decimal representations without rounding', async () => {
    const record = billingComparisonSource.parse(source)
    expect(compareBillingTerms(record, signedBillingTermsSchema.parse(signed), record, await currencies())).toEqual([])
  })

  it('flags independently changed terms on their originating side', async () => {
    const record = billingComparisonSource.parse(source)
    const signedRecord = signedBillingTermsSchema.parse({
      ...signed, recurrence: { ...recurrence, anchorDay: null, periodCount: null },
    })
    const billing = billingComparisonSource.parse({
      ...source, currencyCode: 'EUR', discountTotalAmount: '11',
      lines: [{
        ...line, name: 'Support seats plus', quantity: '6', unitPriceNet: '90071992547409.932', discountAmount: '14',
      }],
    })
    const report = compareBillingTerms(record, signedRecord, billing, await currencies())
    expect(report).toEqual([
      { field: 'currency', lineNumber: null, quote: 'USD', signed: 'USD', billing: 'EUR' },
      { field: 'documentDiscount', lineNumber: null, quote: '12.1 USD', signed: '12.1 USD', billing: '11 EUR' },
      { field: 'anchorDay', lineNumber: null, quote: '31', signed: '28', billing: '31' },
      { field: 'periodCount', lineNumber: null, quote: '12', signed: 'open_ended', billing: '12' },
      { field: 'item', lineNumber: 1, quote: 'Support seats', signed: 'Support seats', billing: 'Support seats plus' },
      { field: 'quantity', lineNumber: 1, quote: '5', signed: '5', billing: '6' },
      { field: 'unitPrice', lineNumber: 1, quote: '90071992547409.931 USD', signed: '90071992547409.931 USD', billing: '90071992547409.932 USD' },
      { field: 'lineDiscount', lineNumber: 1, quote: '12.1 USD', signed: '12.1 USD', billing: '14 USD' },
    ])
  })

  it('flags missing and newly added lines without merging their amounts', async () => {
    const original = billingComparisonSource.parse(source)
    const billing = billingComparisonSource.parse({
      ...source, lines: [{ ...line, id: '2cb3d238-4331-4fe9-811a-cf66c6dccd30', lineNumber: 2, name: 'Add-on' }],
    })
    expect(compareBillingTerms(original, signedBillingTermsSchema.parse(signed), billing, await currencies())).toEqual([
      { field: 'line', lineNumber: 1, quote: 'Support seats', signed: 'Support seats', billing: null },
      { field: 'line', lineNumber: 2, quote: null, signed: null, billing: 'Add-on' },
    ])
  })

  it('keeps converted line identity across renumbering and reports changes to units and cancellation', async () => {
    const original = billingComparisonSource.parse(source)
    const billing = billingComparisonSource.parse({
      ...source,
      cancelEffectiveOn: '2027-08-31',
      lines: [{ ...line, lineNumber: 3, quantityUnit: 'case' }],
    })
    expect(compareBillingTerms(original, signedBillingTermsSchema.parse(signed), billing, await currencies())).toEqual([
      { field: 'cancellation', lineNumber: null, quote: null, signed: null, billing: '2027-08-31' },
      { field: 'lineNumber', lineNumber: 1, quote: '1', signed: '1', billing: '3' },
      { field: 'quantityUnit', lineNumber: 1, quote: null, signed: null, billing: 'case' },
    ])
  })

  it('reports replacing a line with an identical item and number as a change', async () => {
    const original = billingComparisonSource.parse(source)
    const billing = billingComparisonSource.parse({
      ...source, lines: [{ ...line, id: '2cb3d238-4331-4fe9-811a-cf66c6dccd30' }],
    })
    expect(compareBillingTerms(original, signedBillingTermsSchema.parse(signed), billing, await currencies())).toEqual([
      { field: 'line', lineNumber: 1, quote: 'Support seats', signed: 'Support seats', billing: null },
      { field: 'line', lineNumber: 1, quote: null, signed: null, billing: 'Support seats' },
    ])
  })

  it('requires explicit signed recurring terms and rejects duplicate lines and lossy JSON numbers', () => {
    expect(signedBillingTermsSchema.safeParse({ ...signed, recurrence: undefined }).success).toBe(false)
    expect(signedBillingTermsSchema.safeParse({ ...signed, lines: [...signed.lines, ...signed.lines] }).success).toBe(false)
    expect(signedBillingTermsSchema.safeParse({
      ...signed, discountTotal: { ...signed.discountTotal, amount: 12.1 },
    }).success).toBe(false)
  })
})
