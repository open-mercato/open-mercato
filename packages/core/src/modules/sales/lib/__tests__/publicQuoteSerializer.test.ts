import { serializePublicQuote } from '../publicQuoteSerializer'
import type { SalesQuote, SalesQuoteAdjustment, SalesQuoteLine } from '../../data/entities'

const quote = {
  id: 'quote-1',
  quoteNumber: 'Q-1001',
  currencyCode: 'EUR',
  validFrom: new Date('2026-11-01T00:00:00.000Z'),
  validUntil: new Date('2026-12-31T00:00:00.000Z'),
  status: 'sent',
  subtotalNetAmount: '100.0000',
  subtotalGrossAmount: '123.0000',
  discountTotalAmount: '0.0000',
  taxTotalAmount: '23.0000',
  grandTotalNetAmount: '100.0000',
  grandTotalGrossAmount: '123.0000',
  acceptanceToken: 'hashed-token',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
} as unknown as SalesQuote

const line = {
  id: 'line-1',
  lineNumber: 1,
  kind: 'product',
  name: 'Widget',
  description: null,
  quantity: '2.000000',
  quantityUnit: 'pcs',
  normalizedQuantity: null,
  normalizedUnit: null,
  uomSnapshot: {
    baseUnitCode: 'pcs',
    enteredUnitCode: 'pcs',
    unitPriceReference: {
      enabled: true,
      referenceUnitCode: 'kg',
      baseQuantity: '1',
      grossPerReference: '61.5000',
      netPerReference: '50.0000',
    },
  },
  currencyCode: 'EUR',
  unitPriceNet: '50.0000',
  unitPriceGross: '61.5000',
  discountAmount: '0.0000',
  discountPercent: '0.0000',
  taxRate: '23.0000',
  taxAmount: '23.0000',
  totalNetAmount: '100.0000',
  totalGrossAmount: '123.0000',
  configuration: { secret: 'internal' },
} as unknown as SalesQuoteLine

const adjustment = {
  id: 'adj-1',
  scope: 'order',
  kind: 'discount',
  label: null,
  code: 'PROMO',
  rate: '0.0000',
  amountNet: '0.0000',
  amountGross: '0.0000',
  currencyCode: 'EUR',
  position: 0,
  quoteLine: { id: 'line-1' },
  metadata: { internal: true },
} as unknown as SalesQuoteAdjustment

describe('serializePublicQuote', () => {
  it('keeps the historical public quote response shape and nothing more', () => {
    const payload = serializePublicQuote({
      quote,
      lines: [line],
      adjustments: [adjustment],
      now: new Date('2026-12-02T00:00:00.000Z'),
    })
    expect(payload).toEqual({
      quote: {
        quoteNumber: 'Q-1001',
        currencyCode: 'EUR',
        validFrom: '2026-11-01T00:00:00.000Z',
        validUntil: '2026-12-31T00:00:00.000Z',
        status: 'sent',
        subtotalNetAmount: '100.0000',
        subtotalGrossAmount: '123.0000',
        discountTotalAmount: '0.0000',
        taxTotalAmount: '23.0000',
        grandTotalNetAmount: '100.0000',
        grandTotalGrossAmount: '123.0000',
      },
      lines: [
        {
          lineNumber: 1,
          kind: 'product',
          name: 'Widget',
          description: null,
          quantity: '2.000000',
          quantityUnit: 'pcs',
          normalizedQuantity: '2.000000',
          normalizedUnit: 'pcs',
          uomSnapshot: { baseUnitCode: 'pcs', enteredUnitCode: 'pcs' },
          currencyCode: 'EUR',
          unitPriceNet: '50.0000',
          unitPriceGross: '61.5000',
          discountAmount: '0.0000',
          discountPercent: '0.0000',
          taxRate: '23.0000',
          taxAmount: '23.0000',
          totalNetAmount: '100.0000',
          totalGrossAmount: '123.0000',
          unitPriceReference: {
            enabled: true,
            referenceUnitCode: 'kg',
            baseQuantity: '1',
            grossPerReference: '61.5000',
            netPerReference: '50.0000',
          },
        },
      ],
      adjustments: [
        {
          scope: 'order',
          kind: 'discount',
          label: 'PROMO',
          rate: '0.0000',
          amountNet: '0.0000',
          amountGross: '0.0000',
          currencyCode: 'EUR',
          position: 0,
          quoteLineId: 'line-1',
        },
      ],
      isExpired: false,
    })
    expect(JSON.stringify(payload)).not.toContain('hashed-token')
    expect(JSON.stringify(payload)).not.toContain('internal')
  })

  it('flags an expired quote and serializes missing optional values as null', () => {
    const payload = serializePublicQuote({
      quote: { ...quote, validFrom: null, validUntil: new Date('2026-01-01T00:00:00.000Z'), status: null } as unknown as SalesQuote,
      lines: [{ ...line, uomSnapshot: null, lineNumber: null } as unknown as SalesQuoteLine],
      adjustments: [{ ...adjustment, quoteLine: null, position: null, currencyCode: null } as unknown as SalesQuoteAdjustment],
      now: new Date('2026-12-02T00:00:00.000Z'),
    })
    expect(payload.isExpired).toBe(true)
    expect(payload.quote.validFrom).toBeNull()
    expect(payload.quote.status).toBeNull()
    expect(payload.lines[0].uomSnapshot).toBeNull()
    expect(payload.lines[0].unitPriceReference).toBeNull()
    expect(payload.lines[0].lineNumber).toBeNull()
    expect(payload.adjustments[0]).toMatchObject({ quoteLineId: null, position: null, currencyCode: null })
  })
})
