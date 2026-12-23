import { resolveDocumentSummarySubtotals } from '../documentSummaryTotals'

describe('resolveDocumentSummarySubtotals (#5494)', () => {
  it('prefers the authoritative pre-adjustment line subtotal for computed documents (SO-DEMO-2004)', () => {
    const result = resolveDocumentSummarySubtotals({
      record: {
        currencyCode: 'USD',
        subtotalNetAmount: 549.9,
        subtotalNetAmountExact: '549.9000',
        subtotalGrossAmount: 549.9,
        subtotalGrossAmountExact: '549.9000',
        lineSubtotalNet: { amount: '570', currencyCode: 'USD' },
        lineSubtotalGross: { amount: '570', currencyCode: 'USD' },
        totalsMode: 'computed',
      },
    })

    expect(result).toEqual({
      subtotalNet: '570',
      subtotalGross: '570',
    })
  })

  it('keeps the exact line subtotal when an order discount clamps the balance before shipping', () => {
    // 100 line subtotal, 150 order discount (clamped to 0), +10 shipping => persisted grand total 10
    const result = resolveDocumentSummarySubtotals({
      record: {
        currencyCode: 'USD',
        subtotalNetAmount: 10,
        subtotalNetAmountExact: '10.0000',
        subtotalGrossAmount: 10,
        subtotalGrossAmountExact: '10.0000',
        lineSubtotalNet: { amount: '100', currencyCode: 'USD' },
        lineSubtotalGross: { amount: '100', currencyCode: 'USD' },
        totalsMode: 'computed',
      },
    })

    expect(result).toEqual({
      subtotalNet: '100',
      subtotalGross: '100',
    })
  })

  it('preserves high-precision currencies with more than 4 decimal places without rounding', () => {
    const result = resolveDocumentSummarySubtotals({
      record: {
        currencyCode: 'XQA',
        subtotalNetAmountExact: '0.00027035',
        subtotalGrossAmountExact: '0.00027035',
        lineSubtotalNet: { amount: '0.00037035', currencyCode: 'XQA' },
        lineSubtotalGross: { amount: '0.00037035', currencyCode: 'XQA' },
        totalsMode: 'computed',
      },
    })

    expect(result).toEqual({
      subtotalNet: '0.00037035',
      subtotalGross: '0.00037035',
    })
  })

  it('preserves caller-supplied persisted subtotals when totalsMode is external', () => {
    const result = resolveDocumentSummarySubtotals({
      record: {
        currencyCode: 'USD',
        subtotalNetAmount: 88.5,
        subtotalNetAmountExact: '88.5000',
        subtotalGrossAmount: 108.86,
        subtotalGrossAmountExact: '108.8600',
        lineSubtotalNet: { amount: '100', currencyCode: 'USD' },
        lineSubtotalGross: { amount: '123', currencyCode: 'USD' },
        totalsMode: 'external',
      },
    })

    expect(result).toEqual({
      subtotalNet: '88.5000',
      subtotalGross: '108.8600',
    })
  })

  it('falls back to persisted subtotal when lineSubtotal is absent or carries a mismatched currency', () => {
    expect(
      resolveDocumentSummarySubtotals({
        record: {
          currencyCode: 'USD',
          subtotalNetAmountExact: '549.9000',
          subtotalGrossAmountExact: '549.9000',
          totalsMode: 'computed',
        },
      }),
    ).toEqual({
      subtotalNet: '549.9000',
      subtotalGross: '549.9000',
    })

    expect(
      resolveDocumentSummarySubtotals({
        record: {
          currencyCode: 'USD',
          subtotalNetAmountExact: '549.9000',
          subtotalGrossAmountExact: '549.9000',
          lineSubtotalNet: { amount: '570', currencyCode: 'EUR' },
          lineSubtotalGross: { amount: '570', currencyCode: 'EUR' },
          totalsMode: 'computed',
        },
      }),
    ).toEqual({
      subtotalNet: '549.9000',
      subtotalGross: '549.9000',
    })
  })
})
