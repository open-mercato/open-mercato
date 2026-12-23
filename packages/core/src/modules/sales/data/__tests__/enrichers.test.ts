/** @jest-environment node */

jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/telemetry/runtime')
  return {
    ...actual,
    reportTelemetryError: jest.fn(),
  }
})

import { CacheService } from '@open-mercato/cache'
import type { EnricherContext } from '@open-mercato/shared/lib/crud/response-enricher'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import { enrichers } from '../enrichers'

const reportTelemetryErrorMock = jest.mocked(reportTelemetryError)

const quoteLineEnricher = enrichers.find((e) => e.id === 'sales.catalog-image:sales:sales_quote_line')!
const orderLineEnricher = enrichers.find((e) => e.id === 'sales.catalog-image:sales:sales_order_line')!

type CatalogTable = 'catalog_products' | 'catalog_product_variants'

type RecordedQuery = {
  table: CatalogTable
  kind: 'existence' | 'media'
  wheres: Array<[string, string, unknown]>
}

function createCache() {
  const store = new Map<string, unknown>()
  return {
    store,
    get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
    set: jest.fn(async (key: string, value: unknown) => {
      store.set(key, value)
    }),
  }
}

function createMockDb(options: {
  hasTableData?: Partial<Record<CatalogTable, boolean | (() => boolean)>>
  mediaRows?: Partial<Record<CatalogTable, Array<{ id: string; default_media_id: string | null }>>>
  existenceError?: Partial<Record<CatalogTable, Error>>
}) {
  const queries: RecordedQuery[] = []

  const db = {
    selectFrom: jest.fn((table: CatalogTable) => {
      const wheres: Array<[string, string, unknown]> = []
      let isLimitOne = false
      const builder = {
        select: jest.fn(() => builder),
        where: jest.fn((col: string, op: string, val: unknown) => {
          wheres.push([col, op, val])
          return builder
        }),
        limit: jest.fn((n: number) => {
          if (n === 1) isLimitOne = true
          return builder
        }),
        execute: jest.fn(async () => {
          if (isLimitOne) {
            queries.push({ table, kind: 'existence', wheres })
            const err = options.existenceError?.[table]
            if (err) throw err
            const flag = options.hasTableData?.[table] ?? true
            const present = typeof flag === 'function' ? flag() : flag
            return present ? [{ id: 'row-1' }] : []
          }
          queries.push({ table, kind: 'media', wheres })
          return options.mediaRows?.[table] ?? []
        }),
      }
      return builder
    }),
  }

  return { db, queries }
}

function createContext(
  db: ReturnType<typeof createMockDb>['db'],
  cache: { get: unknown; set: unknown } | null,
  overrides: Partial<EnricherContext> = {},
): EnricherContext {
  return {
    organizationId: 'org-1',
    tenantId: 'tenant-1',
    userId: 'user-1',
    em: { getKysely: () => db },
    container: {
      resolve: (name: string) => {
        if (name === 'cache' && cache) return cache
        throw new Error(`Unexpected resolve: ${name}`)
      },
    },
    ...overrides,
  }
}

