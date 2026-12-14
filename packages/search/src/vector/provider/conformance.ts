import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { VectorDriver, VectorDriverDocument } from '../types'

export type VectorStoreConformanceOptions = {
  name: string
  dimension: number
  createDriver: () => Promise<VectorDriver> | VectorDriver
  destroyDriver?: (driver: VectorDriver) => Promise<void> | void
  createUnreachableDriver?: () => Promise<VectorDriver> | VectorDriver
  supportsRemoveOrphans?: boolean
}

export type VectorStoreConformanceCase = {
  name: string
  run: () => Promise<void>
}

function makeUnitVector(
  dimension: number,
  primaryAxis: number,
  secondaryAxis?: number,
  secondaryWeight = 0,
): number[] {
  const vec = new Array<number>(dimension).fill(0)
  vec[primaryAxis % dimension] = 1
  if (secondaryAxis !== undefined && secondaryWeight !== 0) {
    vec[secondaryAxis % dimension] = secondaryWeight
  }
  const norm = Math.sqrt(vec.reduce((sum, value) => sum + value * value, 0)) || 1
  return vec.map((value) => value / norm)
}

/**
 * Shared provider qualification conformance cases required by
 * `.ai/specs/2026-12-07-vector-store-providers.md`.
 *
 * Uses `node:assert/strict` so it has zero test-runner global dependencies
 * and can be executed from Jest, Node's test runner, or CLI qualification harnesses.
 */
