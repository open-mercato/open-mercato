const findWithDecryptionMock = jest.fn()
const countScopedRowsMock = jest.fn()
const countByColumnValuesMock = jest.fn()
const selectRowsByIdsMock = jest.fn()

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (...args: unknown[]) => findWithDecryptionMock(...args),
}))

jest.mock('@open-mercato/shared/lib/perfSeed', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/perfSeed')
  return {
    ...actual,
    countScopedRows: (...args: unknown[]) => countScopedRowsMock(...args),
    countByColumnValues: (...args: unknown[]) => countByColumnValuesMock(...args),
    selectRowsByIds: (...args: unknown[]) => selectRowsByIdsMock(...args),
  }
})

import type { EntityManager } from '@mikro-orm/postgresql'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import type { PerfSeedDb, TableSchemaInfo } from '@open-mercato/shared/lib/perfSeed'
import {
  CatalogOffer,
  CatalogProduct,
  CatalogProductPrice,
  CatalogProductVariant,
  CatalogService,
} from '@open-mercato/core/modules/catalog/data/entities'
import { buildProductBundle, buildServiceRow, ENCRYPTION_ENTITY_BY_TABLE } from '../generator'
import { emptyManifestCounts, MANIFEST_COUNT_KEYS, MANIFEST_TABLE_BY_KEY, type ManifestCounts, type SqlRow } from '../types'
import { compareCounts, sampleIndices, verifySeed } from '../verify'
import { buildTestContext } from './fixtures'

function toCamel(row: SqlRow): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) {
    const camel = key.replace(/_([a-z])/g, (_, char: string) => char.toUpperCase())
    out[camel] = value
  }
  return out
}

function buildVerifyFixture(productCount = 10, serviceCount = 2) {
  const ctx = buildTestContext({ productCount, serviceCount })
  const bundles = sampleIndices(productCount, 100).map((index) => buildProductBundle(ctx, index))
  const productRows = bundles.flatMap((bundle) => bundle.rows.catalog_products)
  const variantRows = bundles.flatMap((bundle) => bundle.rows.catalog_product_variants.slice(0, 1))
  const offerRows = bundles.flatMap((bundle) => bundle.rows.catalog_product_offers.slice(0, 1))
  const priceRows = bundles.flatMap((bundle) => bundle.rows.catalog_product_variant_prices.slice(0, 1))
  const serviceRows = sampleIndices(serviceCount, 50).map((index) => buildServiceRow(ctx, index))

  const expected: ManifestCounts = {
    ...emptyManifestCounts(),
    products: productCount,
    services: serviceCount,
    categories: ctx.refs.categories.length,
    tags: ctx.refs.tags.length,
    optionSchemas: ctx.refs.optionSchemas.length,
  }
  const baseline = emptyManifestCounts()

  const encryptedFieldMap: Record<string, string[]> = {
    [ENCRYPTION_ENTITY_BY_TABLE.catalog_products]: ['title', 'description'],
    [ENCRYPTION_ENTITY_BY_TABLE.catalog_services]: ['title'],
  }

  const rawByTable: Record<string, SqlRow[]> = {
    catalog_products: productRows.map((row) => ({
      ...row,
      title: `enc:${String(row.title)}`,
      description: `enc:${String(row.description)}`,
    })),
    catalog_services: serviceRows.map((row) => ({
      ...row,
      title: `enc:${String(row.title)}`,
    })),
  }

  return {
    ctx,
    productRows,
    variantRows,
    offerRows,
    priceRows,
    serviceRows,
    expected,
    baseline,
    encryptedFieldMap,
    rawByTable,
  }
}

