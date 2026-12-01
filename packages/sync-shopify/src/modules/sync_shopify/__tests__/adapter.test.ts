import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { metadata } from '../index'
import type { ImportItem } from '@open-mercato/core/modules/data_sync/lib/adapter'
import { createShopifyDataSyncAdapter } from '../lib/adapter'
import type { ShopifyClient } from '../lib/client'
import type { ShopifyImporter } from '../lib/importer'
import type { ShopifyInventoryItemNode, ShopifyLocationNode, ShopifyProductNode } from '../lib/types'

jest.mock('../lib/importer', () => ({ createShopifyImporter: jest.fn() }))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({ isModuleEnabled: jest.fn(() => true) }))

const product: ShopifyProductNode = {
  id: 'gid://shopify/Product/1',
  title: 'Beans',
  descriptionHtml: null,
  handle: 'beans',
  status: 'ACTIVE',
  vendor: null,
  productType: null,
  tags: [],
  variants: [],
}

const scope = { organizationId: 'org', tenantId: 'tenant' }

function client(pages: Array<{ endCursor: string | null; hasNextPage: boolean }>): ShopifyClient {
  let call = 0
  return {
    shop: async () => ({ name: 'Demo', currencyCode: 'USD' }),
    listProducts: async () => {
      const page = pages[call] ?? pages[pages.length - 1]
      call += 1
      return { nodes: [product], ...page }
    },
    listCustomers: async () => { throw new Error('unused') },
    listOrders: async () => { throw new Error('unused') },
    listLocations: async () => { throw new Error('unused') },
    listInventoryItems: async () => { throw new Error('unused') },
  }
}

