/** @jest-environment node */

import { applyResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-runner'
import { registerResponseEnrichers } from '@open-mercato/shared/lib/crud/enricher-registry'
import { resetEnricherPresenceStateForTests } from '@open-mercato/shared/lib/crud/enricher-presence'
import { enrichers } from '../enrichers'

function createKyselyMock(rowsByTable: Record<string, Array<{ id: string; default_media_id: string | null }>>) {
  const queries: Array<{ table: string; wheres: Array<[string, string, unknown]> }> = []
  const db = {
    selectFrom: jest.fn((table: string) => {
      const record = { table, wheres: [] as Array<[string, string, unknown]> }
      queries.push(record)
      const builder = {
        select: jest.fn(() => builder),
        where: jest.fn((col: string, op: string, val: unknown) => {
          record.wheres.push([col, op, val])
          return builder
        }),
        execute: jest.fn(async () => rowsByTable[table] ?? []),
      }
      return builder
    }),
  }
  return { db, queries }
}

describe('sales.catalog-image enrichers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    resetEnricherPresenceStateForTests()
    registerResponseEnrichers([{ moduleId: 'sales', enrichers }])
  })

  afterAll(() => {
    registerResponseEnrichers([])
    resetEnricherPresenceStateForTests()
  })

  it('declares presenceGuard on catalog_products and catalog_product_variants for both line enrichers', () => {
    expect(enrichers).toHaveLength(2)
    for (const enricher of enrichers) {
      expect(enricher.presenceGuard).toEqual({
        tables: ['catalog_products', 'catalog_product_variants'],
      })
    }
  })

  it('short-circuits with 1 batched cold probe and 0 warm probes when catalog tables are empty', async () => {
    const store = new Map<string, unknown>()
    const cache = {
      get: jest.fn(async (key: string) => (store.has(key) ? store.get(key) : null)),
      set: jest.fn(async (key: string, value: unknown) => {
        store.set(key, value)
      }),
      delete: jest.fn(async (key: string) => {
        store.delete(key)
      }),
    }
    const execute = jest.fn(async () => [{ t_0: false, t_1: false }])
    const { db } = createKyselyMock({})
    const ctx = {
      organizationId: 'org-1',
      tenantId: 'tenant-1',
      userId: 'user-1',
      em: { getConnection: () => ({ execute }), getKysely: () => db },
      container: { resolve: (name: string) => (name === 'cache' ? cache : undefined) },
    }

    const cold = await applyResponseEnrichers(
      [{ id: 'line-1', product_id: 'prod-1', catalog_snapshot: {} }],
      'sales:sales_quote_line',
      ctx,
    )
    expect(cold.items).toEqual([{ id: 'line-1', product_id: 'prod-1', catalog_snapshot: {} }])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(db.selectFrom).not.toHaveBeenCalled()

    const warm = await applyResponseEnrichers(
      [{ id: 'line-2', product_id: 'prod-1', catalog_snapshot: {} }],
      'sales:sales_quote_line',
      ctx,
    )
    expect(warm.items).toEqual([{ id: 'line-2', product_id: 'prod-1', catalog_snapshot: {} }])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it('filters catalog media lookups by tenant_id alongside organization_id and guards empty sentinels', async () => {
    const { db, queries } = createKyselyMock({
      catalog_products: [{ id: 'prod-1', default_media_id: 'media-123' }],
      catalog_product_variants: [{ id: 'var-1', default_media_id: 'media-456' }],
    })
    const quoteLineEnricher = enrichers.find((entry) => entry.id === 'sales.catalog-image:sales:sales_quote_line')!

    const enriched = await quoteLineEnricher.enrichMany!(
      [{ id: 'line-1', product_id: 'prod-1', product_variant_id: 'var-1', catalog_snapshot: {} }],
      {
        organizationId: 'org-1',
        tenantId: 'tenant-1',
        userId: 'user-1',
        em: { getKysely: () => db },
        container: {},
      },
    )

    expect(queries).toHaveLength(2)
    for (const q of queries) {
      expect(q.wheres).toContainEqual(['organization_id', '=', 'org-1'])
      expect(q.wheres).toContainEqual(['tenant_id', '=', 'tenant-1'])
      expect(q.wheres).toContainEqual(['deleted_at', 'is', null])
    }
    expect((enriched[0].catalog_snapshot as any)?.product?.thumbnailUrl).toContain('media-123')
    expect((enriched[0].catalog_snapshot as any)?.variant?.thumbnailUrl).toContain('media-456')

    // Empty tenant/org sentinel must return unmodified without issuing Kysely queries.
    db.selectFrom.mockClear()
    const orgless = await quoteLineEnricher.enrichMany!(
      [{ id: 'line-2', product_id: 'prod-1', catalog_snapshot: {} }],
      {
        organizationId: 'org-1',
        tenantId: '',
        userId: 'user-1',
        em: { getKysely: () => db },
        container: {},
      },
    )
    expect(orgless).toEqual([{ id: 'line-2', product_id: 'prod-1', catalog_snapshot: {} }])
    expect(db.selectFrom).not.toHaveBeenCalled()
  })
})
