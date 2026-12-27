import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  CatalogPriceKind, CatalogProduct, CatalogProductPrice, CatalogProductVariant,
} from '@open-mercato/core/modules/catalog/data/entities'
import { createShopifyImporter } from '../lib/importer'
import type { ShopifyProductNode } from '../lib/types'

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
jest.mock('@open-mercato/core/modules/customers/data/entities', () => ({}))
jest.mock('@open-mercato/core/modules/sales/data/entities', () => ({}))
jest.mock('@open-mercato/core/modules/dictionaries/data/entities', () => ({}))

const scope = { tenantId: 'tenant', organizationId: 'org' }
const product: ShopifyProductNode = {
  id: 'gid://shopify/Product/123', title: 'Beans', handle: 'beans', descriptionHtml: null,
  status: 'ACTIVE', vendor: null, productType: null, tags: [],
  variants: [{
    id: 'gid://shopify/ProductVariant/456', sku: null, title: 'Default', barcode: null,
    price: '9.99', compareAtPrice: null, selectedOptions: [],
  }],
}

type Row = Record<string, unknown>
const unrestricted = {
  variant: 'variant', priceKind: 'kind', currencyCode: 'EUR', minQuantity: 1, maxQuantity: null,
  offer: null, channelId: null, userId: null, userGroupId: null, customerId: null,
  customerGroupId: null, startsAt: null, endsAt: null,
}

function catalog() {
  const mappings = new Map<string, string>()
  const rows = new Map<unknown, Row[]>([
    [CatalogProduct, []], [CatalogProductVariant, []], [CatalogProductPrice, []],
  ])
  const prices = rows.get(CatalogProductPrice)!
  const select = (_em: unknown, entity: unknown, where: Row) => {
    if (entity === CatalogPriceKind) return [{ id: 'kind', code: 'regular' }]
    expect(where).toMatchObject(scope)
    return rows.get(entity)!.filter((row) => Object.entries(where).every(([key, value]) => {
      if (key === 'metadata') return expect.objectContaining((value as { $contains: Row }).$contains).asymmetricMatch(row.metadata)
      return row[key] === value
    }))
  }
  jest.mocked(findWithDecryption).mockImplementation(async (...args) => select(args[0], args[1], args[2] as Row) as never)
  jest.mocked(findOneWithDecryption).mockImplementation(async (...args) => select(args[0], args[1], args[2] as Row)[0] as never)
  const execute = jest.fn(async (command: string, { input }: { input: Row }) => {
    if (command === 'catalog.products.create') {
      rows.get(CatalogProduct)!.push({ ...input, id: 'product', deletedAt: null })
      return { result: { productId: 'product' } }
    }
    if (command === 'catalog.variants.create') {
      rows.get(CatalogProductVariant)!.push({ ...input, id: 'variant', product: input.productId, deletedAt: null })
      return { result: { variantId: 'variant' } }
    }
    if (command === 'catalog.prices.create') {
      prices.push({ ...scope, ...unrestricted, id: 'base', unitPriceGross: input.unitPriceGross })
    }
    if (command === 'catalog.prices.update') {
      Object.assign(prices.find((row) => row.id === input.id)!, input)
    }
    return { result: {} }
  })
  const store = jest.fn(async (_provider, _entity, localId, externalId) => { mappings.set(externalId, localId) })
  const container = {
    resolve(key: string) {
      if (key === 'em') return { fork: () => ({}) }
      if (key === 'commandBus') return { execute }
      if (key === 'externalIdMappingService') return {
        lookupLocalId: async (_provider: string, _entity: string, externalId: string) => mappings.get(externalId),
        storeExternalIdMapping: store,
      }
      throw new Error(`[internal] Unexpected service ${key}`)
    },
  }
  jest.mocked(createRequestContainer).mockResolvedValue(container as never)
  return { prices, store, execute, mappings }
}

describe('Shopify product recovery', () => {
  it.each([{ minQuantity: 10 }, { customerId: 'customer' }, { offer: 'offer' }, { endsAt: new Date() }])(
    'preserves a restricted price %j while creating and reusing a base price', async (restriction) => {
      const { prices } = catalog()
      const original = { ...scope, ...unrestricted, ...restriction, id: 'local', unitPriceGross: 12 }
      prices.push({ ...original })
      const importer = await createShopifyImporter(scope)
      expect((await importer.upsertProduct(product, 'EUR')).action).toBe('create')
      expect((await importer.upsertProduct(product, 'EUR')).action).toBe('update')
      expect(prices).toEqual([original, expect.objectContaining({ id: 'base', unitPriceGross: 9.99 })])
    },
  )

  it('refuses to choose between multiple matching base prices', async () => {
    const { prices, execute } = catalog()
    prices.push({ ...scope, ...unrestricted, id: 'base1' }, { ...scope, ...unrestricted, id: 'base2' })
    const importer = await createShopifyImporter(scope)
    expect((await importer.upsertProduct(product, 'EUR')).action).toBe('failed')
    expect(execute.mock.calls.some(([id]) => id.startsWith('catalog.prices.'))).toBe(false)
  })

  describe.each([null, 'BEANS'])('with SKU %s', (sku) => {
    it.each(['parent', 'variant', 'price'])('restores a single product after interruption at %s', async (stage) => {
      const { execute, store, prices, mappings } = catalog()
      const source = { ...product, variants: [{ ...product.variants[0], sku }] }
      if (stage === 'variant') store.mockImplementationOnce(async (_provider, _entity, localId, externalId) => {
        mappings.set(externalId, localId)
      })
      if (stage === 'price') {
        const commit = execute.getMockImplementation()!
        execute.mockImplementationOnce(commit).mockImplementationOnce(commit).mockRejectedValueOnce(new Error('price'))
      } else {
        store.mockRejectedValueOnce(new Error('mapping'))
      }
      const importer = await createShopifyImporter(scope)
      expect((await importer.upsertProduct(source, 'EUR')).action).toBe('failed')
      const resumed = await createShopifyImporter(scope)
      expect((await resumed.upsertProduct(source, 'EUR')).action).toBe('update')
      expect(execute.mock.calls.filter(([id]) => id === 'catalog.products.create')).toHaveLength(1)
      expect(execute.mock.calls.filter(([id]) => id === 'catalog.variants.create')).toHaveLength(1)
      expect(execute).toHaveBeenCalledWith('catalog.variants.create', expect.objectContaining({
        input: expect.objectContaining({ productId: 'product' }),
      }))
      expect(mappings.get(product.id)).toBe('product')
      expect(mappings.get(product.variants[0].id)).toBe('variant')
      expect(prices).toHaveLength(1)
    })
  })

  it('cancels after the parent and resumes without creating another', async () => {
    const { execute } = catalog()
    const controller = new AbortController()
    const commit = execute.getMockImplementation()!
    execute.mockImplementationOnce(async (...args) => {
      const result = await commit(...args)
      controller.abort()
      return result
    })
    const importer = await createShopifyImporter(scope, controller.signal)
    await importer.upsertProduct(product, 'EUR')
    expect(execute).toHaveBeenCalledTimes(1)
    const resumed = await createShopifyImporter(scope)
    expect((await resumed.upsertProduct(product, 'EUR')).action).toBe('update')
  })
})