describe('shopify data sync adapter', () => {
  beforeEach(() => jest.mocked(isModuleEnabled).mockReturnValue(true))

  it('keeps WMS optional and refuses inventory before opening an importer when disabled', async () => {
    jest.mocked(isModuleEnabled).mockReturnValue(false)
    expect(metadata.requires).not.toContain('wms')
    expect(metadata.optionalRequires).toContain('wms')
    const openImporter = jest.fn()
    const adapter = createShopifyDataSyncAdapter({ createImporter: openImporter })
    const stream = adapter.streamImport({
      entityType: 'inventory', scope, credentials: {},
      mapping: await adapter.getMapping({ entityType: 'inventory', scope }),
    })
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow()
    expect(openImporter).not.toHaveBeenCalled()
  })
  it('walks pages and stops when the source is drained without WMS', async () => {
    jest.mocked(isModuleEnabled).mockReturnValue(false)
    const seen: string[] = []
    const importer: ShopifyImporter = {
      upsertProduct: async (node) => {
        seen.push(node.id)
        return { externalId: node.id, action: 'create', data: {} } satisfies ImportItem
      },
      upsertCustomer: async () => { throw new Error('unused') },
      upsertOrder: async () => { throw new Error('unused') },
      upsertLocation: async () => { throw new Error('unused') },
      upsertInventoryItem: async () => { throw new Error('unused') },
    }
    const adapter = createShopifyDataSyncAdapter({
      createClient: () => client([
        { endCursor: 'page-2', hasNextPage: true },
        { endCursor: null, hasNextPage: false },
      ]),
      createImporter: async () => importer,
    })

    const batches = []
    for await (const batch of adapter.streamImport!({
      entityType: 'products',
      batchSize: 10,
      credentials: {},
      mapping: await adapter.getMapping({ entityType: 'products', scope }),
      scope,
    })) {
      batches.push(batch)
    }

    expect(seen).toEqual(['gid://shopify/Product/1', 'gid://shopify/Product/1'])
    expect(batches.map((batch) => batch.hasMore)).toEqual([true, false])
    expect(batches[0]?.cursor).toBe('page-2')
    expect(adapter.persistsSharedCursor?.('products')).toBe(false)
  })

  it('does not yield a page abandoned by cancellation', async () => {
    const controller = new AbortController()
    controller.abort()
    const importer: ShopifyImporter = {
      upsertProduct: async () => { throw new Error('should not import') },
      upsertCustomer: async () => { throw new Error('unused') },
      upsertOrder: async () => { throw new Error('unused') },
      upsertLocation: async () => { throw new Error('unused') },
      upsertInventoryItem: async () => { throw new Error('unused') },
    }
    const adapter = createShopifyDataSyncAdapter({
      createClient: () => client([{ endCursor: null, hasNextPage: false }]),
      createImporter: async () => importer,
    })
    const batches = []
    for await (const batch of adapter.streamImport!({
      entityType: 'products',
      batchSize: 10,
      credentials: {},
      mapping: await adapter.getMapping({ entityType: 'products', scope }),
      scope,
      signal: controller.signal,
    })) {
      batches.push(batch)
    }
    expect(batches).toEqual([])
  })

  it.each(['locations', 'items'] as const)('checkpoints committed %s without importing the rest of the page after cancellation', async (phase) => {
    const controller = new AbortController()
    const mutate = jest.fn(async (_node: unknown, options?: { signal?: AbortSignal }) => {
      if (phase === 'items') expect(options?.signal).toBe(controller.signal)
      controller.abort()
      return { externalId: 'first', action: 'update' as const, data: {} }
    })
    const importer: ShopifyImporter = {
      upsertProduct: jest.fn(), upsertCustomer: jest.fn(), upsertOrder: jest.fn(),
      upsertLocation: (node) => mutate(node),
      upsertInventoryItem: async (node, options) => [await mutate(node, options)],
    }
    const adapter = createShopifyDataSyncAdapter({
      createClient: () => ({
        ...client([]),
        listLocations: async () => ({ nodes: [
          { id: 'first', name: 'First', isActive: true }, { id: 'second', name: 'Second', isActive: true },
        ], endCursor: 'next-page', hasNextPage: true }),
        listInventoryItems: async () => ({ nodes: [
          { id: 'first', variantId: 'variant', levels: [] }, { id: 'second', variantId: 'variant', levels: [] },
        ], endCursor: 'next-page', hasNextPage: true }),
      }),
      createImporter: async () => importer,
    })
    const phaseCursor = phase === 'locations' ? 'loc' : 'item'
    const batches = []
    for await (const batch of adapter.streamImport!({
      entityType: 'inventory', cursor: `${phaseCursor}:previous-page`, batchSize: 25, credentials: {}, scope,
      mapping: await adapter.getMapping({ entityType: 'inventory', scope }), signal: controller.signal,
    })) batches.push(batch)
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(batches).toHaveLength(1)
    expect(batches[0]).toMatchObject({
      items: [{ externalId: 'first', action: 'update' }], cursor: `${phaseCursor}:previous-page`,
      hasMore: true, writesCommitted: true,
    })
  })

  it('reports a failed connection check', async () => {
    const adapter = createShopifyDataSyncAdapter({
      createClient: () => ({
        shop: async () => { throw new Error('bad token') },
        listProducts: async () => { throw new Error('unused') },
        listCustomers: async () => { throw new Error('unused') },
        listOrders: async () => { throw new Error('unused') },
        listLocations: async () => { throw new Error('unused') },
        listInventoryItems: async () => { throw new Error('unused') },
      }),
    })
    await expect(adapter.validateConnection?.({
      entityType: 'customers',
      credentials: {},
      mapping: await adapter.getMapping({ entityType: 'customers', scope }),
      scope,
    })).resolves.toEqual({ ok: false, message: 'bad token' })
  })

  it('walks locations before inventory items and can resume on the item phase', async () => {
    const location: ShopifyLocationNode = { id: 'gid://shopify/Location/1', name: 'Dock', isActive: true }
    const item: ShopifyInventoryItemNode = {
      id: 'gid://shopify/InventoryItem/1',
      variantId: 'gid://shopify/ProductVariant/1',
      levels: [],
    }
    const seen: string[] = []
    let locationCursor: string | null = null
    let itemCursor: string | null = 'unset'
    const importer: ShopifyImporter = {
      upsertProduct: async () => { throw new Error('unused') },
      upsertCustomer: async () => { throw new Error('unused') },
      upsertOrder: async () => { throw new Error('unused') },
      upsertLocation: async (node) => {
        seen.push(node.id)
        return { externalId: node.id, action: 'create', data: {} }
      },
      upsertInventoryItem: async (node) => {
        seen.push(node.id)
        return [{ externalId: node.id, action: 'update', data: {} }]
      },
    }
    const adapter = createShopifyDataSyncAdapter({
      createClient: () => ({
        shop: async () => ({ name: 'Demo', currencyCode: 'USD' }),
        listProducts: async () => { throw new Error('unused') },
        listCustomers: async () => { throw new Error('unused') },
        listOrders: async () => { throw new Error('unused') },
        listLocations: async (cursor) => {
          locationCursor = cursor
          if (!cursor) return { nodes: [location], endCursor: 'loc-2', hasNextPage: true }
          return { nodes: [{ ...location, id: 'gid://shopify/Location/2' }], endCursor: null, hasNextPage: false }
        },
        listInventoryItems: async (cursor) => {
          itemCursor = cursor
          return { nodes: [item], endCursor: 'item-2', hasNextPage: false }
        },
      }),
      createImporter: async () => importer,
    })

    const batches = []
    for await (const batch of adapter.streamImport!({
      entityType: 'inventory',
      batchSize: 10,
      credentials: {},
      mapping: await adapter.getMapping({ entityType: 'inventory', scope }),
      scope,
    })) {
      batches.push(batch)
    }

    expect(seen).toEqual([
      'gid://shopify/Location/1',
      'gid://shopify/Location/2',
      'gid://shopify/InventoryItem/1',
    ])
    expect(batches.map((batch) => batch.cursor)).toEqual(['loc:loc-2', 'item:', 'item:item-2'])
    expect(batches.map((batch) => batch.hasMore)).toEqual([true, true, false])
    expect(locationCursor).toBe('loc-2')
    expect(itemCursor).toBeNull()

    const resumed: string[] = []
    const resumeAdapter = createShopifyDataSyncAdapter({
      createClient: () => ({
        shop: async () => ({ name: 'Demo', currencyCode: 'USD' }),
        listProducts: async () => { throw new Error('unused') },
        listCustomers: async () => { throw new Error('unused') },
        listOrders: async () => { throw new Error('unused') },
        listLocations: async () => { throw new Error('locations should not resume') },
        listInventoryItems: async (cursor) => {
          resumed.push(cursor ?? 'start')
          return { nodes: [item], endCursor: null, hasNextPage: false }
        },
      }),
      createImporter: async () => importer,
    })
    const resumedBatches = []
    for await (const batch of resumeAdapter.streamImport!({
      entityType: 'inventory',
      cursor: 'item:page-1',
      batchSize: 10,
      credentials: {},
      mapping: await adapter.getMapping({ entityType: 'inventory', scope }),
      scope,
    })) {
      resumedBatches.push(batch)
    }
    expect(resumed).toEqual(['page-1'])
    expect(resumedBatches).toHaveLength(1)
    expect(resumedBatches[0]?.hasMore).toBe(false)
  })
})