describe('catalog perf seed verification', () => {
  const prevEnc = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.TENANT_DATA_ENCRYPTION = 'true'
  })

  afterAll(() => {
    if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEnc
  })

  it('samples evenly and compares all manifest count keys against baseline', () => {
    expect(sampleIndices(5, 100)).toEqual([0, 1, 2, 3, 4])
    expect(sampleIndices(1000, 10)).toHaveLength(10)
    const expected = { ...emptyManifestCounts(), products: 100, categories: 136, tags: 50, optionSchemas: 10 }
    const baseline = { ...emptyManifestCounts(), products: 5 }
    const current = { ...emptyManifestCounts(), products: 105 }
    const diffs = compareCounts(expected, baseline, current, { categories: 136, tags: 50, optionSchemas: 10, priceKinds: 6 })
    expect(diffs).toHaveLength(MANIFEST_COUNT_KEYS.length)
    expect(diffs.every((entry) => entry.actual === entry.expected)).toBe(true)
  })

  it('passes when counts, decrypted rows, and ciphertext at rest all match', async () => {
    const fix = buildVerifyFixture()
    const em = { marker: 'verify-em' } as unknown as EntityManager
    const db = {} as unknown as PerfSeedDb
    const schema: TableSchemaInfo = {
      columns: new Map(),
      jsonbColumns: new Map(),
      softDeleteTables: new Set(['catalog_products']),
    }
    const getEncryptedFieldNames = jest.fn(async (entityId: string) => fix.encryptedFieldMap[entityId] ?? [])
    const service = {
      isEnabled: () => true,
      getEncryptedFieldNames,
    } as unknown as TenantDataEncryptionService

    countScopedRowsMock.mockImplementation(async (_db: unknown, table: string) => {
      const entry = Object.entries(MANIFEST_TABLE_BY_KEY).find(([, t]) => t === table)
      return entry ? fix.expected[entry[0] as keyof ManifestCounts] : 0
    })
    countByColumnValuesMock.mockImplementation(async (_db: unknown, table: string) => {
      if (table === 'catalog_product_categories') return fix.ctx.refs.categories.length
      if (table === 'catalog_product_tags') return fix.ctx.refs.tags.length
      if (table === 'catalog_product_option_schemas') return fix.ctx.refs.optionSchemas.length
      if (table === 'catalog_price_kinds') return fix.ctx.profile.priceKinds.length
      return 0
    })
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entityClass: unknown) => {
      if (entityClass === CatalogProduct) return fix.productRows.map(toCamel)
      if (entityClass === CatalogProductVariant) return fix.variantRows.map(toCamel)
      if (entityClass === CatalogOffer) return fix.offerRows.map(toCamel)
      if (entityClass === CatalogProductPrice) return fix.priceRows.map(toCamel)
      if (entityClass === CatalogService) return fix.serviceRows.map(toCamel)
      return []
    })
    selectRowsByIdsMock.mockImplementation(async (_db: unknown, table: string) => fix.rawByTable[table] ?? [])

    const result = await verifySeed({
      ctx: fix.ctx,
      db,
      em,
      service,
      expected: fix.expected,
      baseline: fix.baseline,
      schema,
    })

    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    expect(result.checked.counts).toBe(MANIFEST_COUNT_KEYS.length + 1)
    expect(countByColumnValuesMock).toHaveBeenCalledWith(
      db,
      'catalog_price_kinds',
      'code',
      fix.ctx.scope,
      expect.any(Array),
      { schema, scopeMode: 'tenant' },
    )
    expect(selectRowsByIdsMock).toHaveBeenCalledWith(db, 'catalog_products', fix.ctx.scope, expect.any(Array), { schema })
  })

  it('detects plaintext stored at rest and count mismatches, and fails closed when encryption service is null', async () => {
    const fix = buildVerifyFixture()
    const em = { marker: 'verify-em' } as unknown as EntityManager
    const db = {} as unknown as PerfSeedDb
    const service = {
      isEnabled: () => false,
      getEncryptedFieldNames: jest.fn(async (entityId: string) => fix.encryptedFieldMap[entityId] ?? []),
    } as unknown as TenantDataEncryptionService

    countScopedRowsMock.mockImplementation(async (_db: unknown, table: string) => {
      if (table === 'catalog_products') return fix.expected.products - 1
      const entry = Object.entries(MANIFEST_TABLE_BY_KEY).find(([, t]) => t === table)
      return entry ? fix.expected[entry[0] as keyof ManifestCounts] : 0
    })
    countByColumnValuesMock.mockImplementation(async (_db: unknown, table: string) => {
      if (table === 'catalog_product_categories') return fix.ctx.refs.categories.length
      if (table === 'catalog_product_tags') return fix.ctx.refs.tags.length
      if (table === 'catalog_product_option_schemas') return fix.ctx.refs.optionSchemas.length
      if (table === 'catalog_price_kinds') return fix.ctx.profile.priceKinds.length
      return 0
    })
    findWithDecryptionMock.mockImplementation(async (_em: unknown, entityClass: unknown) => {
      if (entityClass === CatalogProduct) return fix.productRows.map(toCamel)
      if (entityClass === CatalogProductVariant) return fix.variantRows.map(toCamel)
      if (entityClass === CatalogOffer) return fix.offerRows.map(toCamel)
      if (entityClass === CatalogProductPrice) return fix.priceRows.map(toCamel)
      if (entityClass === CatalogService) return fix.serviceRows.map(toCamel)
      return []
    })
    selectRowsByIdsMock.mockImplementation(async (_db: unknown, table: string) => {
      if (table === 'catalog_products') return fix.productRows
      return fix.rawByTable[table] ?? []
    })

    const plaintextResult = await verifySeed({
      ctx: fix.ctx,
      db,
      em,
      service,
      expected: fix.expected,
      baseline: fix.baseline,
    })
    expect(plaintextResult.ok).toBe(false)
    expect(plaintextResult.failures.some((line) => line.includes('count products (catalog_products): expected 10, found 9'))).toBe(true)
    expect(plaintextResult.failures.some((line) => line.includes('catalog_products.title: stored as plaintext'))).toBe(true)

    const missingServiceResult = await verifySeed({
      ctx: fix.ctx,
      db,
      em,
      service: null,
      expected: fix.expected,
      baseline: fix.baseline,
    })
    expect(missingServiceResult.ok).toBe(false)
    expect(missingServiceResult.failures.some((line) => line.includes('TenantDataEncryptionService is unavailable'))).toBe(true)
  })
})