describe('sales.catalog-image response enrichers', () => {
  beforeEach(() => {
    reportTelemetryErrorMock.mockReset()
  })

  it('registers enrichers for both sales_quote_line and sales_order_line', () => {
    expect(quoteLineEnricher).toBeDefined()
    expect(orderLineEnricher).toBeDefined()
  })

  it('short-circuits without running media fetches when both catalog tables are empty and caches false per table', async () => {
    const cache = createCache()
    const { db, queries } = createMockDb({
      hasTableData: { catalog_products: false, catalog_product_variants: false },
    })
    const ctx = createContext(db, cache)
    const records = [
      {
        id: 'line-1',
        product_id: 'prod-1',
        product_variant_id: 'var-1',
        catalog_snapshot: { product: { thumbnailUrl: '/old.png' } },
      },
    ]

    const first = await orderLineEnricher.enrichMany!(records, ctx)

    expect(first).toBe(records)
    expect(queries.filter((q) => q.kind === 'existence')).toHaveLength(2)
    expect(queries.filter((q) => q.kind === 'media')).toHaveLength(0)
    expect(cache.set).toHaveBeenCalledWith(
      'sales:catalog-image:has-data:catalog_products:tenant-1:org-1',
      false,
      { ttl: 30_000, tags: ['tenant:tenant-1', 'organization:org-1'] },
    )
    expect(cache.set).toHaveBeenCalledWith(
      'sales:catalog-image:has-data:catalog_product_variants:tenant-1:org-1',
      false,
      { ttl: 30_000, tags: ['tenant:tenant-1', 'organization:org-1'] },
    )

    // Repeat call on quote line enricher hits cached `false` for both tables and runs 0 DB queries
    const second = await quoteLineEnricher.enrichOne(records[0], ctx)
    expect(second).toBe(records[0])
    expect(queries).toHaveLength(2)
  })

  it('guards catalog_products and catalog_product_variants independently', async () => {
    const cache = createCache()
    const { db, queries } = createMockDb({
      hasTableData: { catalog_products: true, catalog_product_variants: false },
      mediaRows: {
        catalog_products: [{ id: 'prod-1', default_media_id: 'media-123' }],
      },
    })
    const ctx = createContext(db, cache)

    const result = await quoteLineEnricher.enrichMany!(
      [
        {
          id: 'line-1',
          product_id: 'prod-1',
          product_variant_id: 'var-1',
          catalog_snapshot: {
            product: { thumbnailUrl: '/stale.png' },
            variant: { thumbnailUrl: '/keep-variant.png' },
          },
        },
      ],
      ctx,
    )

    expect(result[0]).toEqual({
      id: 'line-1',
      product_id: 'prod-1',
      product_variant_id: 'var-1',
      catalog_snapshot: {
        product: { thumbnailUrl: '/api/attachments/image/media-123' },
        variant: { thumbnailUrl: '/keep-variant.png' },
      },
    })
    const mediaQueries = queries.filter((q) => q.kind === 'media')
    expect(mediaQueries).toHaveLength(1)
    expect(mediaQueries[0].table).toBe('catalog_products')
  })

  it('passes through for non-empty scopes and reuses cached positive existence checks', async () => {
    const cache = createCache()
    const { db, queries } = createMockDb({
      hasTableData: { catalog_products: true, catalog_product_variants: true },
      mediaRows: {
        catalog_products: [{ id: 'prod-1', default_media_id: 'media-p' }],
        catalog_product_variants: [{ id: 'var-1', default_media_id: 'media-v' }],
      },
    })
    const ctx = createContext(db, cache)
    const record = { id: 'line-1', product_id: 'prod-1', product_variant_id: 'var-1' }

    const first = await orderLineEnricher.enrichOne(record, ctx)
    expect(first).toEqual({
      id: 'line-1',
      product_id: 'prod-1',
      product_variant_id: 'var-1',
      catalog_snapshot: {
        product: { thumbnailUrl: '/api/attachments/image/media-p' },
        variant: { thumbnailUrl: '/api/attachments/image/media-v' },
      },
    })
    expect(queries.filter((q) => q.kind === 'existence')).toHaveLength(2)
    expect(queries.filter((q) => q.kind === 'media')).toHaveLength(2)

    await orderLineEnricher.enrichOne(record, ctx)
    expect(queries.filter((q) => q.kind === 'existence')).toHaveLength(2)
    expect(queries.filter((q) => q.kind === 'media')).toHaveLength(4)
  })

  it('resumes enrichment after the 30 s TTL expires in CacheService', async () => {
    const cache = new CacheService({ strategy: 'memory' })
    let hasProducts = false
    const nowSpy = jest.spyOn(Date, 'now')
    const start = 1_700_000_000_000
    nowSpy.mockReturnValue(start)

    try {
      const { db, queries } = createMockDb({
        hasTableData: { catalog_products: () => hasProducts },
        mediaRows: {
          catalog_products: [{ id: 'prod-1', default_media_id: 'media-new' }],
        },
      })
      const ctx = createContext(db, cache)
      const record = { id: 'line-1', product_id: 'prod-1' }

      const empty = await orderLineEnricher.enrichOne(record, ctx)
      expect(empty).toBe(record)
      expect(queries.filter((q) => q.kind === 'media')).toHaveLength(0)

      hasProducts = true
      nowSpy.mockReturnValue(start + 30_001)

      const populated = await orderLineEnricher.enrichOne(record, ctx)
      expect(populated).toEqual({
        id: 'line-1',
        product_id: 'prod-1',
        catalog_snapshot: { product: { thumbnailUrl: '/api/attachments/image/media-new' } },
      })
      expect(queries.filter((q) => q.kind === 'existence')).toHaveLength(2)
      expect(queries.filter((q) => q.kind === 'media')).toHaveLength(1)
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('fails open when cache is unavailable', async () => {
    const { db, queries } = createMockDb({
      hasTableData: { catalog_products: false },
      mediaRows: { catalog_products: [{ id: 'prod-1', default_media_id: 'media-1' }] },
    })
    const ctx = createContext(db, null)

    const result = await orderLineEnricher.enrichOne({ id: 'line-1', product_id: 'prod-1' }, ctx)

    expect(queries.filter((q) => q.kind === 'existence')).toHaveLength(0)
    expect(queries.filter((q) => q.kind === 'media')).toHaveLength(1)
    expect(result).toEqual({
      id: 'line-1',
      product_id: 'prod-1',
      catalog_snapshot: { product: { thumbnailUrl: '/api/attachments/image/media-1' } },
    })
  })

  it('fails open and reports telemetry error when cache.get throws', async () => {
    const cacheError = new Error('redis down')
    const { db, queries } = createMockDb({
      hasTableData: { catalog_products: false },
      mediaRows: { catalog_products: [{ id: 'prod-1', default_media_id: 'media-1' }] },
    })
    const ctx = createContext(db, {
      get: jest.fn().mockRejectedValue(cacheError),
      set: jest.fn(),
    })

    const result = await orderLineEnricher.enrichOne({ id: 'line-1', product_id: 'prod-1' }, ctx)

    expect(queries.filter((q) => q.kind === 'existence')).toHaveLength(0)
    expect(queries.filter((q) => q.kind === 'media')).toHaveLength(1)
    expect(result).toMatchObject({
      catalog_snapshot: { product: { thumbnailUrl: '/api/attachments/image/media-1' } },
    })
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(cacheError, {
      module: 'sales',
      code: 'sales.catalog_image_existence_cache_failed',
      attributes: { operation: 'get', table: 'catalog_products' },
    })
  })

  it('returns live result and reports telemetry error when cache.set throws', async () => {
    const cacheError = new Error('redis write failed')
    const { db, queries } = createMockDb({
      hasTableData: { catalog_products: false },
    })
    const ctx = createContext(db, {
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockRejectedValue(cacheError),
    })
    const record = { id: 'line-1', product_id: 'prod-1' }

    const result = await orderLineEnricher.enrichOne(record, ctx)

    expect(queries.filter((q) => q.kind === 'existence')).toHaveLength(1)
    expect(queries.filter((q) => q.kind === 'media')).toHaveLength(0)
    expect(result).toBe(record)
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(cacheError, {
      module: 'sales',
      code: 'sales.catalog_image_existence_cache_failed',
      attributes: { operation: 'set', table: 'catalog_products' },
    })
  })

  it('fails open and reports telemetry error when the existence query throws', async () => {
    const sqlError = new Error('db error')
    const cache = createCache()
    const { db, queries } = createMockDb({
      existenceError: { catalog_products: sqlError },
      mediaRows: { catalog_products: [{ id: 'prod-1', default_media_id: 'media-1' }] },
    })
    const ctx = createContext(db, cache)

    const result = await orderLineEnricher.enrichOne({ id: 'line-1', product_id: 'prod-1' }, ctx)

    expect(cache.set).not.toHaveBeenCalled()
    expect(queries.filter((q) => q.kind === 'media')).toHaveLength(1)
    expect(result).toMatchObject({
      catalog_snapshot: { product: { thumbnailUrl: '/api/attachments/image/media-1' } },
    })
    expect(reportTelemetryErrorMock).toHaveBeenCalledWith(sqlError, {
      module: 'sales',
      code: 'sales.catalog_image_existence_query_failed',
      attributes: { table: 'catalog_products' },
    })
  })
})
