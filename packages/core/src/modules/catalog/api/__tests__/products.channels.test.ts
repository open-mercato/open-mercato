import type { CrudCtx } from '@open-mercato/shared/lib/crud/factory'
import {
  CatalogOffer,
  CatalogProductCategory,
  CatalogProductCategoryAssignment,
  CatalogProductPrice,
  CatalogProductTagAssignment,
  CatalogProductUnitConversion,
  CatalogProductVariant,
} from '../../data/entities'
import { SalesChannel } from '@open-mercato/core/modules/sales/data/entities'
import { salesCatalogCommerceLookup } from '@open-mercato/core/modules/sales/services/salesCatalogCommerceLookup'
import * as enabledModulesRegistry from '@open-mercato/shared/security/enabledModulesRegistry'
import * as featurePolicy from '@open-mercato/shared/security/featurePolicy'
import { attachProductListOmnibusBlocks } from '../../lib/omnibusProductListEnrichment'

const mockMakeCrudRoute = jest.fn((_config: unknown) => ({ metadata: {}, GET: jest.fn(), POST: jest.fn(), PUT: jest.fn(), DELETE: jest.fn() }))
const mockFindWithDecryption = jest.fn()

jest.mock('@open-mercato/shared/lib/crud/factory', () => ({
  makeCrudRoute: (config: unknown) => mockMakeCrudRoute(config),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
}))
jest.mock('../../lib/omnibusProductListEnrichment', () => ({
  attachProductListOmnibusBlocks: jest.fn().mockResolvedValue(undefined),
}))

type Product = {
  id?: string
  organization_id?: string
  title?: string
  default_unit?: string
  is_quote_only?: boolean
  offers?: Array<Record<string, unknown>>
  channelIds?: string[]
  categoryIds?: string[]
  categories?: Array<Record<string, unknown>>
  tags?: string[]
  pricing?: unknown
  omnibus?: unknown
}
type ListConfig = { hooks: { afterList: (payload: { items: Product[] }, ctx: CrudCtx) => Promise<void> } }

function createRequest({
  salesEnabled = true,
  transactional = false,
  query = {},
  poolMax = 20,
  driver = {},
  driverOptions = {},
  featuresByOrg,
  isSuperAdmin = false,
  selectedOrganizationId = 'selected-org',
  organizationIds = ['selected-org', 'other-org'],
  hasRbac = true,
  rbacError = null,
  exportFormat,
}: {
  salesEnabled?: boolean
  transactional?: boolean
  query?: Record<string, unknown>
  poolMax?: number
  driver?: object
  driverOptions?: object
  featuresByOrg?: Record<string, string[]>
  isSuperAdmin?: boolean
  selectedOrganizationId?: string | null
  organizationIds?: string[] | null
  hasRbac?: boolean
  rbacError?: Error | null
  exportFormat?: 'csv' | 'json' | 'xml' | 'markdown'
} = {}) {
  const has = jest.fn().mockReturnValue(salesEnabled)
  const em = {
    config: { get: (key: string) => key === 'pool' ? { max: poolMax } : driverOptions },
    getDriver: () => driver,
    getMetadata: () => ({ has }),
    fork: jest.fn(() => ({ getMetadata: () => ({ has }) })),
  }
  const fork = jest.fn(() => em)
  const resolvePriceMany = jest.fn().mockResolvedValue([null])
  const loadOrganizationAcls = jest.fn(async (_sub: string, _tenantId: string, candidateIds: readonly string[]) => {
    if (rbacError) throw rbacError
    const map = new Map<string, { features: string[]; isSuperAdmin: boolean }>()
    for (const orgId of candidateIds) {
      map.set(orgId, {
        features: featuresByOrg ? (featuresByOrg[orgId] ?? []) : ['catalog.pricing.view'],
        isSuperAdmin,
      })
    }
    return map
  })
  const resolve = jest.fn((key: string) => {
    if (key === 'em') return { isInTransaction: () => transactional, fork }
    if (key === 'rbacService') return hasRbac ? { loadOrganizationAcls } : undefined
    if (key === 'catalogCommerceLookup') return salesEnabled ? salesCatalogCommerceLookup : undefined
    return { resolvePriceMany }
  })
  const ctx = {
    container: { resolve },
    auth: { sub: 'user-1', tenantId: 'tenant-1', orgId: 'auth-org' },
    selectedOrganizationId,
    organizationIds,
    query,
    ...(exportFormat ? { exportFormat } : {}),
  } as unknown as CrudCtx
  return { ctx, fork, em, has, resolve, resolvePriceMany, loadOrganizationAcls }
}

