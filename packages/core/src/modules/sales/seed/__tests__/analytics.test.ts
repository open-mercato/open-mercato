import type { EntityManager } from '@mikro-orm/postgresql'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { SalesOrder, SalesOrderLine } from '../../data/entities'
import { seedSalesAnalyticsData } from '../analytics'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))

describe('Sales analytics example data', () => {
  afterEach(() => jest.restoreAllMocks())

  it('uses the same scoped transaction for each module owner and only creates Sales entities directly', async () => {
    jest.spyOn(Math, 'random').mockReturnValue(0.5)
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    const createCompany = jest.fn().mockReturnValue({ id: 'customer-1', kind: 'company', displayName: 'Acme Corp #1' })
    const createDeal = jest.fn()
    const loadOwnerIds = jest.fn().mockResolvedValue(['owner-1'])
    const createProduct = jest.fn().mockReturnValue({
      id: 'product-1',
      title: 'Product 1',
      sku: 'SKU-1',
      variant: { id: 'variant-1', sku: 'SKU-1-DEFAULT', name: 'Default' },
    })
    jest.mocked(createRequestContainer).mockResolvedValue({
      resolve: (key: string) => key === 'customerAnalyticsFixtures' ? { createCompany, createDeal, loadOwnerIds } : { createProduct },
    } as Awaited<ReturnType<typeof createRequestContainer>>)

    const create = jest.fn((_entity: unknown, fields: unknown) => fields)
    const flush = jest.fn()
    const em = { create, persist: jest.fn(), count: jest.fn().mockResolvedValue(0), flush } as unknown as EntityManager
    await expect(seedSalesAnalyticsData(em, scope, {
      months: 1, ordersPerMonth: 30, customersCount: 1, productsCount: 1, dealsCount: 1,
    })).resolves.toEqual({ orders: 31, customers: 1, products: 1, deals: 1 })

    expect(createCompany).toHaveBeenCalledWith(em, scope, expect.objectContaining({ displayName: 'Acme Corp #1' }))
    expect(createDeal).toHaveBeenCalledWith(em, scope, expect.objectContaining({ title: expect.stringContaining('Acme Corp #1'), ownerUserId: 'owner-1' }))
    expect(createProduct).toHaveBeenCalledWith(em, scope, expect.objectContaining({ sku: 'SKU-ANALYTICS-001' }))
    expect(new Set(create.mock.calls.map(([entity]) => entity))).toEqual(new Set([SalesOrder, SalesOrderLine]))
    expect(create).toHaveBeenCalledWith(SalesOrderLine, expect.objectContaining({
      ...scope, productId: 'product-1', productVariantId: 'variant-1',
    }))
    expect(flush).toHaveBeenCalledTimes(1)
  })
})
