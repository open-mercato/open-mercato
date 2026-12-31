import type { EntityManager } from '@mikro-orm/postgresql'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { PerfSeedDatabase } from '@open-mercato/shared/lib/perfSeed'
import { buildWmsDatasetPlan } from '../generator'
import { WMS_PERF_PROFILE_DEFS } from '../profile'
import { emptyWmsManifestCounts, WMS_SEED_TABLES } from '../types'
import { compareWmsCounts, FULL_RECONCILER_MOVEMENT_THRESHOLD, verifyWmsSeed } from '../verify'

jest.mock('@open-mercato/core/modules/wms/lib/inventoryReconciliation', () => ({
  verifyBalances: jest.fn(async () => []),
}))

import { verifyBalances } from '@open-mercato/core/modules/wms/lib/inventoryReconciliation'
import { verifyEncryptedWmsInventory } from '../reconcileEncrypted'
import type { TenantDataEncryptionService } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'

jest.mock('../reconcileEncrypted', () => ({
  verifyEncryptedWmsInventory: jest.fn(async () => undefined),
}))

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const OWNERS = ['33333333-3333-4333-8333-333333333331']
const ANCHOR = new Date('2026-12-23T00:00:00Z')
const PROFILE = WMS_PERF_PROFILE_DEFS['perf-v1']