describe('Shopify inventory reconciliation scan', () => {
  const candidate = {
    shopifyInventoryItemId: 'gid://shopify/InventoryItem/1',
    shopifyLocationGid: 'gid://shopify/Location/1',
    warehouseId: 'warehouse', locationId: 'bin', catalogVariantId: 'variant',
  }
  const activeItem: ShopifyInventoryItemNode = {
    id: candidate.shopifyInventoryItemId,
    variantId: null,
    levels: [{ id: 'level', locationId: candidate.shopifyLocationGid, onHand: null }],
  }

  function setup(pages: (cursor: string | null) => Promise<Awaited<ReturnType<ShopifyClient['listInventoryItems']>>>) {
    const clear = jest.fn(async () => ({ externalId: 'level', action: 'update' as const, data: {} }))
    const adapter = createShopifyDataSyncAdapter({
      createClient: () => ({ ...client([]), listInventoryItems: pages }),
      createImporter: async () => ({
        upsertProduct: jest.fn(), upsertCustomer: jest.fn(), upsertOrder: jest.fn(), upsertLocation: jest.fn(),
        upsertInventoryItem: async () => [],
        listPreviouslyImportedInventory: async () => [candidate],
        clearMissingInventoryLevel: clear,
      }),
    })
    return { clear, adapter }
  }

  async function drain(adapter: ReturnType<typeof createShopifyDataSyncAdapter>, signal?: AbortSignal) {
    const batches = []
    for await (const batch of adapter.streamImport!({
      entityType: 'inventory', cursor: 'item:resume-page', batchSize: 25, credentials: {}, scope,
      mapping: await adapter.getMapping({ entityType: 'inventory', scope }), signal,
    })) batches.push(batch)
    return batches
  }

  beforeEach(() => jest.mocked(isModuleEnabled).mockReturnValue(true))

  it('clears an absent owned level only after the verification scan reaches its final page', async () => {
    const cursors: Array<string | null> = []
    const { adapter, clear } = setup(async (cursor) => {
      cursors.push(cursor)
      expect(clear).not.toHaveBeenCalled()
      return { nodes: [], endCursor: cursor === null ? 'verify-2' : null, hasNextPage: cursor === null }
    })
    const batches = await drain(adapter)
    expect(cursors).toEqual(['resume-page', null, 'verify-2'])
    expect(clear).toHaveBeenCalledWith(candidate)
    expect(batches.map((batch) => batch.hasMore)).toEqual([true, true, false])
  })

  it('restarts verification from the beginning after resume and preserves present levels even with missing quantities', async () => {
    const cursors: Array<string | null> = []
    const { adapter, clear } = setup(async (cursor) => {
      cursors.push(cursor)
      return { nodes: cursor === null ? [activeItem] : [], endCursor: null, hasNextPage: false }
    })
    await drain(adapter)
    expect(cursors).toEqual(['resume-page', null])
    expect(clear).not.toHaveBeenCalled()
  })

  it('does not clear stock when a verification page fails', async () => {
    const { adapter, clear } = setup(async (cursor) => {
      if (cursor === 'verify-2') throw new Error('source unavailable')
      return { nodes: [], endCursor: cursor === null ? 'verify-2' : null, hasNextPage: cursor === null }
    })
    await expect(drain(adapter)).rejects.toThrow('source unavailable')
    expect(clear).not.toHaveBeenCalled()
  })

  it('does not clear stock when cancelled during source verification', async () => {
    const controller = new AbortController()
    const { adapter, clear } = setup(async (cursor) => {
      if (cursor === null) controller.abort()
      return { nodes: [], endCursor: null, hasNextPage: false }
    })
    const batches = await drain(adapter, controller.signal)
    expect(clear).not.toHaveBeenCalled()
    expect(batches.every((batch) => batch.hasMore)).toBe(true)
  })
})