export function buildVectorStoreConformanceCases(
  options: VectorStoreConformanceOptions,
): {
  setup: () => Promise<void>
  teardown: () => Promise<void>
  cases: VectorStoreConformanceCase[]
} {
  const { name, dimension } = options
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const org1 = randomUUID()
  const org2 = randomUUID()

  let driver: VectorDriver | null = null

  const requireDriver = (): VectorDriver => {
    if (!driver) throw new Error(`[conformance:${name}] Driver not initialized; call setup() first`)
    return driver
  }

  const doc = (overrides: Partial<VectorDriverDocument> & {
    entityId: string
    recordId: string
    tenantId: string
    embedding: number[]
  }): VectorDriverDocument => ({
    driverId: requireDriver().id,
    checksum: `chk-${overrides.recordId}`,
    resultTitle: `Title ${overrides.recordId}`,
    resultSubtitle: `Sub ${overrides.recordId}`,
    resultIcon: 'lucide:file',
    url: `/backend/test/${overrides.recordId}`,
    presenter: { title: `Title ${overrides.recordId}`, subtitle: `Sub ${overrides.recordId}` },
    links: [{ href: `/backend/test/${overrides.recordId}`, label: 'Open', kind: 'primary' }],
    payload: { tag: overrides.recordId },
    organizationId: null,
    ...overrides,
  })

  const setup = async () => {
    driver = await options.createDriver()
    await driver.ensureReady()
  }

  const teardown = async () => {
    if (!driver) return
    const target = driver
    driver = null
    if (options.destroyDriver) {
      await options.destroyDriver(target)
    } else {
      await target.close?.()
    }
  }

  const cases: VectorStoreConformanceCase[] = [
    {
      name: 'reports ready health and configured dimension',
      run: async () => {
        const activeDriver = requireDriver()
        if (activeDriver.getStatus) {
          const status = await activeDriver.getStatus()
          assert.equal(status.available, true)
        }
        if (activeDriver.isHealthy) {
          assert.equal(await activeDriver.isHealthy(), true)
        }
        if (activeDriver.getTableDimension) {
          assert.equal(await activeDriver.getTableDimension(), dimension)
        }
      },
    },
    {
      name: 'maps (tenantId, entityId, recordId) deterministically and isolates checksums per tenant',
      run: async () => {
        const activeDriver = requireDriver()
        const sharedRecordId = randomUUID()
        const entityId = 'demo:conformance_item'

        await activeDriver.upsert(doc({
          entityId,
          recordId: sharedRecordId,
          tenantId: tenantA,
          organizationId: org1,
          checksum: 'v1-a',
          embedding: makeUnitVector(dimension, 0),
        }))
        await activeDriver.upsert(doc({
          entityId,
          recordId: sharedRecordId,
          tenantId: tenantB,
          organizationId: org1,
          checksum: 'v1-b',
          embedding: makeUnitVector(dimension, 0),
        }))

        assert.equal(await activeDriver.getChecksum(entityId, sharedRecordId, tenantA), 'v1-a')
        assert.equal(await activeDriver.getChecksum(entityId, sharedRecordId, tenantB), 'v1-b')

        // Idempotent upsert overwrites only tenantA's entry
        await activeDriver.upsert(doc({
          entityId,
          recordId: sharedRecordId,
          tenantId: tenantA,
          organizationId: org1,
          checksum: 'v2-a',
          embedding: makeUnitVector(dimension, 0),
        }))

        assert.equal(await activeDriver.getChecksum(entityId, sharedRecordId, tenantA), 'v2-a')
        assert.equal(await activeDriver.getChecksum(entityId, sharedRecordId, tenantB), 'v1-b')
        if (activeDriver.count) {
          assert.equal(await activeDriver.count({ tenantId: tenantA, entityId }), 1)
          assert.equal(await activeDriver.count({ tenantId: tenantB, entityId }), 1)
        }

        await activeDriver.delete(entityId, sharedRecordId, tenantA)
        assert.equal(await activeDriver.getChecksum(entityId, sharedRecordId, tenantA), null)
        assert.equal(await activeDriver.getChecksum(entityId, sharedRecordId, tenantB), 'v1-b')

        await activeDriver.delete(entityId, sharedRecordId, tenantB)
        assert.equal(await activeDriver.getChecksum(entityId, sharedRecordId, tenantB), null)
      },
    },
    {
      name: 'filters by tenant, org, null-org, and entityIds BEFORE limit even when ineligible neighbors are closer',
      run: async () => {
        const activeDriver = requireDriver()
        const targetQuery = makeUnitVector(dimension, 0)
        const ineligibleExact = makeUnitVector(dimension, 0)
        const eligibleFurther = makeUnitVector(dimension, 0, 1, 0.5)

        const recOtherTenant = randomUUID()
        const recOtherOrg = randomUUID()
        const recNullOrg = randomUUID()
        const recOtherEntity = randomUUID()
        const recEligible = randomUUID()

        const allowedEntity = 'demo:allowed_entity'
        const deniedEntity = 'demo:denied_entity'

        await Promise.all([
          activeDriver.upsert(doc({ entityId: allowedEntity, recordId: recOtherTenant, tenantId: tenantB, organizationId: org1, embedding: ineligibleExact })),
          activeDriver.upsert(doc({ entityId: allowedEntity, recordId: recOtherOrg, tenantId: tenantA, organizationId: org2, embedding: ineligibleExact })),
          activeDriver.upsert(doc({ entityId: allowedEntity, recordId: recNullOrg, tenantId: tenantA, organizationId: null, embedding: ineligibleExact })),
          activeDriver.upsert(doc({ entityId: deniedEntity, recordId: recOtherEntity, tenantId: tenantA, organizationId: org1, embedding: ineligibleExact })),
          activeDriver.upsert(doc({ entityId: allowedEntity, recordId: recEligible, tenantId: tenantA, organizationId: org1, embedding: eligibleFurther })),
        ])

        const scopedHits = await activeDriver.query({
          vector: targetQuery,
          limit: 1,
          filter: {
            tenantId: tenantA,
            organizationId: org1,
            entityIds: [allowedEntity],
          },
        })
        assert.equal(scopedHits.length, 1)
        assert.equal(scopedHits[0].recordId, recEligible)
        assert.equal(scopedHits[0].entityId, allowedEntity)
        assert.equal(scopedHits[0].organizationId, org1)

        const emptyOrgHits = await activeDriver.query({
          vector: targetQuery,
          limit: 5,
          filter: {
            tenantId: tenantA,
            organizationIds: [],
            entityIds: [allowedEntity],
          },
        })
        assert.deepEqual(emptyOrgHits, [])

        const tenantWideHits = await activeDriver.query({
          vector: targetQuery,
          limit: 10,
          filter: {
            tenantId: tenantA,
            entityIds: [allowedEntity],
          },
        })
        const tenantWideIds = tenantWideHits.map((hit) => hit.recordId)
        assert.ok(tenantWideIds.includes(recEligible))
        assert.ok(tenantWideIds.includes(recOtherOrg))
        assert.ok(tenantWideIds.includes(recNullOrg))
        assert.ok(!tenantWideIds.includes(recOtherTenant))
        assert.ok(!tenantWideIds.includes(recOtherEntity))

        const nullOrgHit = tenantWideHits.find((hit) => hit.recordId === recNullOrg)
        assert.equal(nullOrgHit?.organizationId, null)

        await activeDriver.purge?.(allowedEntity, tenantA)
        await activeDriver.purge?.(deniedEntity, tenantA)
        await activeDriver.purge?.(allowedEntity, tenantB)
      },
    },
    {
      name: 'preserves creation order and advances update time when replacing an older record',
      run: async () => {
        const activeDriver = requireDriver()
        const scope = { tenantId: tenantA, entityId: 'demo:timestamps', organizationId: org1 }
        const older = doc({ ...scope, recordId: randomUUID(), embedding: makeUnitVector(dimension, 0) })
        const newer = doc({ ...scope, recordId: randomUUID(), embedding: makeUnitVector(dimension, 1) })
        try {
          await activeDriver.upsert(older)
          const [original] = await activeDriver.list!({ ...scope, orderBy: 'created' })
          await new Promise((resolve) => setTimeout(resolve, 15))
          await activeDriver.upsert(newer)
          await new Promise((resolve) => setTimeout(resolve, 15))
          await activeDriver.upsert({ ...older, checksum: 'replacement' })
          const created = await activeDriver.list!({ ...scope, orderBy: 'created' })
          assert.deepEqual(created.map((entry) => entry.recordId), [newer.recordId, older.recordId])
          assert.equal(created[1].createdAt, original.createdAt)
          assert.equal(created[1].checksum, 'replacement')
          assert.ok(Date.parse(created[1].updatedAt) > Date.parse(original.updatedAt))
          const updated = await activeDriver.list!({ ...scope, orderBy: 'updated' })
          assert.deepEqual(updated.map((entry) => entry.recordId), [older.recordId, newer.recordId])
        } finally {
          await activeDriver.delete(scope.entityId, older.recordId, tenantA)
          await activeDriver.delete(scope.entityId, newer.recordId, tenantA)
        }
      },
    },
    {
      name: 'supports scoped counts, deterministic paged list with entityAccess, and explicit null-org access',
      run: async () => {
        const activeDriver = requireDriver()
        assert.equal(typeof activeDriver.list, 'function', `${name} must implement list()`)
        assert.equal(typeof activeDriver.count, 'function', `${name} must implement count()`)

        const entA = 'demo:list_a'
        const entB = 'demo:list_b'
        const recA1 = randomUUID()
        const recA2 = randomUUID()
        const recANull = randomUUID()
        const recB1 = randomUUID()
        const recTenantB = randomUUID()

        for (const item of [
          { entityId: entA, recordId: recA1, tenantId: tenantA, organizationId: org1 },
          { entityId: entA, recordId: recA2, tenantId: tenantA, organizationId: org2 },
          { entityId: entA, recordId: recANull, tenantId: tenantA, organizationId: null },
          { entityId: entB, recordId: recB1, tenantId: tenantA, organizationId: org1 },
          { entityId: entA, recordId: recTenantB, tenantId: tenantB, organizationId: org1 },
        ]) {
          await activeDriver.upsert(doc({ ...item, embedding: makeUnitVector(dimension, 2) }))
          await new Promise((resolve) => setTimeout(resolve, 15))
        }

        assert.equal(await activeDriver.count!({ tenantId: tenantA, entityId: entA }), 3)
        assert.equal(await activeDriver.count!({ tenantId: tenantA, organizationId: org1, entityId: entA }), 1)
        assert.equal(await activeDriver.count!({ tenantId: tenantA, organizationId: org1 }), 2)
        assert.equal(await activeDriver.count!({ tenantId: tenantB }), 1)

        const page1 = await activeDriver.list!({ tenantId: tenantA, limit: 2, offset: 0, orderBy: 'updated' })
        const page2 = await activeDriver.list!({ tenantId: tenantA, limit: 2, offset: 2, orderBy: 'updated' })
        assert.equal(page1.length, 2)
        assert.equal(page2.length, 2)
        assert.deepEqual(
          new Set([...page1, ...page2].map((entry) => entry.recordId)),
          new Set([recA1, recA2, recANull, recB1]),
        )

        const accessScoped = await activeDriver.list!({
          tenantId: tenantA,
          entityAccess: [
            { organizationId: org1, entityIds: [entB] },
            { organizationId: org2, entityIds: [entA] },
          ],
          limit: 10,
          offset: 0,
        })
        assert.deepEqual(
          new Set(accessScoped.map((entry) => entry.recordId)),
          new Set([recB1, recA2]),
        )

        assert.deepEqual(await activeDriver.list!({ tenantId: tenantA, entityAccess: [] }), [])

        await activeDriver.purge?.(entA, tenantA, org1)
        assert.equal(await activeDriver.getChecksum(entA, recA1, tenantA), null)
        assert.notEqual(await activeDriver.getChecksum(entA, recA2, tenantA), null)
        assert.notEqual(await activeDriver.getChecksum(entA, recANull, tenantA), null)
        assert.notEqual(await activeDriver.getChecksum(entB, recB1, tenantA), null)
        assert.notEqual(await activeDriver.getChecksum(entA, recTenantB, tenantB), null)

        await activeDriver.deleteForPrivacy?.(entA, recA1, tenantA)
        await activeDriver.deleteForPrivacy?.(entA, recA2, tenantA)
        assert.equal(await activeDriver.getChecksum(entA, recA2, tenantA), null)

        await activeDriver.purge?.(entA, tenantA)
        await activeDriver.purge?.(entB, tenantA)
        await activeDriver.purge?.(entA, tenantB)
      },
    },
    {
      name: 'handles concurrent upserts and deletes without corrupting other records',
      run: async () => {
        const activeDriver = requireDriver()
        const entityId = 'demo:concurrent'
        const survivors = Array.from({ length: 4 }, () => randomUUID())
        const toDelete = Array.from({ length: 4 }, () => randomUUID())

        await Promise.all(
          [...survivors, ...toDelete].map((recordId, idx) =>
            activeDriver.upsert(doc({
              entityId,
              recordId,
              tenantId: tenantA,
              organizationId: org1,
              checksum: `initial-${idx}`,
              embedding: makeUnitVector(dimension, idx),
            })),
          ),
        )

        await Promise.all([
          ...survivors.map((recordId, idx) =>
            activeDriver.upsert(doc({
              entityId,
              recordId,
              tenantId: tenantA,
              organizationId: org1,
              checksum: `updated-${idx}`,
              embedding: makeUnitVector(dimension, idx),
            })),
          ),
          ...toDelete.map((recordId) => activeDriver.delete(entityId, recordId, tenantA)),
        ])

        for (let i = 0; i < survivors.length; i += 1) {
          assert.equal(await activeDriver.getChecksum(entityId, survivors[i], tenantA), `updated-${i}`)
        }
        for (const recordId of toDelete) {
          assert.equal(await activeDriver.getChecksum(entityId, recordId, tenantA), null)
        }

        await activeDriver.purge?.(entityId, tenantA)
      },
    },
  ]

  if (options.supportsRemoveOrphans) {
    cases.push({
      name: 'removes only stale orphans older than the cutoff within scope',
      run: async () => {
        const activeDriver = requireDriver()
        const entityId = 'demo:orphans'
        const oldRec = randomUUID()
        const freshRec = randomUUID()
        await activeDriver.upsert(doc({ entityId, recordId: oldRec, tenantId: tenantA, organizationId: org1, embedding: makeUnitVector(dimension, 0) }))
        await new Promise((resolve) => setTimeout(resolve, 40))
        const cutoff = new Date()
        await new Promise((resolve) => setTimeout(resolve, 40))
        await activeDriver.upsert(doc({ entityId, recordId: freshRec, tenantId: tenantA, organizationId: org1, embedding: makeUnitVector(dimension, 1) }))

        await activeDriver.removeOrphans?.({ entityId, tenantId: tenantA, organizationId: org1, olderThan: cutoff })

        assert.equal(await activeDriver.getChecksum(entityId, oldRec, tenantA), null)
        assert.notEqual(await activeDriver.getChecksum(entityId, freshRec, tenantA), null)
        await activeDriver.purge?.(entityId, tenantA)
      },
    })
  }

  if (options.createUnreachableDriver) {
    cases.push({
      name: 'reports unavailable readiness when backend is unreachable without leaking vendor internals',
      run: async () => {
        const unreachable = await options.createUnreachableDriver!()
        try {
          if (unreachable.getStatus) {
            const status = await unreachable.getStatus()
            assert.equal(status.available, false)
            assert.ok(status.reason && status.reason.length > 0)
          }
          if (unreachable.isHealthy) {
            assert.equal(await unreachable.isHealthy(), false)
          }
        } finally {
          await unreachable.close?.()
        }
      },
    })
  }

  return { setup, teardown, cases }
}

export async function runVectorStoreConformanceChecks(
  options: VectorStoreConformanceOptions,
): Promise<string[]> {
  const { setup, teardown, cases } = buildVectorStoreConformanceCases(options)
  await setup()
  const passed: string[] = []
  try {
    for (const testCase of cases) {
      await testCase.run()
      passed.push(testCase.name)
    }
  } finally {
    await teardown()
  }
  return passed
}
