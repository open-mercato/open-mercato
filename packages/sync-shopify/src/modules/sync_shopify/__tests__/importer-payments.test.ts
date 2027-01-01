import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { SalesOrder } from '@open-mercato/core/modules/sales/data/entities'
import { createShopifyImporter } from '../lib/importer'
import type { ShopifyOrderNode } from '../lib/types'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/catalog/data/entities', () => ({
  CatalogPriceKind: class CatalogPriceKind {},
  CatalogProduct: class CatalogProduct {},
  CatalogProductPrice: class CatalogProductPrice {},
  CatalogProductVariant: class CatalogProductVariant {},
}))
jest.mock('@open-mercato/core/modules/customers/data/entities', () => ({
  CustomerEntity: class CustomerEntity {},
}))
jest.mock('@open-mercato/core/modules/sales/data/entities', () => ({ SalesOrder: class SalesOrder {} }))
jest.mock('@open-mercato/core/modules/dictionaries/data/entities', () => ({
  Dictionary: class Dictionary {},
  DictionaryEntry: class DictionaryEntry {},
}))

const scope = { organizationId: 'org', tenantId: 'tenant' }
const money = (amount: string) => ({ amount, currencyCode: 'EUR' })
const order: ShopifyOrderNode = {
  id: 'gid://shopify/Order/1',
  name: '#1',
  email: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  currencyCode: 'EUR',
  taxesIncluded: false,
  displayFinancialStatus: 'PAID',
  displayFulfillmentStatus: null,
  customerId: null,
  total: money('100.00'),
  subtotal: money('100.00'),
  totalDiscounts: null,
  totalShipping: null,
  totalTax: null,
  shippingLines: [],
  lines: [{
    id: 'gid://shopify/LineItem/1',
    title: 'Product',
    sku: null,
    quantity: 1,
    variantId: null,
    originalUnitPrice: money('100.00'),
    discountedUnitPrice: money('100.00'),
    discountTotal: null,
    taxTotal: null,
    taxRate: null,
    totalPrice: money('100.00'),
  }],
}

