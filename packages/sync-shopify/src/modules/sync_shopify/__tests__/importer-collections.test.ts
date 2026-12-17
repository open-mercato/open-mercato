import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CatalogProduct, CatalogProductCategory } from '@open-mercato/core/modules/catalog/data/entities'
import { createShopifyImporter } from '../lib/importer'
import type { ShopifyCollectionNode } from '../lib/types'

jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/catalog/data/entities', () => ({
  CatalogPriceKind: class CatalogPriceKind {},
  CatalogProduct: class CatalogProduct {},
  CatalogProductCategory: class CatalogProductCategory {},
  CatalogProductCategoryAssignment: class CatalogProductCategoryAssignment {},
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
const collection: ShopifyCollectionNode = {
  id: 'gid://shopify/Collection/1', title: 'Summer', handle: 'summer',
  descriptionHtml: '<p>Summer sale</p>', ruleBased: false,
  productIds: ['gid://shopify/Product/1'],
}

describe('Shopify collection importer', () => {
  let categoryId: string | null
  let categoryIds: string[]
  let execute: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    categoryId = null
    categoryIds = ['existing-category']
    execute = jest.fn(async (command: string, options: { input: Record<string, unknown> }) => {
      if (command === 'catalog.products.update') categoryIds = options.input.categoryIds as string[]
      return { result: { categoryId: 'category-1' } }
    })
    const em = {
      fork: () => em,
      find: jest.fn(async () => categoryIds.map((id) => ({ category: { id } }))),
    }
    const mapping = {
      lookupLocalId: jest.fn(async (_integration: string, entity: string, externalId: string) => (
        entity === 'catalog_product_category' ? categoryId : externalId === collection.productIds[0] ? 'product-1' : null
      )),
      storeExternalIdMapping: jest.fn(async () => { categoryId = 'category-1' }),
    }
    const container = {
      resolve(key: string) {
        if (key === 'em') return em
        if (key === 'externalIdMappingService') return mapping
        if (key === 'commandBus') return { execute }
        throw new Error(`[internal] Unexpected service ${key}`)
      },
    }
    jest.mocked(createRequestContainer).mockResolvedValue(container as never)
    jest.mocked(findOneWithDecryption).mockImplementation(async (_em, entity, filter) => {
      if (entity === CatalogProduct) return { id: 'product-1' } as never
      if (entity === CatalogProductCategory && categoryId && 'id' in filter) return { id: categoryId } as never
      return null as never
    })
  })

  it.each([false, true])('imports ruleBased=%s as a flat category and preserves existing categories', async (ruleBased) => {
    const importer = await createShopifyImporter(scope)
    expect((await importer.upsertCollection({ ...collection, ruleBased })).action).toBe('create')
    expect(execute).toHaveBeenCalledWith('catalog.categories.create', expect.objectContaining({
      input: { ...scope, name: 'Summer', slug: 'summer', description: 'Summer sale' },
    }))
    expect(categoryIds).toEqual(['existing-category', 'category-1'])
    expect(execute).toHaveBeenCalledWith('catalog.products.update', expect.objectContaining({
      input: { ...scope, id: 'product-1', categoryIds: ['existing-category', 'category-1'] },
    }))
  })

  it('leaves a product at the 100-category limit unchanged', async () => {
    categoryIds = Array.from({ length: 100 }, (_, index) => `category-${index + 2}`)
    const original = [...categoryIds]
    const importer = await createShopifyImporter(scope)
    const result = await importer.upsertCollection(collection)
    expect(result).toMatchObject({ action: 'create', data: { overflowProducts: 1, linkedProducts: 0 } })
    expect(categoryIds).toEqual(original)
    expect(execute.mock.calls.map(([command]) => command)).toEqual(['catalog.categories.create'])
  })

  it('skips products without an import mapping', async () => {
    const importer = await createShopifyImporter(scope)
    const result = await importer.upsertCollection({ ...collection, productIds: ['gid://shopify/Product/unknown'] })
    expect(result).toMatchObject({ action: 'create', data: { skippedProducts: 1, linkedProducts: 0 } })
    expect(execute.mock.calls.map(([command]) => command)).toEqual(['catalog.categories.create'])
  })

  it('updates the same category without duplicate assignments and retains departed members', async () => {
    const importer = await createShopifyImporter(scope)
    expect((await importer.upsertCollection(collection)).action).toBe('create')
    expect((await importer.upsertCollection(collection)).action).toBe('update')
    expect((await importer.upsertCollection({ ...collection, title: 'Renamed', productIds: [] })).action).toBe('update')
    expect(categoryIds).toEqual(['existing-category', 'category-1'])
    expect(execute.mock.calls.filter(([command]) => command === 'catalog.categories.create')).toHaveLength(1)
    expect(execute.mock.calls.filter(([command]) => command === 'catalog.products.update')).toHaveLength(1)
    expect(execute).toHaveBeenLastCalledWith('catalog.categories.update', expect.objectContaining({
      input: { ...scope, id: 'category-1', name: 'Renamed', slug: 'summer', description: 'Summer sale' },
    }))
  })
})
