import { isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import type { DataMapping, DataSyncAdapter, ImportBatch, ImportItem, StreamImportInput, ValidationResult } from '@open-mercato/core/modules/data_sync/lib/adapter'
import { resolveTranslations } from '@open-mercato/shared/lib/i18n/server'
import { createShopifyClient, type ShopifyClient } from './client'
import { formatInventoryCursor, parseInventoryCursor } from './inventory'
import { createShopifyImporter, type ShopifyImporter } from './importer'
import {
  SHOPIFY_ENTITY_TYPES,
  SHOPIFY_PROVIDER_KEY,
  type ShopifyCustomerNode,
  type ShopifyEntityType,
  type ShopifyOrderNode,
  type ShopifyProductNode,
} from './types'

export type ShopifyAdapterDeps = {
  createClient?: (credentials: Record<string, unknown>) => ShopifyClient
  createImporter?: typeof createShopifyImporter
  shopCurrency?: (client: ShopifyClient) => Promise<string>
}

function assertEntityType(entityType: string): ShopifyEntityType {
  if ((SHOPIFY_ENTITY_TYPES as readonly string[]).includes(entityType)) return entityType as ShopifyEntityType
  throw new Error(`Unsupported Shopify entity type: ${entityType}`)
}

function staticMapping(entityType: ShopifyEntityType): DataMapping {
  if (entityType === 'products') {
    return {
      entityType,
      matchStrategy: 'externalId',
      fields: [
        { externalField: 'title', localField: 'title', mappingKind: 'core' },
        { externalField: 'descriptionHtml', localField: 'description', mappingKind: 'core' },
        { externalField: 'handle', localField: 'handle', mappingKind: 'core' },
        { externalField: 'variants.sku', localField: 'sku', mappingKind: 'core' },
        { externalField: 'variants.price', localField: 'unitPriceGross', mappingKind: 'core' },
      ],
    }
  }
  if (entityType === 'customers') {
    return {
      entityType,
      matchStrategy: 'externalId',
      fields: [
        { externalField: 'email', localField: 'primaryEmail', mappingKind: 'core' },
        { externalField: 'firstName', localField: 'firstName', mappingKind: 'core' },
        { externalField: 'lastName', localField: 'lastName', mappingKind: 'core' },
        { externalField: 'phone', localField: 'primaryPhone', mappingKind: 'core' },
      ],
    }
  }
  if (entityType === 'inventory') {
    return {
      entityType,
      matchStrategy: 'externalId',
      fields: [
        { externalField: 'location.name', localField: 'warehouseName', mappingKind: 'core' },
        { externalField: 'onHand', localField: 'quantityOnHand', mappingKind: 'core' },
      ],
    }
  }
  return {
    entityType,
    matchStrategy: 'externalId',
    fields: [
      { externalField: 'name', localField: 'externalReference', mappingKind: 'core' },
      { externalField: 'currencyCode', localField: 'currencyCode', mappingKind: 'core' },
      { externalField: 'lineItems', localField: 'lines', mappingKind: 'core' },
    ],
  }
}

async function importProducts(
  nodes: ShopifyProductNode[],
  importer: ShopifyImporter,
  currencyCode: string,
): Promise<ImportItem[]> {
  const items: ImportItem[] = []
  for (const node of nodes) items.push(await importer.upsertProduct(node, currencyCode))
  return items
}

async function importCustomers(
  nodes: ShopifyCustomerNode[],
  importer: ShopifyImporter,
): Promise<ImportItem[]> {
  const items: ImportItem[] = []
  for (const node of nodes) items.push(await importer.upsertCustomer(node))
  return items
}

async function importOrders(
  nodes: ShopifyOrderNode[],
  importer: ShopifyImporter,
): Promise<ImportItem[]> {
  const items: ImportItem[] = []
  for (const node of nodes) items.push(await importer.upsertOrder(node))
  return items
}

async function* streamInventory(
  input: StreamImportInput,
  client: ShopifyClient,
  importer: ShopifyImporter,
): AsyncIterable<ImportBatch> {
  let phase = parseInventoryCursor(input.cursor)
  let batchIndex = 0
  while (phase.phase === 'loc') {
    if (input.signal?.aborted) return
    const page = await client.listLocations(phase.after, input.batchSize)
    if (input.signal?.aborted) return
    const items: ImportItem[] = []
    for (const node of page.nodes) {
      if (input.signal?.aborted) break
      items.push(await importer.upsertLocation(node))
    }
    if (input.signal?.aborted) {
      if (items.length > 0) {
        yield {
          items, cursor: formatInventoryCursor('loc', phase.after), hasMore: true,
          processedCount: items.length, batchIndex, writesCommitted: true,
        }
      }
      return
    }
    if (page.hasNextPage) {
      yield {
        items,
        writesCommitted: true,
        cursor: formatInventoryCursor('loc', page.endCursor),
        hasMore: true,
        processedCount: page.nodes.length,
        batchIndex,
      }
      phase = { phase: 'loc', after: page.endCursor }
      batchIndex += 1
      continue
    }
    yield {
      items,
      writesCommitted: true,
      cursor: formatInventoryCursor('item', null),
      hasMore: true,
      processedCount: page.nodes.length,
      batchIndex,
    }
    phase = { phase: 'item', after: null }
    batchIndex += 1
  }

  while (true) {
    if (input.signal?.aborted) return
    const page = await client.listInventoryItems(phase.after, input.batchSize)
    if (input.signal?.aborted) return
    const items: ImportItem[] = []
    let processedCount = 0
    for (const node of page.nodes) {
      if (input.signal?.aborted) break
      items.push(...await importer.upsertInventoryItem(node, { signal: input.signal }))
      if (!input.signal?.aborted) processedCount += 1
    }
    if (input.signal?.aborted) {
      if (items.length > 0) {
        yield {
          items, cursor: formatInventoryCursor('item', phase.after), hasMore: true,
          processedCount, batchIndex, writesCommitted: true,
        }
      }
      return
    }
    yield {
      items,
      writesCommitted: true,
      cursor: formatInventoryCursor('item', page.endCursor),
      hasMore: page.hasNextPage || Boolean(importer.listPreviouslyImportedInventory),
      processedCount: page.nodes.length,
      batchIndex,
    }
    if (!page.hasNextPage) {
      yield* reconcileInventory(input, client, importer, formatInventoryCursor('item', page.endCursor), batchIndex + 1)
      return
    }
    phase = { phase: 'item', after: page.endCursor }
    batchIndex += 1
  }
}

async function* reconcileInventory(
  input: StreamImportInput,
  client: ShopifyClient,
  importer: ShopifyImporter,
  checkpoint: string,
  batchIndex: number,
): AsyncIterable<ImportBatch> {
  if (!importer.listPreviouslyImportedInventory || !importer.clearMissingInventoryLevel) return
  const candidates = await importer.listPreviouslyImportedInventory()
  if (input.signal?.aborted) return
  const remaining = new Map<string, typeof candidates>()
  const keyFor = (itemId: string, locationId: string) => `${itemId}:${locationId}`
  for (const candidate of candidates) {
    const key = keyFor(candidate.shopifyInventoryItemId, candidate.shopifyLocationGid)
    const buckets = remaining.get(key) ?? []
    buckets.push(candidate)
    remaining.set(key, buckets)
  }
  let after: string | null = null
  while (remaining.size > 0) {
    if (input.signal?.aborted) return
    const page = await client.listInventoryItems(after, input.batchSize)
    if (input.signal?.aborted) return
    for (const node of page.nodes) {
      for (const level of node.levels) remaining.delete(keyFor(node.id, level.locationId))
    }
    if (!page.hasNextPage) break
    after = page.endCursor
  }
  for (const buckets of remaining.values()) {
    for (const candidate of buckets) {
      if (input.signal?.aborted) return
      const item = await importer.clearMissingInventoryLevel(candidate)
      yield { items: [item], writesCommitted: true, cursor: checkpoint, hasMore: true, processedCount: 0, batchIndex }
      batchIndex += 1
    }
  }
  if (input.signal?.aborted) return
  yield { items: [], cursor: checkpoint, hasMore: false, processedCount: 0, batchIndex }
}

export function createShopifyDataSyncAdapter(deps: ShopifyAdapterDeps = {}): DataSyncAdapter {
  const createClient = deps.createClient ?? ((credentials) => createShopifyClient(credentials))
  const openImporter = deps.createImporter ?? createShopifyImporter
  const shopCurrency = deps.shopCurrency ?? (async (client: ShopifyClient) => (await client.shop()).currencyCode)

  return {
    providerKey: SHOPIFY_PROVIDER_KEY,
    direction: 'import',
    supportedEntities: [...SHOPIFY_ENTITY_TYPES],
    persistsSharedCursor: () => false,

    async getMapping(input) {
      return staticMapping(assertEntityType(input.entityType))
    },

    async validateConnection(input): Promise<ValidationResult> {
      const { translate } = await resolveTranslations()
      try {
        assertEntityType(input.entityType)
        const client = createClient(input.credentials)
        const shop = await client.shop()
        return {
          ok: true,
          message: translate('sync_shopify.health.connected', 'Connected to {shopName}', {
            shopName: shop.name,
          }),
          details: { currencyCode: shop.currencyCode },
        }
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error
            ? error.message
            : translate('sync_shopify.validation.failed', 'Shopify validation failed'),
        }
      }
    },

    async *streamImport(input): AsyncIterable<ImportBatch> {
      const entityType = assertEntityType(input.entityType)
      if (entityType === 'inventory' && !isModuleEnabled('wms')) {
        const { translate } = await resolveTranslations()
        throw new Error(translate('sync_shopify.inventory.wms_required'))
      }
      const client = createClient(input.credentials)
      const importer = await openImporter(input.scope, { runId: input.runId })
      if (entityType === 'inventory') {
        yield* streamInventory(input, client, importer)
        return
      }
      const currencyCode = entityType === 'products' ? await shopCurrency(client) : ''
      let cursor = input.cursor ?? null
      let batchIndex = 0
      while (true) {
        if (input.signal?.aborted) return
        let items: ImportItem[]
        let endCursor: string | null
        let hasNextPage: boolean
        let processedCount: number
        if (entityType === 'products') {
          const page = await client.listProducts(cursor, input.batchSize)
          if (input.signal?.aborted) return
          items = await importProducts(page.nodes, importer, currencyCode)
          endCursor = page.endCursor
          hasNextPage = page.hasNextPage
          processedCount = page.nodes.length
        } else if (entityType === 'customers') {
          const page = await client.listCustomers(cursor, input.batchSize)
          if (input.signal?.aborted) return
          items = await importCustomers(page.nodes, importer)
          endCursor = page.endCursor
          hasNextPage = page.hasNextPage
          processedCount = page.nodes.length
        } else {
          const page = await client.listOrders(cursor, input.batchSize)
          if (input.signal?.aborted) return
          items = await importOrders(page.nodes, importer)
          endCursor = page.endCursor
          hasNextPage = page.hasNextPage
          processedCount = page.nodes.length
        }
        if (input.signal?.aborted) return
        yield {
          items,
          cursor: endCursor ?? '',
          hasMore: hasNextPage,
          processedCount,
          batchIndex,
        }
        if (!hasNextPage) return
        cursor = endCursor
        batchIndex += 1
      }
    },
  }
}

export const shopifyDataSyncAdapter = createShopifyDataSyncAdapter()
