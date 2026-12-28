import { dealCreateSchema, dealLineCreateSchema, dealLineListSchema, dealLineUpdateSchema, dealUpdateSchema } from '../validators'

const id = '0d2f5c3e-6a1b-4c7d-9e8f-1a2b3c4d5e6f'
const line = {
  dealId: id,
  clientMutationId: '9C8B7A6D-5E4F-4A3B-8C2D-1E0F9A8B7C6D',
  expectedDealUpdatedAt: '2026-12-22T10:00:00.000Z',
  name: 'Implementation',
  quantity: '2.5',
  unitPrice: { amount: '0', currencyCode: 'EUR' },
}

describe('deal line input', () => {
  it('normalizes the idempotency key and keeps decimals as text', () => {
    expect(dealLineCreateSchema.parse(line)).toMatchObject({
      clientMutationId: line.clientMutationId.toLowerCase(), quantity: '2.5', unitPrice: { amount: '0', currencyCode: 'EUR' },
    })
  })

  it.each([
    ['clientMutationId', undefined],
    ['name', ' '],
    ['quantity', '0'],
    ['quantity', '1000000.0001'],
    ['quantity', '1.00001'],
    ['unitPrice', { amount: 10, currencyCode: 'EUR' }],
    ['unitPrice', { amount: '-1', currencyCode: 'EUR' }],
    ['unitPrice', { amount: '1.00001', currencyCode: 'EUR' }],
    ['discountPercent', '100.01'],
    ['position', -1],
    ['valueMode', 'manual'],
    ['lineTotal', { amount: '1', currencyCode: 'EUR' }],
  ])('rejects an invalid %s: %j', (field, value) => {
    expect(dealLineCreateSchema.safeParse({ ...line, [field]: value }).success).toBe(false)
  })

  it('requires at least one change and never accepts another deal', () => {
    expect(dealLineUpdateSchema.safeParse({ id }).success).toBe(false)
    expect(dealLineUpdateSchema.safeParse({ id, expectedDealUpdatedAt: line.expectedDealUpdatedAt }).success).toBe(false)
    expect(dealLineUpdateSchema.safeParse({ id, name: 'Training', dealId: id }).success).toBe(false)
    expect(dealLineUpdateSchema.parse({ id, sku: '' })).toEqual({ id, sku: null })
  })

  it('lists lines of one deal or one line', () => {
    expect(dealLineListSchema.safeParse({}).success).toBe(false)
    expect(dealLineListSchema.safeParse({ dealId: id, pageSize: 101 }).success).toBe(false)
    expect(dealLineListSchema.parse({ id })).toMatchObject({ page: 1, pageSize: 50 })
  })

  it('keeps the value mode optional on deals', () => {
    const deal = { tenantId: id, organizationId: id, title: 'Renewal' }
    expect(dealCreateSchema.parse(deal).valueMode).toBeUndefined()
    expect(dealUpdateSchema.parse({ id, valueMode: 'line_items' }).valueMode).toBe('line_items')
    expect(dealUpdateSchema.safeParse({ id, valueMode: 'other' }).success).toBe(false)
  })
})
