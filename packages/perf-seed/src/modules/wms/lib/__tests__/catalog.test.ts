import { buildWmsCatalog, buildWmsManifest } from '../catalog'
import { buildWmsDatasetPlan } from '../generator'
import {
  extractCatalogVariantCandidateIds,
  extractCustomersVendorCandidateIds,
  extractSalesOrderCandidateIds,
  fallbackSkuForVariant,
} from '../links'
import { WMS_PERF_PROFILE_DEFS } from '../profile'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const OWNERS = ['33333333-3333-4333-8333-333333333331']
const ANCHOR = new Date('2026-12-23T00:00:00Z')
const PROFILE = WMS_PERF_PROFILE_DEFS['perf-v1']

describe('wms perfSeed catalog, manifest, and upstream candidate extraction', () => {
  it('builds deterministic bounded catalog.json and manifest.json', () => {
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 1,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
    })

    const catalogA = buildWmsCatalog(plan)
    const catalogB = buildWmsCatalog(plan)
    expect(catalogA).toEqual(catalogB)
    expect(catalogA.suite).toBe('wms')
    expect(catalogA.warehouses.primaryId).toBeTruthy()
    expect(catalogA.warehouses.hotIds.length).toBeGreaterThan(0)
    expect(catalogA.locations.reservableIds.length).toBeGreaterThan(0)
    expect(catalogA.locations.stagingIds.length).toBeGreaterThan(0)
    expect(catalogA.locations.dockIds.length).toBeGreaterThan(0)
    expect(catalogA.variants.lowStockIds.length).toBeGreaterThan(0)
    expect(catalogA.variants.criticalStockIds.length).toBeGreaterThan(0)
    expect(catalogA.lots.expiringSoonIds.length).toBeGreaterThan(0)
    expect(catalogA.lots.pastDueAvailableIds.length).toBeGreaterThan(0)
    expect(catalogA.reservations.agingActiveIds.length).toBeGreaterThan(0)
    expect(catalogA.searchTerms.unique.length).toBeGreaterThan(0)
    const uniqueEntities = new Set(catalogA.searchTerms.unique.map((t) => t.entity))
    expect(uniqueEntities.has('warehouse')).toBe(true)
    expect(uniqueEntities.has('warehouse_location')).toBe(true)
    expect(uniqueEntities.has('asn')).toBe(true)
    expect(uniqueEntities.has('inventory_lot')).toBe(true)
    expect(catalogA.searchTerms.prefix.length).toBeGreaterThan(0)
    expect(catalogA.searchTerms.common.length).toBeGreaterThan(0)
    expect(catalogA.searchTerms.noMatch.length).toBeGreaterThan(0)

    const manifestA = buildWmsManifest(plan, plan.counts, {
      startedAt: '2026-12-23T00:00:00.000Z',
      finishedAt: new Date('2026-12-23T00:00:05.000Z'),
    })
    const manifestB = buildWmsManifest(plan, plan.counts, {
      startedAt: '2026-12-23T01:00:00.000Z',
      finishedAt: new Date('2026-12-23T01:00:10.000Z'),
    })
    expect(manifestA.suite).toBe('wms')
    expect(manifestA.checksum).toBe(manifestB.checksum)
    expect(manifestA.linkedReferences).toBeUndefined()
  })

  it('omits machine-local catalogPath from manifest linkedReferences so checksum is portable', () => {
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 0.05,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'linked',
    })

    const poolMachineA = [{
      key: 'catalog_variants',
      source: 'database' as const,
      table: 'catalog_product_variants',
      catalogPath: '/Users/alice/out/catalog.json',
      ids: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'],
      rows: [],
      count: 1,
      fingerprint: 'a'.repeat(64),
    }]
    const poolMachineB = [{
      ...poolMachineA[0],
      catalogPath: '/home/ci/workspace/catalog.json',
    }]

    const manifestA = buildWmsManifest(
      plan,
      plan.counts,
      { startedAt: '2026-12-23T00:00:00.000Z', finishedAt: new Date('2026-12-23T00:00:01.000Z') },
      poolMachineA,
    )
    const manifestB = buildWmsManifest(
      plan,
      plan.counts,
      { startedAt: '2026-12-23T00:00:00.000Z', finishedAt: new Date('2026-12-23T00:00:01.000Z') },
      poolMachineB,
    )

    expect(manifestA.checksum).toBe(manifestB.checksum)
    expect(manifestA.linkedReferences?.catalog_variants?.catalogPath).toBeUndefined()
  })

  it('extracts only valid UUIDs from upstream catalog, sales (excluding orders.numbers), and customers catalogs', () => {
    const v1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
    const v2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
    expect(
      extractCatalogVariantCandidateIds({
        tenantId: SCOPE.tenantId,
        organizationId: SCOPE.organizationId,
        suite: 'catalog',
        variants: {
          ids: [v1, 'not-a-uuid'],
          byProduct: { prod1: [v2, v1] },
        },
      }),
    ).toEqual([v1, v2])

    const o1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
    const o2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
    expect(
      extractSalesOrderCandidateIds({
        tenantId: SCOPE.tenantId,
        organizationId: SCOPE.organizationId,
        suite: 'sales',
        orders: {
          light: [o1],
          hot: [o2],
          numbers: ['SO-PERF-000001'],
          byStatus: { confirmed: [o1, 'invalid'] },
        },
      }),
    ).toEqual([o1, o2])

    const c1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1'
    const c2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2'
    expect(
      extractCustomersVendorCandidateIds({
        tenantId: SCOPE.tenantId,
        organizationId: SCOPE.organizationId,
        companies: { light: [c1] },
        people: { medium: [c2] },
      }),
    ).toEqual([c1, c2])

    expect(fallbackSkuForVariant(v1, null)).toBe('SKU-aaaaaaaa')
    expect(fallbackSkuForVariant(v1, '  ')).toBe('SKU-aaaaaaaa')
    expect(fallbackSkuForVariant(v1, 'REAL-SKU-1')).toBe('REAL-SKU-1')
  })
})
