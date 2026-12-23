/** @jest-environment node */

import type { EntityManager } from '@mikro-orm/postgresql'
import { InboxDiscrepancy } from '../../data/entities'
import { revalidateDependencies, revalidateOrder } from '../revalidateOrder'

const mockFind = jest.fn()
const mockFindOne = jest.fn()
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFind(...args),
  findOneWithDecryption: (...args: unknown[]) => mockFindOne(...args),
}))

const scope = { tenantId: 'tenant', organizationId: 'org' }
const owner = { actionId: 'order', proposalId: 'proposal', ...scope }
const persist = jest.fn()
const em = { create: (_cls: unknown, data: unknown) => data, persist } as unknown as EntityManager
const resolvePrice = jest.fn()
const container = {
  resolve: (name: string) => name === 'catalogPricingService' ? { resolvePrice } : name,
}
const productId = '123e4567-e89b-4d56-a456-426614174000'
const variantId = '123e4567-e89b-4d56-a456-426614174001'
const price = { product: productId, variant: variantId, unitPriceNet: '100', currencyCode: 'EUR' }

describe('revalidateOrder', () => {
  const product = { id: productId, title: 'Lamp' }
  const duplicate = { type: 'date_conflict', resolved: false }
  const unmatched = { type: 'product_not_found', resolved: false }
  const unavailable = { type: 'other', description: 'inbox_ops.discrepancy.desc.price_unavailable', resolved: false }

  beforeEach(() => {
    jest.clearAllMocks()
    for (const issue of [duplicate, unmatched, unavailable]) issue.resolved = false
    mockFind.mockImplementation(async (_em, cls, where) => {
      if (cls === InboxDiscrepancy) {
        expect(where).toEqual({ ...owner, deletedAt: null, resolved: false })
        return [duplicate, unmatched, unavailable]
      }
      if (cls === 'CustomerEntity') return [{ id: 'buyer', primaryEmail: 'buyer@example.com', displayName: 'Buyer' }]
      if (cls === 'CatalogProduct') return [product]
      if (cls === 'CatalogProductVariant') return [{ product, id: variantId, sku: 'blue' }]
      if (cls === 'CatalogProductPrice') return [price]
      return []
    })
    mockFindOne.mockImplementation(async (_em, cls) => cls === 'SalesChannel' ? { id: 'web' } : null)
    resolvePrice.mockResolvedValue(price)
  })

  it('resolves edited lines and checks prices against the saved customer, variant and channel', async () => {
    const action = {
      id: 'order', proposalId: 'proposal', actionType: 'create_order' as const,
      payload: {
        customerName: 'Buyer', customerEmail: 'buyer@example.com', currencyCode: 'EUR',
        lineItems: [{ productName: 'Lamp', quantity: 3, unitPrice: 1, sku: 'blue' }],
      },
    }
    await revalidateOrder(em, action, scope, container, { edited: true })
    expect(action.payload).toMatchObject({
      customerEntityId: 'buyer', channelId: 'web',
      lineItems: [{ productId, variantId, quantity: '3', unitPrice: '1', sku: 'blue' }],
    })
    expect(resolvePrice).toHaveBeenCalledWith([price], expect.objectContaining({
      channelId: 'web', customerId: 'buyer', quantity: 3,
    }))
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({ ...owner, type: 'price_mismatch', severity: 'error' }))
    expect(unavailable.resolved).toBe(true)
    expect(unmatched.resolved).toBe(true)
    expect(duplicate.resolved).toBe(false)
  })

  it.each([1, 20])('uses one price read and one discrepancy read for %i dependent orders', async (count) => {
    mockFind.mockImplementation(async (_em, cls) => cls === 'CatalogProductPrice' ? [price] : [])
    const orders = Array.from({ length: count }, (_, index) => ({
      id: String(index), proposalId: 'proposal', actionType: 'create_order' as const,
      payload: { currencyCode: 'EUR', lineItems: [{ productId, variantId, productName: 'Lamp', unitPrice: '1' }] },
    }))
    await revalidateDependencies(em, orders, scope, container)
    expect(mockFind.mock.calls.map((call) => call[1])).toEqual(['CatalogProductPrice', InboxDiscrepancy])
    expect(persist.mock.calls.map(([issue]) => issue.actionId)).toEqual(orders.map((order) => order.id))
  })

  it('only replaces pricing checks after a dependency changes', async () => {
    await revalidateOrder(em, {
      id: 'order', proposalId: 'proposal', actionType: 'create_quote',
      payload: { currencyCode: 'EUR', lineItems: [{ productId, variantId, productName: 'Lamp', unitPrice: '100' }] },
    }, scope, container)
    expect(unavailable.resolved).toBe(true)
    expect(unmatched.resolved).toBe(false)
    expect(duplicate.resolved).toBe(false)
    expect(persist).not.toHaveBeenCalled()
  })
})
