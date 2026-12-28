/** @jest-environment node */

import { enrichOrderPayload } from '../payloadEnrichment'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'

const mockFindOneWithDecryption = findOneWithDecryption as jest.Mock

describe('enrichOrderPayload (#6272 sales-channel currency fallback)', () => {
  beforeEach(() => {
    jest.resetAllMocks()
  })

  const baseCtx = {
    em: {} as never,
    scope: { tenantId: 'tenant-1', organizationId: 'org-1' },
    contactMatches: [],
    catalogProducts: [],
    senderEmail: 'buyer@example.com',
    salesChannelClass: {} as never,
  }

  const buyer = {
    participant: { name: 'Buyer', email: 'buyer@example.com', role: 'buyer' as const },
    match: { contactId: 'buyer-id', contactType: 'person' as const, contactName: 'Buyer', confidence: 1 },
  }

  it('resolves a direct buyer by matching sender and customer name, and shows the scoped primary address', async () => {
    mockFindOneWithDecryption.mockResolvedValueOnce({ id: 'channel' })
      .mockResolvedValueOnce({ id: 'address', addressLine1: '12 Main St', city: 'Paris' })
    const { payload } = await enrichOrderPayload({ customerName: 'Buyer' }, {
      ...baseCtx, contactMatches: [buyer], customerAddressClass: {} as never,
    })
    expect(payload).toMatchObject({
      customerEntityId: 'buyer-id', customerEmail: 'buyer@example.com', resolvedCustomerName: 'Buyer',
      billingAddressId: 'address', shippingAddressId: 'address', resolvedAddress: { addressLine1: '12 Main St', city: 'Paris' },
    })
    expect(mockFindOneWithDecryption.mock.calls[1][2]).toEqual({ entity: 'buyer-id', ...baseCtx.scope })
  })

  it('blocks conflicting customer IDs and never reads the employee address', async () => {
    const { payload, warnings } = await enrichOrderPayload({
      customerEmail: 'buyer@example.com', customerEntityId: 'employee', billingAddressId: 'staff-address',
    }, { ...baseCtx, contactMatches: [buyer], customerAddressClass: {} as never })
    expect(warnings).toContain('customer_conflict')
    expect(payload.customerEntityId).toBeUndefined()
    expect(payload.billingAddressId).toBeUndefined()
    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
  })

  it('keeps a name-only suggestion separate from an exact email match', async () => {
    const { payload } = await enrichOrderPayload({
      customerEmail: 'buyer@example.com',
    }, { ...baseCtx, contactMatches: [{ ...buyer, nameOnly: true }] })
    expect(payload.customerEntityId).toBeUndefined()
  })

  it('keeps conflicting identifiers and partial names for review without overwriting the SKU', async () => {
    const lines = [
      { productName: 'Widget', productId: 'plus', sku: 'w' },
      { productName: 'Widg' },
      { productName: 'Widget', sku: 'w' },
      { productName: 'Widget' },
    ]
    const { conflicts } = await enrichOrderPayload({ lineItems: lines }, {
      ...baseCtx, catalogProducts: [{ id: 'w', name: 'Widget', sku: 'W' }, { id: 'plus', name: 'Widget Plus', sku: 'P' }],
    })
    expect([...conflicts.keys()]).toEqual([0, 1])
    expect(lines[0].sku).toBe('w')
    expect(lines[0].productId).toBeUndefined()
    expect(lines[1].productId).toBeUndefined()
    expect(lines[2]).toMatchObject({ productId: 'w', sku: 'w' })
    expect(lines[3]).toMatchObject({ productId: 'w', sku: 'W' })
  })

  it('never fills currencyCode from the resolved channel, even when the channel row carries an extra currencyCode-shaped field', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: 'channel-1',
      name: 'Web Store',
      // A real SalesChannel row never has this column; simulates a stale/legacy row
      // that still happens to carry the field to prove enrichment never reads it.
      currencyCode: 'EUR',
    })

    const result = await enrichOrderPayload({ lineItems: [] }, baseCtx)

    expect(result.payload.channelId).toBe('channel-1')
    expect(result.payload.currencyCode).toBeUndefined()
    expect(result.warnings).toContain('no_currency_resolved')
  })

  it('still resolves channelId from the channel lookup without touching currency', async () => {
    mockFindOneWithDecryption.mockResolvedValue({ id: 'channel-2', name: 'POS' })

    const result = await enrichOrderPayload({ channelId: undefined, lineItems: [] }, baseCtx)

    expect(result.payload.channelId).toBe('channel-2')
    expect(result.warnings).not.toContain('no_channel_resolved')
  })

  it('does not warn about currency when the payload already states one', async () => {
    mockFindOneWithDecryption.mockResolvedValue({ id: 'channel-1', name: 'Web Store' })

    const result = await enrichOrderPayload({ currencyCode: 'USD', lineItems: [] }, baseCtx)

    expect(result.payload.currencyCode).toBe('USD')
    expect(result.warnings).not.toContain('no_currency_resolved')
  })
})