describe('Shopify imported payments', () => {
  let localId: string | null
  let execute: jest.Mock
  let storedOrder: Record<string, unknown> | null
  let paymentKey: string | null
  let interruption: 'before' | 'after' | null

  beforeEach(() => {
    jest.clearAllMocks()
    localId = null
    storedOrder = null
    paymentKey = null
    interruption = null
    execute = jest.fn(async (id: string, { input }: { input: Record<string, unknown> }) => {
      if (id === 'sales.orders.create') {
        storedOrder = { ...input, id: 'order-1', placedAt: new Date(order.createdAt), customerEntityId: null }
        return { result: { orderId: 'order-1' } }
      }
      if (interruption === 'before') throw new Error('Payment creation rejected')
      paymentKey = String(input.operationKey)
      if (interruption === 'after') throw new Error('Acknowledgement lost')
      return { result: { paymentId: 'payment-1' } }
    })
    const em = {
      fork: () => em,
      findOne: jest.fn(async () => null),
    }
    const mapping = {
      lookupLocalId: jest.fn(async () => localId),
      storeExternalIdMapping: jest.fn(async () => { localId = 'order-1' }),
    }
    const container = {
      resolve(key: string) {
        if (key === 'em') return em
        if (key === 'externalIdMappingService') return mapping
        if (key === 'commandBus') return { execute }
        if (key === 'currencyPrecisionService') return {
          getCurrency: async (lookup: Record<string, unknown>) => {
            expect(lookup).toMatchObject({ ...scope, code: 'EUR' })
            return { code: 'EUR', decimalPlaces: 2, symbol: '€' }
          },
        }
        if (key === 'salesDocumentLookupService') return {
          findPaymentByOperationKey: async (lookup: Record<string, unknown>) => {
            expect(lookup).toMatchObject({ ...scope, orderId: 'order-1' })
            return lookup.operationKey === paymentKey ? { paymentId: 'payment-1', state: 'live' } : null
          },
        }
        throw new Error(`[internal] Unexpected service ${key}`)
      },
    }
    jest.mocked(createRequestContainer).mockResolvedValue(container as never)
    jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity) => (
      entity === SalesOrder && localId ? storedOrder : null
    ) as never)
  })

  it.each([
    ['PARTIALLY_PAID', '30.00', '0.00', 30, 0],
    ['PARTIALLY_REFUNDED', '100.00', '50.00', 100, 50],
    ['REFUNDED', '100.00', '100.00', 100, 100],
    ['PAID', '100.00', '0.00', 100, 0],
  ])('records source captured/refunded amounts for %s without duplicate payments', async (
    displayFinancialStatus, received, refunded, capturedAmount, refundedAmount,
  ) => {
    const importer = await createShopifyImporter(scope)
    const sourceOrder = {
      ...order,
      displayFinancialStatus,
      totalReceived: money(received),
      totalRefunded: money(refunded),
    }
    expect((await importer.upsertOrder(sourceOrder)).action).toBe('create')
    expect(execute).toHaveBeenCalledWith('sales.payments.create', expect.objectContaining({
      input: expect.objectContaining({
        ...scope,
        orderId: 'order-1',
        amount: String(capturedAmount),
        capturedAmount: String(capturedAmount),
        refundedAmount: String(refundedAmount),
        currencyCode: 'EUR',
      }),
    }))
    expect((await importer.upsertOrder(sourceOrder)).action).toBe('skip')
    expect(execute.mock.calls.filter(([id]) => id === 'sales.payments.create')).toHaveLength(1)
  })

  it.each(['before', 'after'] as const)('recovers the initial payment after interruption %s commit', async (phase) => {
    interruption = phase
    const importer = await createShopifyImporter(scope)
    const source = { ...order, totalReceived: money('90.00'), totalRefunded: money('25.00') }
    expect(await importer.upsertOrder(source)).toMatchObject({
      action: 'failed', data: { errorCode: 'sync_shopify.item_failed' },
    })
    interruption = null
    const resumed = await createShopifyImporter(scope)
    const changed = { ...order, totalReceived: money('100.00'), totalRefunded: money('50.00') }
    expect((await resumed.upsertOrder(changed)).action).toBe(phase === 'before' ? 'update' : 'skip')
    expect((await resumed.upsertOrder(changed)).action).toBe('skip')
    expect(execute.mock.calls.filter(([id]) => id === 'sales.orders.create')).toHaveLength(1)
    const payments = execute.mock.calls.filter(([id]) => id === 'sales.payments.create')
    expect(payments).toHaveLength(phase === 'before' ? 2 : 1)
    expect(paymentKey).toContain(order.id)
    for (const [, { input }] of payments) {
      expect(input).toMatchObject({
        orderId: 'order-1', operationKey: paymentKey, capturedAmount: '90', refundedAmount: '25', currencyCode: 'EUR',
      })
    }
  })

  it('pins the tenant precision and keeps decimal strings exact through a JSON round trip', async () => {
    interruption = 'before'
    const importer = await createShopifyImporter(scope)
    const received = '90071992547409.93'
    const refunded = '12345678901234.51'
    const source = { ...order, totalReceived: money(received), totalRefunded: money(refunded) }
    expect((await importer.upsertOrder(source)).action).toBe('failed')
    storedOrder = JSON.parse(JSON.stringify(storedOrder))
    expect(storedOrder).toMatchObject({
      metadata: { shopifyInitialPayment: {
        received: { amount: received, currencyCode: 'EUR', currencyDecimalPlaces: 2 },
        refunded: { amount: refunded, currencyCode: 'EUR', currencyDecimalPlaces: 2 },
      } },
    })
    interruption = null
    const resumed = await createShopifyImporter(scope)
    expect((await resumed.upsertOrder(order)).action).toBe('update')
    expect(execute).toHaveBeenLastCalledWith('sales.payments.create', expect.objectContaining({
      input: expect.objectContaining({ amount: received, capturedAmount: received, refundedAmount: refunded }),
    }))
  })

  it('resumes the pending payment when cancelled after the order write', async () => {
    const controller = new AbortController()
    const commit = execute.getMockImplementation()!
    execute.mockImplementationOnce(async (...args) => {
      const result = await commit(...args)
      controller.abort()
      return result
    })
    const importer = await createShopifyImporter(scope, controller.signal)
    await importer.upsertOrder(order)
    expect(execute.mock.calls.map(([id]) => id)).toEqual(['sales.orders.create'])
    const resumed = await createShopifyImporter(scope)
    expect((await resumed.upsertOrder(order)).action).toBe('update')
    expect((await resumed.upsertOrder(order)).action).toBe('skip')
    expect(execute.mock.calls.map(([id]) => id)).toEqual(['sales.orders.create', 'sales.payments.create'])
  })

  it('does not create later payments on completed unpaid orders', async () => {
    const importer = await createShopifyImporter(scope)
    await importer.upsertOrder({ ...order, displayFinancialStatus: 'PENDING', totalReceived: money('0.00') })
    expect((await importer.upsertOrder(order)).action).toBe('skip')
    expect(execute.mock.calls.map(([id]) => id)).toEqual(['sales.orders.create'])
  })

  it('does not manufacture a payment for an unpaid order', async () => {
    const importer = await createShopifyImporter(scope)
    await importer.upsertOrder({ ...order, displayFinancialStatus: 'PENDING', totalReceived: money('0.00') })
    expect(execute.mock.calls.map(([id]) => id)).toEqual(['sales.orders.create'])
  })

  it('keeps PAID imports compatible when the source has no payment aggregates', async () => {
    const importer = await createShopifyImporter(scope)
    await importer.upsertOrder(order)
    expect(execute).toHaveBeenCalledWith('sales.payments.create', expect.objectContaining({
      input: expect.objectContaining({ amount: '100', capturedAmount: '100', refundedAmount: '0' }),
    }))
  })
})
