import { resolveDocumentSummarySubtotals } from '../documentSummaryTotals'

describe('resolveDocumentSummarySubtotals (#5494)', () => {
  it('recovers the pre-adjustment line subtotal for SO-DEMO-2004 (discount + shipping)', () => {
    const result = resolveDocumentSummarySubtotals({
      record: {
        subtotalNetAmount: 549.9,
        subtotalNetAmountExact: '549.9000',
        subtotalGrossAmount: 549.9,
        subtotalGrossAmountExact: '549.9000',
        grandTotalNetAmount: 549.9,
        grandTotalNetAmountExact: '549.9000',
        grandTotalGrossAmount: 549.9,
        grandTotalGrossAmountExact: '549.9000',
        totalsMode: 'computed',
      },
      adjustments: [
        { kind: 'discount', scope: 'order', amountNet: 45, amountNetExact: '45.0000', amountGross: 45, amountGrossExact: '45.0000' },
        { kind: 'shipping', scope: 'order', amountNet: 24.9, amountNetExact: '24.9000', amountGross: 24.9, amountGrossExact: '24.9000' },
      ],
    })

    expect(result.subtotalNet).toBe('570')
    expect(result.subtotalGross).toBe('570')
  })

  it('handles taxed order discounts, surcharges, tax adjustments, custom kinds, and line-scoped returns', () => {
    const result = resolveDocumentSummarySubtotals({
      record: {
        subtotalNetAmountExact: '105.0000',
        subtotalGrossAmountExact: '139.1500',
        grandTotalNetAmountExact: '105.0000',
        grandTotalGrossAmountExact: '139.1500',
        totalsMode: 'computed',
      },
      adjustments: [
        { kind: 'discount', scope: 'order', amountNetExact: '10.0000', amountGrossExact: '12.3000' },
        { kind: 'surcharge', scope: 'order', amountNetExact: '5.0000', amountGrossExact: '6.1500' },
        { kind: 'tax', scope: 'order', amountNetExact: '0.0000', amountGrossExact: '10.0000' },
        { kind: 'return', scope: 'line', amountNetExact: '-20.0000', amountGrossExact: '-24.6000' },
        { kind: 'custom', scope: 'order', amountNetExact: '30.0000', amountGrossExact: '36.9000' },
        { kind: 'discount', scope: 'line', amountNetExact: '99.0000', amountGrossExact: '99.0000' },
      ],
    })

    // 105 - (-10 + 5 - 20 + 30) = 100
    // 139.15 - (-12.30 + 6.15 + 10 - 24.60 + 36.90) = 123
    expect(result.subtotalNet).toBe('100')
    expect(result.subtotalGross).toBe('123')
  })

  it('falls back to persisted values for external-amounts mode, truncated lists, or missing scope', () => {
    const record = {
      subtotalNetAmountExact: '549.9000',
      subtotalGrossAmountExact: '549.9000',
      grandTotalNetAmountExact: '549.9000',
      grandTotalGrossAmountExact: '549.9000',
    }
    const adjustments = [{ kind: 'discount', scope: 'order', amountNetExact: '45.0000', amountGrossExact: '45.0000' }]

    expect(
      resolveDocumentSummarySubtotals({
        record: { ...record, totalsMode: 'external' },
        adjustments,
      }),
    ).toEqual({ subtotalNet: '549.9000', subtotalGross: '549.9000' })

    expect(
      resolveDocumentSummarySubtotals({
        record: { ...record, totalsMode: 'computed' },
        adjustments,
        adjustmentsTruncated: true,
      }),
    ).toEqual({ subtotalNet: '549.9000', subtotalGross: '549.9000' })

    expect(
      resolveDocumentSummarySubtotals({
        record: { ...record, totalsMode: 'computed' },
        adjustments: [{ kind: 'discount', amountNetExact: '45.0000', amountGrossExact: '45.0000' }],
      }),
    ).toEqual({ subtotalNet: '549.9000', subtotalGross: '549.9000' })
  })

  it('does not double-reverse when persisted subtotal already differs from grand total', () => {
    const result = resolveDocumentSummarySubtotals({
      record: {
        subtotalNetAmountExact: '570.0000',
        subtotalGrossAmountExact: '570.0000',
        grandTotalNetAmountExact: '549.9000',
        grandTotalGrossAmountExact: '549.9000',
        totalsMode: 'computed',
      },
      adjustments: [{ kind: 'discount', scope: 'order', amountNetExact: '45.0000', amountGrossExact: '45.0000' }],
    })

    expect(result).toEqual({ subtotalNet: '570.0000', subtotalGross: '570.0000' })
  })

  it('falls back instead of producing a negative subtotal when adjustments clamp', () => {
    const result = resolveDocumentSummarySubtotals({
      record: {
        subtotalNetAmountExact: '0.0000',
        subtotalGrossAmountExact: '0.0000',
        grandTotalNetAmountExact: '0.0000',
        grandTotalGrossAmountExact: '0.0000',
        totalsMode: 'computed',
      },
      adjustments: [{ kind: 'shipping', scope: 'order', amountNetExact: '10.0000', amountGrossExact: '10.0000' }],
    })

    expect(result).toEqual({ subtotalNet: '0.0000', subtotalGross: '0.0000' })
  })

  it('falls back to amountNet/amountGross for surcharge and tax when the paired field is zero', () => {
    const result = resolveDocumentSummarySubtotals({
      record: {
        subtotalNetAmountExact: '105.0000',
        subtotalGrossAmountExact: '115.0000',
        grandTotalNetAmountExact: '105.0000',
        grandTotalGrossAmountExact: '115.0000',
        totalsMode: 'computed',
      },
      adjustments: [
        { kind: 'surcharge', scope: 'order', amountNetExact: '5.0000', amountGrossExact: '0.0000' },
        { kind: 'tax', scope: 'order', amountNetExact: '10.0000', amountGrossExact: '0.0000' },
      ],
    })

    expect(result.subtotalNet).toBe('100')
    expect(result.subtotalGross).toBe('100')
  })
})
