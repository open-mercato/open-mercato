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
