import { scaleAdjustmentDraft, scaleLineSnapshot, buildRecurringDocumentInput } from '../recurringDocuments'
import type { SalesAdjustmentDraft, SalesLineSnapshot } from '../types'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

const { findWithDecryption } = jest.requireMock('@open-mercato/shared/lib/encryption/find') as { findWithDecryption: jest.Mock }

const baseLine: SalesLineSnapshot = {
  id: 'line-1',
  kind: 'service',
  quantity: 2,
  normalizedQuantity: 2,
  currencyCode: 'PLN',
  unitPriceNet: 100,
  unitPriceNetExact: '100',
  discountAmount: 20,
  discountAmountExact: '20',
  discountAmountFromStoredRow: true,
  taxAmountExact: '36.8',
  totalNetAmountExact: '180',
  totalGrossAmountExact: '221.4',
}

describe('scaleLineSnapshot', () => {
  it('returns the line unchanged for a whole period', () => {
    expect(scaleLineSnapshot(baseLine, '1')).toBe(baseLine)
  })

  it('scales quantities and stored line totals but not unit prices', () => {
    const scaled = scaleLineSnapshot(baseLine, '0.5')
    expect(scaled.quantity).toBe(1)
    expect(scaled.normalizedQuantity).toBe(1)
    expect(scaled.discountAmountExact).toBe('10')
    expect(scaled.totalNetAmountExact).toBe('90')
    expect(scaled.totalGrossAmountExact).toBe('110.7')
    expect(scaled.unitPriceNetExact).toBe('100')
  })

  it('keeps a caller-asserted discount as it is', () => {
    const scaled = scaleLineSnapshot({ ...baseLine, discountAmountFromStoredRow: false }, '0.5')
    expect(scaled.discountAmountExact).toBe('20')
  })
})

describe('scaleAdjustmentDraft', () => {
  it('scales fixed amounts and leaves rates alone', () => {
    const adjustment: SalesAdjustmentDraft = { scope: 'order', kind: 'shipping', rate: 5, amountNetExact: '30', amountGrossExact: '36.9' }
    const scaled = scaleAdjustmentDraft(adjustment, '0.5')
    expect(scaled.amountNetExact).toBe('15')
    expect(scaled.amountGrossExact).toBe('18.45')
    expect(scaled.rate).toBe(5)
  })
})

describe('buildRecurringDocumentInput', () => {
  beforeEach(() => findWithDecryption.mockReset())

  it('runs the calculation service with the document kind and maps lines and totals', async () => {
    const orderLine = {
      id: 'line-1', lineNumber: 1, kind: 'service', quantity: '2', normalizedQuantity: '2', currencyCode: 'PLN',
      unitPriceNet: '100', unitPriceGross: '123', discountAmount: '0', discountPercent: '0', taxRate: '23', taxAmount: '46',
      totalNetAmount: '200', totalGrossAmount: '246', name: 'Rent',
    }
    findWithDecryption.mockResolvedValueOnce([orderLine]).mockResolvedValueOnce([])
    const calculateDocumentTotals = jest.fn(async (options: { lines: SalesLineSnapshot[] }) => ({
      kind: 'invoice',
      currencyCode: 'PLN',
      lines: options.lines.map((line) => ({
        line,
        netAmount: 100, netAmountExact: '100', grossAmount: 123, grossAmountExact: '123',
        taxAmount: 23, taxAmountExact: '23', discountAmount: 0, discountAmountExact: '0', adjustments: [],
      })),
      adjustments: [],
      totals: {
        subtotalNetAmount: 100, subtotalNetAmountExact: '100', subtotalGrossAmount: 123, subtotalGrossAmountExact: '123',
        discountTotalAmount: 0, taxTotalAmount: 23, taxTotalAmountExact: '23',
        grandTotalNetAmount: 100, grandTotalNetAmountExact: '100', grandTotalGrossAmount: 123, grandTotalGrossAmountExact: '123',
      },
      metadata: {},
    }))
    const order = { id: 'order-1', tenantId: 't', organizationId: 'o', currencyCode: 'PLN', totalsMode: 'computed' }
    const result = await buildRecurringDocumentInput({
      em: {} as never,
      container: { resolve: <T,>() => ({ calculateDocumentTotals }) as T },
      order: order as never,
      factor: '0.5',
      documentKind: 'invoice',
    })
    expect(calculateDocumentTotals).toHaveBeenCalledWith(expect.objectContaining({ documentKind: 'invoice' }))
    expect(calculateDocumentTotals.mock.calls[0][0].lines[0].quantity).toBe(1)
    expect(result).toMatchObject({
      currencyCode: 'PLN',
      grandTotalGrossAmount: '123',
      taxTotalAmount: '23',
      lines: [{ orderLineId: 'line-1', kind: 'service', name: 'Rent', quantity: '1', totalGrossAmount: '123', discountAmount: '0' }],
    })
  })
})