function createVerifyKysely(responses: Array<{ rows: unknown[] }>) {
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

describe('wms perfSeed verify', () => {
  const prevEnc = process.env.TENANT_DATA_ENCRYPTION

  beforeEach(() => {
    process.env.TENANT_DATA_ENCRYPTION = 'no'
    jest.clearAllMocks()
  })

  afterEach(() => {
    if (prevEnc === undefined) delete process.env.TENANT_DATA_ENCRYPTION
    else process.env.TENANT_DATA_ENCRYPTION = prevEnc
  })

  it('passes when counts match, SQL reconciliation finds zero drift/orphans, and verifyBalances returns clean', async () => {
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 0.05,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
    })

    const countResponses = WMS_SEED_TABLES.map((t) => ({ rows: [{ total: plan.counts[t] }] }))
    const { db } = createVerifyKysely([
      ...countResponses,
      { rows: [] }, // movement-to-balance SQL check -> 0 mismatches/orphans
      { rows: [] }, // reservation-to-balance SQL check -> 0 mismatches/orphans
    ])
    const fakeEm = { fork: () => fakeEm } as unknown as EntityManager

    const result = await verifyWmsSeed({
      plan,
      db,
      em: fakeEm,
      service: null,
      expected: plan.counts,
      baseline: emptyWmsManifestCounts(),
    })

    expect(result.ok).toBe(true)
    expect(result.failures).toEqual([])
    expect(result.checked.counts).toBe(12)
    expect(result.checked.reconciliationMode).toBe('full-warehouses')
    expect(verifyBalances).toHaveBeenCalledTimes(plan.activeWarehouseIndices.length)
  })

  it('reports orphan movement buckets, count mismatches, and verifyBalances drift', async () => {
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 0.05,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
    })

    const countResponses = WMS_SEED_TABLES.map((t) => ({
      rows: [{ total: t === 'wms_warehouses' ? 0 : plan.counts[t] }],
    }))
    const { db } = createVerifyKysely([
      ...countResponses,
      {
        rows: [
          {
            warehouse_id: plan.warehouses[0].id,
            location_id: plan.locations[0].id,
            catalog_variant_id: plan.variants[0].variantId,
            lot_id: '',
            serial_number: '',
            expected_on_hand: '10.0000',
            stored_on_hand: null,
            stored_reserved: null,
            stored_allocated: null,
            stored_available: null,
            balance_id: null,
          },
        ],
      },
      { rows: [] },
    ])
    ;(verifyBalances as jest.Mock).mockResolvedValueOnce([{ balanceId: 'bal-drift' }])
    const fakeEm = { fork: () => fakeEm } as unknown as EntityManager

    const result = await verifyWmsSeed({
      plan,
      db,
      em: fakeEm,
      service: null,
      expected: plan.counts,
      baseline: emptyWmsManifestCounts(),
    })

    expect(result.ok).toBe(false)
    expect(result.failures.some((f) => f.includes('wms_warehouses'))).toBe(true)
    expect(result.failures.some((f) => f.includes('orphan movement bucket'))).toBe(true)
    expect(result.failures.some((f) => f.includes('verifyBalances'))).toBe(true)
  })

  it('switches to sampled-variants reconciliation mode when any single hot warehouse exceeds threshold', async () => {
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 1, // 2 active warehouses
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
    })
    // Place FULL_RECONCILER_MOVEMENT_THRESHOLD + 1 movements in warehouse 0 while avg across 2 warehouses stays below threshold
    const skewedLength = FULL_RECONCILER_MOVEMENT_THRESHOLD + 10
    const skewedWh = new Uint16Array(skewedLength) // all 0 => hot warehouse 0 exceeds threshold!
    const highVolumePlan = {
      ...plan,
      movements: {
        ...plan.movements,
        length: skewedLength,
        warehouseIndex: skewedWh,
      },
    }

    const countResponses = WMS_SEED_TABLES.map((t) => ({ rows: [{ total: plan.counts[t] }] }))
    const { db } = createVerifyKysely([...countResponses, { rows: [] }, { rows: [] }])
    const fakeEm = { fork: () => fakeEm } as unknown as EntityManager

    const result = await verifyWmsSeed({
      plan: highVolumePlan,
      db,
      em: fakeEm,
      service: null,
      expected: plan.counts,
      baseline: emptyWmsManifestCounts(),
    })

    expect(result.ok).toBe(true)
    expect(result.checked.reconciliationMode).toBe('sampled-variants')
    expect(result.checked.reconcilerChecks).toBeGreaterThan(0)
    expect(result.checked.reconcilerChecks).toBeLessThanOrEqual(20)

    const diff = compareWmsCounts(plan.counts, emptyWmsManifestCounts(), plan.counts)
    expect(diff.every((d) => d.actual === d.expected)).toBe(true)
  })

  it('uses full decrypted reconciliation when serial numbers are encrypted', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 0.05,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
    })
    const { db } = createVerifyKysely(WMS_SEED_TABLES.map((table) => ({ rows: [{ total: plan.counts[table] }] })))
    const fakeEm = { fork: () => fakeEm } as unknown as EntityManager
    const service = {
      getEncryptedFieldNames: jest.fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(['serial_number'])
        .mockResolvedValueOnce(['serial_number'])
        .mockResolvedValue([]),
    } as unknown as TenantDataEncryptionService

    const result = await verifyWmsSeed({ plan, db, em: fakeEm, service, expected: plan.counts, baseline: emptyWmsManifestCounts() })

    expect(result.ok).toBe(true)
    expect(verifyEncryptedWmsInventory).toHaveBeenCalledWith({
      em: fakeEm,
      service,
      scope: SCOPE,
      warehouseIds: plan.warehouses.map((warehouse) => warehouse.id),
      failures: [],
    })
  })

  it('fails closed when tenant encryption is enabled but TenantDataEncryptionService is unavailable', async () => {
    process.env.TENANT_DATA_ENCRYPTION = 'yes'
    const plan = buildWmsDatasetPlan({
      profile: PROFILE,
      tier: 'XS',
      seed: 42,
      anchor: ANCHOR,
      scale: 0.05,
      scope: SCOPE,
      owners: OWNERS,
      referenceMode: 'standalone',
    })
    const countResponses = WMS_SEED_TABLES.map((t) => ({ rows: [{ total: plan.counts[t] }] }))
    const { db } = createVerifyKysely([...countResponses, { rows: [] }, { rows: [] }])
    const fakeEm = { fork: () => fakeEm } as unknown as EntityManager

    const result = await verifyWmsSeed({
      plan,
      db,
      em: fakeEm,
      service: null,
      expected: plan.counts,
      baseline: emptyWmsManifestCounts(),
    })
    expect(result.ok).toBe(false)
    expect(result.failures.some((f) => f.includes('TenantDataEncryptionService is unavailable'))).toBe(true)
  })
})
