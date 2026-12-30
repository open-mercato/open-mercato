import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { PerfSeedDatabase } from '@open-mercato/shared/lib/perfSeed'
import { checkLinkedSecondaryCollisions, loadWmsLinkedPools } from '../links'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

function createLinksKysely(responses: Array<{ rows: unknown[] }>) {
  const queries: string[] = []
  let idx = 0
  const db = new Kysely<PerfSeedDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () =>
        new (class extends DummyDriver {
          override async acquireConnection() {
            return {
              executeQuery: async <R>(compiled: { sql: string }) => {
                queries.push(compiled.sql)
                const res = responses[idx] ?? { rows: [] }
                idx += 1
                return res as { rows: R[] }
              },
              streamQuery: async function* () {
                return
              },
            }
          }
        })(),
      createIntrospector: (inner) => new PostgresIntrospector(inner),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('wms perfSeed links (--link-existing)', () => {
  it('loads upstream catalog/sales/customers (without suite) files, re-reads scoped DB rows, and derives fallback SKUs', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wms-perf-links-'))
    try {
      const p1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
      const v1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
      const v2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
      const o1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
      const c1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1'

      const catPath = path.join(dir, 'catalog.json')
      const salesPath = path.join(dir, 'sales.json')
      const custPath = path.join(dir, 'customers.json')

      await writeFile(
        catPath,
        JSON.stringify({
          version: 1,
          suite: 'catalog',
          tenantId: SCOPE.tenantId,
          organizationId: SCOPE.organizationId,
          variants: { ids: [v1], byProduct: { [p1]: [v2] } },
        }),
      )
      await writeFile(
        salesPath,
        JSON.stringify({
          version: 1,
          suite: 'sales',
          tenantId: SCOPE.tenantId,
          organizationId: SCOPE.organizationId,
          orders: { light: [o1], numbers: ['SO-PERF-000001'] },
        }),
      )
      // Deliberately omit `suite` to match customers perfSeed catalog.json
      await writeFile(
        custPath,
        JSON.stringify({
          version: 1,
          tenantId: SCOPE.tenantId,
          organizationId: SCOPE.organizationId,
          companies: { light: [c1] },
          people: { light: [] },
        }),
      )

      const { db } = createLinksKysely([
        {
          rows: [
            { id: v1, product_id: p1, sku: 'REAL-SKU-1' },
            { id: v2, product_id: p1, sku: null }, // triggers deterministic fallback SKU
          ],
        },
        { rows: [{ id: o1, status: 'confirmed' }] },
        { rows: [{ id: c1 }] },
      ])

      const result = await loadWmsLinkedPools({
        db,
        scope: SCOPE,
        catalogCatalogPath: catPath,
        salesCatalogPath: salesPath,
        customersCatalogPath: custPath,
      })

      expect(result.ok).toBe(true)
      if (!result.ok) return
      expect(result.linkedPools.variants).toEqual([
        { productId: p1, variantId: v1, sku: 'REAL-SKU-1' },
        { productId: p1, variantId: v2, sku: 'SKU-bbbbbbbb' },
      ])
      expect(result.linkedPools.orders).toEqual([{ orderId: o1, status: 'confirmed' }])
      expect(result.linkedPools.vendors).toEqual([c1])
      expect(result.linkedPools.pools.map((p) => p.key)).toEqual([
        'catalog_variants',
        'sales_orders',
        'customer_entities',
      ])
      expect(result.linkedPools.pools.every((p) => p.catalogPath === undefined)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses empty variants or empty orders in scope and rejects scope mismatch in upstream catalog', async () => {
    const emptyVariantsDb = createLinksKysely([{ rows: [] }])
    const res1 = await loadWmsLinkedPools({
      db: emptyVariantsDb.db,
      scope: SCOPE,
      catalogCatalogPath: null,
      salesCatalogPath: null,
      customersCatalogPath: null,
    })
    expect(res1.ok).toBe(false)
    if (!res1.ok) expect(res1.message).toContain('catalog_product_variants')

    const emptyOrdersDb = createLinksKysely([
      { rows: [{ id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1', product_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1', sku: 'S1' }] },
      { rows: [] },
    ])
    const res2 = await loadWmsLinkedPools({
      db: emptyOrdersDb.db,
      scope: SCOPE,
      catalogCatalogPath: null,
      salesCatalogPath: null,
      customersCatalogPath: null,
    })
    expect(res2.ok).toBe(false)
    if (!res2.ok) expect(res2.message).toContain('sales_orders')

    const dir = await mkdtemp(path.join(os.tmpdir(), 'wms-perf-links-bad-'))
    try {
      const badCatPath = path.join(dir, 'bad-catalog.json')
      await writeFile(
        badCatPath,
        JSON.stringify({
          version: 1,
          suite: 'catalog',
          tenantId: '99999999-9999-4999-8999-999999999999',
          organizationId: SCOPE.organizationId,
          variants: { ids: [] },
        }),
      )
      const res3 = await loadWmsLinkedPools({
        db: emptyVariantsDb.db,
        scope: SCOPE,
        catalogCatalogPath: badCatPath,
        salesCatalogPath: null,
        customersCatalogPath: null,
      })
      expect(res3.ok).toBe(false)
      if (!res3.ok) expect(res3.message).toContain('scope mismatch')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('detects secondary unique-index collisions on product profiles, variant profiles, and sales-order assignments', async () => {
    const productCollisionDb = createLinksKysely([{ rows: [{ total: 1 }] }])
    const r1 = await checkLinkedSecondaryCollisions({
      db: productCollisionDb.db,
      scope: SCOPE,
      productIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'],
      variantIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'],
      salesOrderIds: ['cccccccc-cccc-4ccc-8ccc-ccccccccccc1'],
    })
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.message).toContain('product-level wms_product_inventory_profiles')

    const orderCollisionDb = createLinksKysely([
      { rows: [{ total: 0 }] },
      { rows: [{ total: 0 }] },
      { rows: [{ total: 2 }] },
    ])
    const r2 = await checkLinkedSecondaryCollisions({
      db: orderCollisionDb.db,
      scope: SCOPE,
      productIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'],
      variantIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'],
      salesOrderIds: ['cccccccc-cccc-4ccc-8ccc-ccccccccccc1'],
    })
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.message).toContain('wms_sales_order_warehouse_assignments')

    const cleanDb = createLinksKysely([
      { rows: [{ total: 0 }] },
      { rows: [{ total: 0 }] },
      { rows: [{ total: 0 }] },
    ])
    const r3 = await checkLinkedSecondaryCollisions({
      db: cleanDb.db,
      scope: SCOPE,
      productIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'],
      variantIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'],
      salesOrderIds: ['cccccccc-cccc-4ccc-8ccc-ccccccccccc1'],
    })
    expect(r3).toEqual({ ok: true })
  })
})