const afterIoTurn = () => new Promise<void>((resolve) => setImmediate(resolve))

describe('catalog product-list decoration', () => {
  let afterList: ListConfig['hooks']['afterList']

  beforeAll(async () => {
    await import('../products/route')
    afterList = (mockMakeCrudRoute.mock.calls[0][0] as ListConfig).hooks.afterList
  })

  beforeEach(() => {
    mockFindWithDecryption.mockReset()
    jest.mocked(attachProductListOmnibusBlocks).mockClear()
  })

  afterEach(() => jest.restoreAllMocks())

  async function listProducts(salesEnabled: boolean, channelId = 'channel-1') {
    const { ctx, resolvePriceMany } = createRequest({ salesEnabled })
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogOffer) return [{ id: 'offer-1', product: 'product-1', channelId, title: 'Offer', isActive: true }]
      if (entity === SalesChannel) {
        if (!salesEnabled) throw new Error('Metadata for entity SalesChannel not found')
        return [{ id: 'channel-1', name: 'Web store', code: 'web' }]
      }
      return []
    })
    const payload: { items: Product[] } = { items: [{ id: 'product-1' }] }
    await afterList(payload, ctx)
    return { payload, resolvePriceMany }
  }

  it('keeps offers and pricing readable without SalesChannel metadata', async () => {
    const { payload, resolvePriceMany } = await listProducts(false)
    expect(payload.items[0].offers).toEqual([expect.objectContaining({
      id: 'offer-1', channelId: 'channel-1', channelName: null, channelCode: null, title: 'Offer',
    })])
    expect(payload.items[0].channelIds).toEqual(['channel-1'])
    expect(payload.items[0].pricing).toBeNull()
    expect(resolvePriceMany).toHaveBeenCalledTimes(1)
    expect(mockFindWithDecryption.mock.calls.some(([, entity]) => entity === SalesChannel)).toBe(false)
  })

  it('keeps scoped channel labels when sales is enabled', async () => {
    const { payload } = await listProducts(true)
    expect(payload.items[0].offers).toEqual([expect.objectContaining({ channelName: 'Web store', channelCode: 'web' })])
    expect(mockFindWithDecryption).toHaveBeenCalledWith(expect.anything(), SalesChannel, expect.objectContaining({
      id: { $in: ['channel-1'] }, tenantId: 'tenant-1', organizationId: { $in: ['selected-org', 'other-org'] }, deletedAt: null,
    }), { fields: ['id', 'name', 'code'] })
    expect(mockFindWithDecryption).toHaveBeenCalledWith(expect.anything(), CatalogOffer, {
      product: { $in: ['product-1'] }, deletedAt: null, tenantId: 'tenant-1', organizationId: 'selected-org',
    }, { orderBy: { createdAt: 'asc' } }, { tenantId: 'tenant-1', organizationId: 'selected-org' })
  })

  it('does not query channels for offers without a channel identifier', async () => {
    const { payload } = await listProducts(false, '')
    expect(payload.items[0].offers).toHaveLength(1)
    expect(payload.items[0].channelIds).toEqual([])
    expect(mockFindWithDecryption.mock.calls.some(([, entity]) => entity === SalesChannel)).toBe(false)
  })

  it('follows the module registry over entity metadata when the registry is bootstrapped', async () => {
    jest.spyOn(enabledModulesRegistry, 'hasEnabledModulesRegistry').mockReturnValue(true)
    const isModuleEnabled = jest.spyOn(enabledModulesRegistry, 'isModuleEnabled').mockReturnValue(true)
    const { payload } = await listProducts(true)
    expect(isModuleEnabled).toHaveBeenCalledWith('sales')
    expect(payload.items[0].offers).toEqual([expect.objectContaining({ channelName: 'Web store', channelCode: 'web' })])
  })

  it('joins bounded read batches before passing ordered decorations and scoped prices to pricing', async () => {
    const firstOffer = { id: 'offer-1', product: 'product-1', channelId: 'channel-1', title: 'First offer' }
    const price = {
      id: 'price-1',
      variant: { id: 'variant-1' },
      priceKind: { id: 'kind-1', code: 'retail' },
      currencyCode: 'EUR',
      unitPriceNet: '6',
      minQuantity: 1,
    }
    const reads = [
      [CatalogOffer, [
        firstOffer,
        { id: 'offer-2', product: { id: 'product-1' }, channelId: 'channel-1', title: 'Second offer' },
      ]],
      [CatalogProductCategoryAssignment, [
        { product: 'product-1', category: { id: 'category-1', parentId: 'parent-1', name: 'Child' } },
        { product: 'product-1', category: { id: 'category-2', name: 'Independent' } },
        { product: 'product-1', category: null },
      ]],
      [SalesChannel, [{ id: 'channel-1', name: 'Web store' }]],
      [CatalogProductCategory, [{ id: 'parent-1', name: 'Parent' }]],
      [CatalogProductTagAssignment, [
        { product: 'product-1', tag: { label: 'First tag' } },
        { product: 'product-1', tag: null },
        { product: 'product-1', tag: { label: 'Second tag' } },
      ]],
      [CatalogProductVariant, [{ id: 'variant-1', product: { id: 'product-1' } }]],
      [CatalogProductPrice, [price]],
      [CatalogProductUnitConversion, [{ product: 'product-1', unitCode: 'BOX', toBaseFactor: '4' }]],
    ] as const
    const gates = new Map(reads.map(([entity, rows]) => [entity, { rows, ...Promise.withResolvers<readonly unknown[]>() }]))
    mockFindWithDecryption.mockImplementation((_em: unknown, entity: (typeof reads)[number][0]) => {
      if (entity === CatalogProductPrice) firstOffer.title = 'Refreshed during price population'
      return gates.get(entity)!.promise
    })
    const { ctx, em, fork, resolve, resolvePriceMany } = createRequest({
      query: { quantity: '3', quantityUnit: 'box', priceDate: '2026-01-15T00:00:00Z' },
    })
    resolvePriceMany.mockResolvedValue([price])
    const quote = { id: 'quote-1', is_quote_only: true }
    const withoutId = { title: 'No id' }
    const product = { id: 'product-1', default_unit: 'pc' }
    const payload = { items: [quote, withoutId, product] }
    const done = afterList(payload, ctx)
    const readCount = () => mockFindWithDecryption.mock.calls.length
    const entities = () => mockFindWithDecryption.mock.calls.map(([, entity]) => entity)
    const finish = (from: number, to: number) => {
      for (const [entity] of reads.slice(from, to)) {
        const gate = gates.get(entity)!
        gate.resolve(gate.rows)
      }
    }

    expect(entities()).toEqual(reads.slice(0, 2).map(([entity]) => entity))
    expect(new Set(mockFindWithDecryption.mock.calls.map(([manager]) => manager)).size).toBe(2)
    finish(1, 2)
    await afterIoTurn()
    expect(readCount()).toBe(2)
    finish(0, 1)
    await afterIoTurn()
    expect(entities()).toEqual(reads.slice(0, 4).map(([entity]) => entity))
    expect(new Set(mockFindWithDecryption.mock.calls.slice(2).map(([manager]) => manager)).size).toBe(2)
    finish(3, 4)
    await afterIoTurn()
    expect(readCount()).toBe(4)
    finish(2, 3)
    await afterIoTurn()
    expect(entities()).toEqual(reads.slice(0, 6).map(([entity]) => entity))
    finish(4, 5)
    await afterIoTurn()
    expect(readCount()).toBe(6)
    finish(5, 6)
    await afterIoTurn()
    expect(entities()).toEqual([
      ...reads.slice(0, 6).map(([entity]) => entity),
      CatalogProductUnitConversion,
      CatalogProductPrice,
    ])
    expect(payload.items).toEqual([
      { id: 'quote-1', is_quote_only: true },
      { title: 'No id' },
      { id: 'product-1', default_unit: 'pc' },
    ])
    expect(resolvePriceMany).not.toHaveBeenCalled()
    finish(6, 8)
    await done

    const scope = { organizationId: 'selected-org', tenantId: 'tenant-1' }
    const productFilter = { product: { $in: ['quote-1', 'product-1'] } }
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(), CatalogProductCategoryAssignment, { ...productFilter, ...scope },
      { populate: ['category'], orderBy: { position: 'asc' } }, scope,
    )
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(), CatalogProductCategory, { id: { $in: ['parent-1'] }, ...scope },
      { fields: ['id', 'name'] }, scope,
    )
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(), CatalogProductTagAssignment, productFilter, { populate: ['tag'] },
      { organizationId: 'auth-org', tenantId: 'tenant-1' },
    )
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em, CatalogProductPrice, { product: { $in: ['product-1'] }, ...scope },
      { populate: ['offer', 'variant', 'product', 'priceKind'] }, scope,
    )
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      em, CatalogProductPrice, {
        variant: { $in: ['variant-1'] },
        $or: [{ product: null }, { product: { $nin: ['product-1'] } }],
        ...scope,
      },
      { populate: ['offer', 'variant', 'product', 'priceKind'] }, scope,
    )
    expect(mockFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(), CatalogProductUnitConversion, { ...productFilter, ...scope, isActive: true, deletedAt: null },
      { fields: ['id', 'product', 'unitCode', 'toBaseFactor'] }, scope,
    )
    expect(fork).toHaveBeenCalledTimes(1)
    expect(resolve.mock.calls).toEqual([['em'], ['catalogCommerceLookup'], ['rbacService'], ['catalogPricingService']])
    expect(payload.items).toEqual([
      { ...quote, offers: [], channelIds: [], categories: [], categoryIds: [], tags: [], pricing: null },
      { title: 'No id' },
      expect.objectContaining({
        offers: [
          expect.objectContaining({ id: 'offer-1', title: 'First offer', channelName: 'Web store', channelCode: null }),
          expect.objectContaining({ id: 'offer-2', channelName: 'Web store', channelCode: null }),
        ],
        channelIds: ['channel-1'],
        categoryIds: ['category-1', 'category-2'],
        categories: [
          expect.objectContaining({ id: 'category-1', parentName: 'Parent' }),
          expect.objectContaining({ id: 'category-2', parentName: null }),
        ],
        tags: ['First tag', 'Second tag'],
        pricing: expect.objectContaining({ price_kind_id: 'kind-1', unit_price_net: '6' }),
      }),
    ])
    const pricingContext = expect.objectContaining({
      quantity: 12, channelId: 'channel-1', date: new Date('2026-01-15T00:00:00Z'),
    })
    expect(resolvePriceMany).toHaveBeenCalledWith([{ rows: [price], context: pricingContext }])
    expect(attachProductListOmnibusBlocks).toHaveBeenCalledWith({
      em, container: ctx.container, tenantId: 'tenant-1',
      entries: [{ item: product, productId: 'product-1', candidates: [price], best: price, context: pricingContext }],
    })
  })

  it.each([
    { reason: 'a transaction is active', transactional: true, poolMax: 20 },
    { reason: 'the pool is small', transactional: false, poolMax: 4 },
    { reason: 'the pool size is unknown', transactional: false, poolMax: Number.NaN },
    { reason: 'the driver overrides the pool size', transactional: false, poolMax: 20, driverOptions: { max: 4 } },
    { reason: 'the driver uses a custom dialect', transactional: false, poolMax: 20, driverOptions: { createDriver: jest.fn() } },
  ])('reads serially when $reason', async ({ transactional, poolMax, driverOptions }) => {
    const { ctx, fork, em } = createRequest({ transactional, poolMax, driverOptions, query: { quantityUnit: 'box' } })
    let active = 0
    let peak = 0
    const offer = { id: 'offer', product: 'product-1', channelId: 'channel-1', title: 'Original title' }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      peak = Math.max(peak, ++active)
      await afterIoTurn()
      active--
      if (entity === CatalogOffer) return [offer]
      if (entity === CatalogProductCategoryAssignment) return [{ category: { parentId: 'parent-1' } }]
      if (entity === CatalogProductPrice) offer.title = 'Refreshed during price population'
      return []
    })
    const payload: { items: Product[] } = { items: [{ id: 'product-1' }] }
    await afterList(payload, ctx)
    expect(fork).toHaveBeenCalledWith()
    expect(em.fork).not.toHaveBeenCalled()
    expect(peak).toBe(1)
    expect(payload.items[0].offers?.[0]?.title).toBe('Original title')
    expect(mockFindWithDecryption.mock.calls.map((args) => args.slice(0, 2))).toEqual([
      [em, CatalogOffer],
      [em, SalesChannel],
      [em, CatalogProductCategoryAssignment],
      [em, CatalogProductCategory],
      [em, CatalogProductTagAssignment],
      [em, CatalogProductVariant],
      [em, CatalogProductPrice],
      [em, CatalogProductUnitConversion],
    ])
  })

  it('drains rejected and pending reads before returning the base payload in search order', async () => {
    const driver = {}
    const { ctx, resolvePriceMany } = createRequest({ driver, query: { search: 'chair' } })
    const categoryRead = Promise.withResolvers<unknown[]>()
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProductCategoryAssignment) return categoryRead.promise
      throw new Error('Read failed')
    })
    const strong = { id: 'exact', title: 'Chair' }
    const weak = { id: 'prefix', title: 'Chair base' }
    const payload = { items: [weak, strong] }
    const finished = jest.fn()
    const done = afterList(payload, ctx).then(finished)
    await afterIoTurn()
    expect(finished).not.toHaveBeenCalled()
    categoryRead.reject(new Error('Pending read failed'))
    await done
    expect(finished).toHaveBeenCalledTimes(1)
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(2)
    expect(resolvePriceMany).not.toHaveBeenCalled()
    expect(attachProductListOmnibusBlocks).not.toHaveBeenCalled()
    expect(payload.items).toEqual([
      { id: 'exact', title: 'Chair' },
      { id: 'prefix', title: 'Chair base' },
    ])
    mockFindWithDecryption.mockClear().mockResolvedValue([])
    const retry = afterList({ items: [{ id: 'retry' }] }, createRequest({ driver }).ctx)
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(2)
    await retry
  })

  it('lets other requests read serially on the same driver while another driver can overlap', async () => {
    const driver = {}
    const first = createRequest({ driver, poolMax: 5 })
    const second = createRequest({ driver, poolMax: 5 })
    const separate = createRequest({ poolMax: 5 })
    const gate = Promise.withResolvers<unknown[]>()
    mockFindWithDecryption.mockImplementation((_em: unknown, entity: unknown, where: { product?: { $in: string[] } }) =>
      entity === CatalogOffer && where.product?.$in.includes('first') ? gate.promise : Promise.resolve([]),
    )
    const firstDone = afterList({ items: [{ id: 'first' }] }, first.ctx)
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(2)
    const secondDone = afterList({ items: [{ id: 'second' }] }, second.ctx)
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(3)
    const separateDone = afterList({ items: [{ id: 'separate' }] }, separate.ctx)
    expect(mockFindWithDecryption).toHaveBeenCalledTimes(5)

    await Promise.all([secondDone, separateDone])
    expect(second.em.fork).not.toHaveBeenCalled()
    expect(separate.em.fork).toHaveBeenCalledTimes(1)
    gate.resolve([])
    await firstDone
  })

  it('skips the database entirely on an empty page or a page without product IDs', async () => {
    const { ctx, resolve } = createRequest()
    await afterList({ items: [] }, ctx)
    await afterList({ items: [{ title: 'No id' }] }, ctx)
    expect(resolve).not.toHaveBeenCalled()
    expect(mockFindWithDecryption).not.toHaveBeenCalled()
  })

  describe('split product/variant price lookups (issue #13707)', () => {
    const scope = { organizationId: 'selected-org', tenantId: 'tenant-1' }
    const priceOptions = { populate: ['offer', 'variant', 'product', 'priceKind'] }

    it('queries only by product when products have no variants', async () => {
      const productOnlyPrice = {
        id: 'price-product-only',
        product: { id: 'product-1' },
        variant: null,
        currencyCode: 'USD',
        unitPriceNet: '10',
      }
      const { ctx, em, resolvePriceMany } = createRequest()
      resolvePriceMany.mockResolvedValue([productOnlyPrice])
      mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
        if (entity === CatalogProductPrice && where.product) return [productOnlyPrice]
        return []
      })

      await afterList({ items: [{ id: 'product-1' }] }, ctx)

      const priceCalls = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity === CatalogProductPrice)
      expect(priceCalls).toHaveLength(1)
      expect(priceCalls[0]).toEqual([
        em,
        CatalogProductPrice,
        { product: { $in: ['product-1'] }, ...scope },
        priceOptions,
        scope,
      ])
      expect(priceCalls[0][2]).not.toHaveProperty('$or')
      expect(resolvePriceMany).toHaveBeenCalledWith([
        { rows: [productOnlyPrice], context: expect.any(Object) },
      ])
    })

    it('maps variant-only prices via a separate indexed variant query excluding already-matched products in SQL', async () => {
      const variantOnlyPrice = {
        id: 'price-variant-only',
        product: null,
        variant: { id: 'variant-1' },
        currencyCode: 'USD',
        unitPriceNet: '12',
      }
      const { ctx, em, resolvePriceMany } = createRequest()
      resolvePriceMany.mockResolvedValue([variantOnlyPrice])
      mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
        if (entity === CatalogProductVariant) return [{ id: 'variant-1', product: { id: 'product-1' } }]
        if (entity === CatalogProductPrice && where.variant) return [variantOnlyPrice]
        return []
      })

      await afterList({ items: [{ id: 'product-1' }] }, ctx)

      const priceCalls = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity === CatalogProductPrice)
      expect(priceCalls).toHaveLength(2)
      expect(priceCalls[0]).toEqual([
        em,
        CatalogProductPrice,
        { product: { $in: ['product-1'] }, ...scope },
        priceOptions,
        scope,
      ])
      expect(priceCalls[0][2]).not.toHaveProperty('$or')
      expect(priceCalls[1]).toEqual([
        em,
        CatalogProductPrice,
        {
          variant: { $in: ['variant-1'] },
          $or: [{ product: null }, { product: { $nin: ['product-1'] } }],
          ...scope,
        },
        priceOptions,
        scope,
      ])
      expect(resolvePriceMany).toHaveBeenCalledWith([
        { rows: [variantOnlyPrice], context: expect.any(Object) },
      ])
    })

    it('runs product and variant price queries sequentially on em and deduplicates overlapping rows by id', async () => {
      const productOnlyPrice = {
        id: 'price-p',
        product: { id: 'product-1' },
        variant: null,
        currencyCode: 'USD',
        unitPriceNet: '20',
      }
      const overlappingPrice = {
        id: 'price-pv',
        product: { id: 'product-1' },
        variant: { id: 'variant-1' },
        currencyCode: 'USD',
        unitPriceNet: '15',
      }
      const variantOnlyPrice = {
        id: 'price-v',
        product: null,
        variant: { id: 'variant-1' },
        currencyCode: 'USD',
        unitPriceNet: '18',
      }
      const { ctx, em, resolvePriceMany } = createRequest()
      resolvePriceMany.mockResolvedValue([overlappingPrice])
      let activePriceReads = 0
      let peakPriceReads = 0
      mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown, where: Record<string, unknown>) => {
        if (entity === CatalogProductVariant) return [{ id: 'variant-1', product: { id: 'product-1' } }]
        if (entity === CatalogProductPrice) {
          peakPriceReads = Math.max(peakPriceReads, ++activePriceReads)
          await afterIoTurn()
          activePriceReads--
          if (where.product) return [productOnlyPrice, overlappingPrice]
          if (where.variant) return [overlappingPrice, variantOnlyPrice]
        }
        return []
      })

      await afterList({ items: [{ id: 'product-1' }] }, ctx)

      expect(peakPriceReads).toBe(1)
      const priceCalls = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity === CatalogProductPrice)
      expect(priceCalls).toHaveLength(2)
      expect(priceCalls[0][0]).toBe(em)
      expect(priceCalls[1][0]).toBe(em)
      expect(resolvePriceMany).toHaveBeenCalledWith([
        {
          rows: [productOnlyPrice, overlappingPrice, variantOnlyPrice],
          context: expect.any(Object),
        },
      ])
    })
  })

  it('omits pricing and omnibus without querying prices when caller lacks catalog.pricing.view', async () => {
    const { ctx, resolvePriceMany } = createRequest({
      featuresByOrg: { 'selected-org': ['catalog.products.view'] },
    })
    mockFindWithDecryption.mockResolvedValue([])
    const item: Product = { id: 'product-1', omnibus: { lowestPrice: '10.00' } }
    const payload = { items: [item] }
    await afterList(payload, ctx)
    expect(mockFindWithDecryption.mock.calls.some(([, entity]) => entity === CatalogProductPrice)).toBe(false)
    expect(resolvePriceMany).not.toHaveBeenCalled()
    expect(attachProductListOmnibusBlocks).not.toHaveBeenCalled()
    expect(item.pricing).toBeNull()
    expect(item.omnibus).toBeUndefined()
  })

  it('redacts pricing and omnibus per organization in all-organizations mode', async () => {
    const { ctx, resolvePriceMany } = createRequest({
      selectedOrganizationId: null,
      organizationIds: ['org-a', 'org-b'],
      featuresByOrg: {
        'org-a': ['catalog.products.view', 'catalog.pricing.view'],
        'org-b': ['catalog.products.view'],
      },
    })
    const allowedPrice = {
      id: 'price-a',
      product: { id: 'product-a' },
      priceKind: { id: 'kind-1', code: 'retail' },
      currencyCode: 'EUR',
      unitPriceNet: '15.00',
      minQuantity: 1,
    }
    const deniedPrice = {
      id: 'price-b',
      product: { id: 'product-b' },
      priceKind: { id: 'kind-1', code: 'retail' },
      currencyCode: 'EUR',
      unitPriceNet: '99.00',
      minQuantity: 1,
    }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProductVariant) {
        return [
          { id: 'var-a', product: { id: 'product-a' } },
          { id: 'var-b', product: { id: 'product-b' } },
        ]
      }
      if (entity === CatalogProductPrice) return [allowedPrice, deniedPrice]
      return []
    })
    resolvePriceMany.mockResolvedValue([allowedPrice])
    const itemA: Product = { id: 'product-a', organization_id: 'org-a' }
    const itemB: Product = { id: 'product-b', organization_id: 'org-b', omnibus: { lowestPrice: '99.00' } }
    await afterList({ items: [itemA, itemB] }, ctx)

    const priceCalls = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity === CatalogProductPrice)
    expect(priceCalls).toHaveLength(2)
    expect(priceCalls[0][2]).toMatchObject({
      organizationId: { $in: ['org-a'] },
      product: { $in: ['product-a'] },
    })
    expect(priceCalls[0][2]).not.toHaveProperty('$or')
    expect(priceCalls[1][2]).toMatchObject({
      organizationId: { $in: ['org-a'] },
      variant: { $in: ['var-a'] },
      $or: [{ product: null }, { product: { $nin: ['product-a'] } }],
    })
    expect(itemA.pricing).toEqual(expect.objectContaining({ unit_price_net: '15.00' }))
    expect(itemB.pricing).toBeNull()
    expect(itemB.omnibus).toBeUndefined()
    expect(attachProductListOmnibusBlocks).toHaveBeenCalledWith(expect.objectContaining({
      entries: [expect.objectContaining({ productId: 'product-a' })],
    }))
  })

  it('loads prices only for pricing-allowed organizations in unrestricted all-organizations mode', async () => {
    const { ctx, resolvePriceMany } = createRequest({
      selectedOrganizationId: null,
      organizationIds: null,
      featuresByOrg: {
        'auth-org': ['catalog.products.view'],
        'org-visible': ['catalog.products.view', 'catalog.pricing.view'],
      },
    })
    const visiblePrice = {
      id: 'price-visible',
      organizationId: 'org-visible',
      product: { id: 'product-visible' },
      priceKind: { id: 'kind-1', code: 'retail' },
      currencyCode: 'EUR',
      unitPriceNet: '123.45',
      minQuantity: 1,
    }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) => {
      if (entity === CatalogProductVariant) {
        return [{ id: 'var-visible', product: { id: 'product-visible' } }]
      }
      if (entity === CatalogProductPrice) return [visiblePrice]
      return []
    })
    resolvePriceMany.mockResolvedValue([visiblePrice])
    const hiddenItem: Product = { id: 'product-hidden', organization_id: 'auth-org', omnibus: { lowestPrice: '99.00' } }
    const visibleItem: Product = { id: 'product-visible', organization_id: 'org-visible' }
    await afterList({ items: [hiddenItem, visibleItem] }, ctx)

    const variantCall = mockFindWithDecryption.mock.calls.find(([, entity]) => entity === CatalogProductVariant)
    expect(variantCall?.[2]).toEqual({
      product: { $in: ['product-hidden', 'product-visible'] },
      deletedAt: null,
      tenantId: 'tenant-1',
    })
    const priceCalls = mockFindWithDecryption.mock.calls.filter(([, entity]) => entity === CatalogProductPrice)
    expect(priceCalls).toHaveLength(2)
    expect(priceCalls[0][2]).toMatchObject({
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-visible'] },
      product: { $in: ['product-visible'] },
    })
    expect(priceCalls[0][2]).not.toHaveProperty('$or')
    expect(priceCalls[1][2]).toMatchObject({
      tenantId: 'tenant-1',
      organizationId: { $in: ['org-visible'] },
      variant: { $in: ['var-visible'] },
      $or: [{ product: null }, { product: { $nin: ['product-visible'] } }],
    })
    expect(hiddenItem.pricing).toBeNull()
    expect(hiddenItem.omnibus).toBeUndefined()
    expect(visibleItem.pricing).toEqual(expect.objectContaining({ unit_price_net: '123.45' }))
  })

  it('fails closed without querying prices or variants on explicit deny-all organizationIds=[]', async () => {
    const { ctx, resolvePriceMany } = createRequest({
      selectedOrganizationId: null,
      organizationIds: [],
      featuresByOrg: { 'auth-org': ['catalog.pricing.view'] },
    })
    mockFindWithDecryption.mockResolvedValue([])
    const item: Product = { id: 'product-1', organization_id: 'auth-org', omnibus: { lowestPrice: '10.00' } }
    await afterList({ items: [item] }, ctx)

    expect(mockFindWithDecryption.mock.calls.some(([, entity]) => entity === CatalogProductVariant)).toBe(false)
    expect(mockFindWithDecryption.mock.calls.some(([, entity]) => entity === CatalogProductPrice)).toBe(false)
    expect(resolvePriceMany).not.toHaveBeenCalled()
    expect(item.pricing).toBeNull()
    expect(item.omnibus).toBeUndefined()
  })

  it('honors the deprecated catalog.pricing.manage bridge for pricing decoration', async () => {
    const { ctx, resolvePriceMany } = createRequest({
      featuresByOrg: { 'selected-org': ['catalog.products.view', 'catalog.pricing.manage'] },
    })
    const price = {
      id: 'price-1',
      product: { id: 'product-1' },
      priceKind: { id: 'kind-1', code: 'retail' },
      currencyCode: 'EUR',
      unitPriceNet: '20.00',
      minQuantity: 1,
    }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) =>
      entity === CatalogProductPrice ? [price] : [],
    )
    resolvePriceMany.mockResolvedValue([price])
    const item: Product = { id: 'product-1' }
    await afterList({ items: [item] }, ctx)
    expect(item.pricing).toEqual(expect.objectContaining({ unit_price_net: '20.00' }))
  })

  it('fails closed when rbacService is missing or throws', async () => {
    const missing = createRequest({ hasRbac: false })
    mockFindWithDecryption.mockResolvedValue([])
    const itemMissing: Product = { id: 'product-1', omnibus: { lowestPrice: '10.00' } }
    await afterList({ items: [itemMissing] }, missing.ctx)
    expect(itemMissing.pricing).toBeNull()
    expect(itemMissing.omnibus).toBeUndefined()
    expect(missing.resolvePriceMany).not.toHaveBeenCalled()

    const failing = createRequest({ rbacError: new Error('rbac down') })
    const itemFailing: Product = { id: 'product-1', omnibus: { lowestPrice: '10.00' } }
    await afterList({ items: [itemFailing] }, failing.ctx)
    expect(itemFailing.pricing).toBeNull()
    expect(itemFailing.omnibus).toBeUndefined()
    expect(failing.resolvePriceMany).not.toHaveBeenCalled()
  })

  it('allows pricing for catalog.* wildcard and superadmin when feature is not removed', async () => {
    const price = {
      id: 'price-1',
      product: { id: 'product-1' },
      priceKind: { id: 'kind-1', code: 'retail' },
      currencyCode: 'EUR',
      unitPriceNet: '30.00',
      minQuantity: 1,
    }
    mockFindWithDecryption.mockImplementation(async (_em: unknown, entity: unknown) =>
      entity === CatalogProductPrice ? [price] : [],
    )
    const wildcard = createRequest({
      selectedOrganizationId: 'selected-org',
      featuresByOrg: { 'selected-org': ['catalog.*'] },
    })
    wildcard.resolvePriceMany.mockResolvedValue([price])
    const wildcardItem: Product = { id: 'product-1', organization_id: 'selected-org' }
    await afterList({ items: [wildcardItem] }, wildcard.ctx)
    expect(wildcardItem.pricing).toEqual(expect.objectContaining({ unit_price_net: '30.00' }))

    const admin = createRequest({
      isSuperAdmin: true,
      selectedOrganizationId: 'other-org',
      featuresByOrg: { 'other-org': [] },
    })
    admin.resolvePriceMany.mockResolvedValue([price])
    const adminItem: Product = { id: 'product-1', organization_id: 'other-org' }
    await afterList({ items: [adminItem] }, admin.ctx)
    expect(adminItem.pricing).toEqual(expect.objectContaining({ unit_price_net: '30.00' }))
  })

  it('denies pricing when catalog.pricing.view is removed by ACL override even with catalog.pricing.manage or superadmin', async () => {
    jest.spyOn(featurePolicy, 'isAclFeatureRemoved').mockImplementation((id) => id === 'catalog.pricing.view')
    const { ctx, resolvePriceMany } = createRequest({
      isSuperAdmin: true,
      featuresByOrg: { 'selected-org': ['catalog.*', 'catalog.pricing.manage'] },
    })
    mockFindWithDecryption.mockResolvedValue([])
    const item: Product = { id: 'product-1', organization_id: 'selected-org', omnibus: { lowestPrice: '10.00' } }
    await afterList({ items: [item] }, ctx)
    expect(item.pricing).toBeNull()
    expect(item.omnibus).toBeUndefined()
    expect(resolvePriceMany).not.toHaveBeenCalled()
  })

  it('strips pricing and omnibus during CSV export when unauthorized', async () => {
    const { ctx, resolvePriceMany } = createRequest({
      exportFormat: 'csv',
      featuresByOrg: { 'selected-org': ['catalog.products.view'] },
    })
    mockFindWithDecryption.mockResolvedValue([])
    const item: Product = { id: 'product-1', organization_id: 'selected-org', omnibus: { lowestPrice: '10.00' } }
    await afterList({ items: [item] }, ctx)
    expect(item.pricing).toBeNull()
    expect(item.omnibus).toBeUndefined()
    expect(resolvePriceMany).not.toHaveBeenCalled()
  })
})
