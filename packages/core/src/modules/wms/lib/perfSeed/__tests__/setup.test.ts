import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { PerfSeedDatabase } from '@open-mercato/shared/lib/perfSeed'
import { WMS_PERF_PROFILE_DEFS } from '../profile'
import {
  checkWmsScopeAndCollisionGuards,
  ensureWmsUnitDictionary,
  hasExistingPrimaryWarehouse,
  resolveValidatedOwners,
  validateOrganizationScope,
} from '../setup'
import { emptyWmsManifestCounts } from '../types'

const SCOPE = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}

function createTestableKysely(responses: Array<{ rows: unknown[] }>) {
  const queries: Array<{ sql: string; parameters: readonly unknown[] }> = []
  let callIndex = 0
  const db = new Kysely<PerfSeedDatabase>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () =>
        new (class extends DummyDriver {
          override async acquireConnection() {
            return {
              executeQuery: async <R>(compiledQuery: { sql: string; parameters: readonly unknown[] }) => {
                queries.push({ sql: compiledQuery.sql, parameters: compiledQuery.parameters })
                const res = responses[callIndex] ?? { rows: [] }
                callIndex += 1
                return res as { rows: R[] }
              },
              streamQuery: async function* () {
                return
              },
            }
          }
        })(),
      createIntrospector: (innerDb) => new PostgresIntrospector(innerDb),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, queries }
}

describe('wms perfSeed setup guards & UoM dictionary resolution', () => {
  it('validates active organization in tenant', async () => {
    const okMock = createTestableKysely([{ rows: [{ id: SCOPE.organizationId }] }])
    expect(await validateOrganizationScope(okMock.db, SCOPE)).toBeNull()

    const badMock = createTestableKysely([{ rows: [] }])
    expect(await validateOrganizationScope(badMock.db, SCOPE)).toContain('organization must be active')
  })

  it('validates explicit owners-file users and falls back to confirmed human users when omitted', async () => {
    const userA = '33333333-3333-4333-8333-333333333331'
    const userB = '33333333-3333-4333-8333-333333333332'

    // Explicit owners-file mismatch rejected
    const mismatchDb = createTestableKysely([{ rows: [{ id: userA }] }])
    const rejected = await resolveValidatedOwners(mismatchDb.db, SCOPE, [userA, userB])
    expect(rejected.ok).toBe(false)

    // Omitted owners-file: org-scoped miss falls back to tenant human users
    const fallbackDb = createTestableKysely([{ rows: [] }, { rows: [{ id: userA }] }])
    const resolved = await resolveValidatedOwners(fallbackDb.db, SCOPE, null)
    expect(resolved).toEqual({ ok: true, owners: [userA] })
    expect(fallbackDb.queries[0].sql).toContain("kind = 'human'")
    expect(fallbackDb.queries[0].sql).toContain('anonymized_at is null')

    // Zero human users refused
    const emptyDb = createTestableKysely([{ rows: [] }, { rows: [] }])
    const emptyRes = await resolveValidatedOwners(emptyDb.db, SCOPE, null)
    expect(emptyRes.ok).toBe(false)
  })

  it('detects existing primary warehouse regardless of is_active', async () => {
    const { db, queries } = createTestableKysely([{ rows: [{ id: 'wh-1' }] }])
    expect(await hasExistingPrimaryWarehouse(db, SCOPE)).toBe(true)
    expect(queries[0].sql).toContain('is_primary = true')
    expect(queries[0].sql).not.toContain('is_active')
  })

  it('blocks non-empty scope without --allow-non-empty and blocks WH-PERF-001 collision on fresh run', async () => {
    const nonEmptyBaseline = { ...emptyWmsManifestCounts(), wms_warehouses: 1 }
    const { db } = createTestableKysely([])
    const blocked = await checkWmsScopeAndCollisionGuards({
      db,
      scope: SCOPE,
      profile: WMS_PERF_PROFILE_DEFS['perf-v1'],
      seed: 42,
      decisionKind: 'fresh',
      allowNonEmpty: false,
      baseline: nonEmptyBaseline,
    })
    expect(blocked.ok).toBe(false)

    // With --allow-non-empty, existing WH-PERF-001..WH-PERF-002 still blocks
    const collisionDb = createTestableKysely([
      { rows: [] }, // selectRowsByIds(firstId, includeDeleted: true) -> 0
      { rows: [{ total: 1 }] }, // countByColumnValues('code', ['WH-PERF-001', 'WH-PERF-002']) -> 1
    ])
    const collided = await checkWmsScopeAndCollisionGuards({
      db: collisionDb.db,
      scope: SCOPE,
      profile: WMS_PERF_PROFILE_DEFS['perf-v1'],
      seed: 42,
      decisionKind: 'fresh',
      allowNonEmpty: true,
      baseline: nonEmptyBaseline,
      plannedWarehouseCount: 2,
    })
    expect(collided.ok).toBe(false)
    if (!collided.ok) expect(collided.message).toContain('WH-PERF-002')
    expect(collisionDb.queries[0].sql).not.toContain('deleted_at is null')

    // Soft-deleted PK collision is caught even when active baseline is 0
    const softDeletedDb = createTestableKysely([{ rows: [{ id: 'soft-deleted-wh' }] }])
    const softCollided = await checkWmsScopeAndCollisionGuards({
      db: softDeletedDb.db,
      scope: SCOPE,
      profile: WMS_PERF_PROFILE_DEFS['perf-v1'],
      seed: 42,
      decisionKind: 'fresh',
      allowNonEmpty: false,
      baseline: emptyWmsManifestCounts(),
    })
    expect(softCollided.ok).toBe(false)
    if (!softCollided.ok) expect(softCollided.message).toContain('soft-deleted')
  })

  it('resolves oldest active unit dictionary, reactivates soft-deleted unit dictionary, and seeds missing UoM entries', async () => {
    // Case 1: active 'measurement_units' dictionary exists with 2 entries already present -> inserts 6 missing entries
    const activeMock = createTestableKysely([
      { rows: [{ id: 'dict-1', key: 'measurement_units' }] },
      { rows: [{ value: 'pc', normalized_value: 'pc' }, { value: 'kg', normalized_value: 'kg' }] },
    ])
    const res1 = await ensureWmsUnitDictionary(activeMock.db, SCOPE, new Date('2026-12-23T00:00:00Z'))
    expect(res1).toEqual({ dictionaryId: 'dict-1', key: 'measurement_units', createdEntries: 6 })
    expect(activeMock.queries[0].sql).toContain('order by created_at asc')

    // Case 2: no active dict, soft-deleted 'unit' dict exists -> reactivates it
    const reactivateMock = createTestableKysely([
      { rows: [] },
      { rows: [{ id: 'dict-old', key: 'unit' }] },
      { rows: [] }, // update
      { rows: [] }, // existing entries
    ])
    const res2 = await ensureWmsUnitDictionary(reactivateMock.db, SCOPE, new Date('2026-12-23T00:00:00Z'))
    expect(res2.dictionaryId).toBe('dict-old')
    expect(res2.createdEntries).toBe(8)
    expect(reactivateMock.queries[2].sql).toContain('update dictionaries')
  })
})
