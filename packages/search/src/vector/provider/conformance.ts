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

function makeUnitVector(dimension: number, primaryAxis: number, secondaryAxis?: number, secondaryWeight = 0): number[] {
  const vec = new Array<number>(dimension).fill(0)
  vec[primaryAxis % dimension] = 1
  if (secondaryAxis !== undefined && secondaryWeight !== 0) {
    vec[secondaryAxis % dimension] = secondaryWeight
  }
  const norm = Math.sqrt(vec.reduce((acc, v) => acc + v * v, 0)) || 1
  return vec.map((v) => v / norm)
}

/**
 * Shared provider qualification conformance suite required by
 * `.ai/specs/2026-12-07-vector-store-providers.md`.
 *
 * Tests two tenants, two organizations, explicit null-owned rows, intentionally
 * close ineligible neighbors, pre-limit filtering, idempotent upsert/checksum,
 * deterministic pagination, concurrent mutations, scoped purge, live dimension
 * reporting, readiness, and shutdown.
 */
export function runVectorStoreProviderConformanceSuite(options: VectorStoreConformanceOptions): void {
  const { name, dimension } = options

  describe(`${name} — vector store qualification conformance`, () => {
    const tenantA = randomUUID()
    const tenantB = randomUUID()
    const org1 = randomUUID()
    const org2 = randomUUID()

    let driver: VectorDriver

    const doc = (overrides: Partial<VectorDriverDocument> & {
      entityId: string
      recordId: string
      tenantId: string
      embedding: number[]
    }): VectorDriverDocument => ({
      driverId: driver.id,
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

    beforeAll(async () => {
      driver = await options.createDriver()
      await driver.ensureReady()
    })

    afterAll(async () => {
      if (driver) {
        if (options.destroyDriver) {
          await options.destroyDriver(driver)
        } else {
          await driver.close?.()
        }
      }
    })

    it('reports ready health and configured dimension', async () => {
      if (driver.getStatus) {
        const status = await driver.getStatus()
        expect(status.available).toBe(true)
      }
      if (driver.isHealthy) {
        expect(await driver.isHealthy()).toBe(true)
      }
      if (driver.getTableDimension) {
        expect(await driver.getTableDimension()).toBe(dimension)
      }
    })

    it('maps (tenantId, entityId, recordId) deterministically and isolates checksums per tenant', async () => {
      const sharedRecordId = randomUUID()
      const entityId = 'demo:conformance_item'

      await driver.upsert(doc({
        entityId,
        recordId: sharedRecordId,
        tenantId: tenantA,
        organizationId: org1,
        checksum: 'v1-a',
        embedding: makeUnitVector(dimension, 0),
      }))
      await driver.upsert(doc({
        entityId,
        recordId: sharedRecordId,
        tenantId: tenantB,
        organizationId: org1,
        checksum: 'v1-b',
        embedding: makeUnitVector(dimension, 0),
      }))

      expect(await driver.getChecksum(entityId, sharedRecordId, tenantA)).toBe('v1-a')
      expect(await driver.getChecksum(entityId, sharedRecordId, tenantB)).toBe('v1-b')

      // Idempotent upsert overwrites only tenantA's entry
      await driver.upsert(doc({
        entityId,
        recordId: sharedRecordId,
        tenantId: tenantA,
        organizationId: org1,
        checksum: 'v2-a',
        embedding: makeUnitVector(dimension, 0),
      }))

      expect(await driver.getChecksum(entityId, sharedRecordId, tenantA)).toBe('v2-a')
      expect(await driver.getChecksum(entityId, sharedRecordId, tenantB)).toBe('v1-b')
      if (driver.count) {
        expect(await driver.count({ tenantId: tenantA, entityId })).toBe(1)
        expect(await driver.count({ tenantId: tenantB, entityId })).toBe(1)
      }

      await driver.delete(entityId, sharedRecordId, tenantA)
      expect(await driver.getChecksum(entityId, sharedRecordId, tenantA)).toBeNull()
      expect(await driver.getChecksum(entityId, sharedRecordId, tenantB)).toBe('v1-b')

      await driver.delete(entityId, sharedRecordId, tenantB)
      expect(await driver.getChecksum(entityId, sharedRecordId, tenantB)).toBeNull()
    })

    it('filters by tenant, org, null-org, and entityIds BEFORE limit even when ineligible neighbors are closer', async () => {
      const targetQuery = makeUnitVector(dimension, 0)
      const ineligibleExact = makeUnitVector(dimension, 0) // cosine = 1.0 (closest possible!)
      const eligibleFurther = makeUnitVector(dimension, 0, 1, 0.5) // lower similarity than ineligibleExact

      const recOtherTenant = randomUUID()
      const recOtherOrg = randomUUID()
      const recNullOrg = randomUUID()
      const recOtherEntity = randomUUID()
      const recEligible = randomUUID()

      const allowedEntity = 'demo:allowed_entity'
      const deniedEntity = 'demo:denied_entity'

      await Promise.all([
        driver.upsert(doc({ entityId: allowedEntity, recordId: recOtherTenant, tenantId: tenantB, organizationId: org1, embedding: ineligibleExact })),
        driver.upsert(doc({ entityId: allowedEntity, recordId: recOtherOrg, tenantId: tenantA, organizationId: org2, embedding: ineligibleExact })),
        driver.upsert(doc({ entityId: allowedEntity, recordId: recNullOrg, tenantId: tenantA, organizationId: null, embedding: ineligibleExact })),
        driver.upsert(doc({ entityId: deniedEntity, recordId: recOtherEntity, tenantId: tenantA, organizationId: org1, embedding: ineligibleExact })),
        driver.upsert(doc({ entityId: allowedEntity, recordId: recEligible, tenantId: tenantA, organizationId: org1, embedding: eligibleFurther })),
      ])

      // Limit = 1 MUST still return recEligible despite 4 closer ineligible neighbors
      const scopedHits = await driver.query({
        vector: targetQuery,
        limit: 1,
        filter: {
          tenantId: tenantA,
          organizationId: org1,
          entityIds: [allowedEntity],
        },
      })
      expect(scopedHits).toHaveLength(1)
      expect(scopedHits[0].recordId).toBe(recEligible)
      expect(scopedHits[0].entityId).toBe(allowedEntity)
      expect(scopedHits[0].organizationId).toBe(org1)

      // Empty organizationIds MUST return []
      const emptyOrgHits = await driver.query({
        vector: targetQuery,
        limit: 5,
        filter: {
          tenantId: tenantA,
          organizationIds: [],
          entityIds: [allowedEntity],
        },
      })
      expect(emptyOrgHits).toEqual([])

      // Tenant-wide query without org filter sees org1, org2, AND null-owned rows for tenantA (never tenantB)
      const tenantWideHits = await driver.query({
        vector: targetQuery,
        limit: 10,
        filter: {
          tenantId: tenantA,
          entityIds: [allowedEntity],
        },
      })
      const tenantWideIds = tenantWideHits.map((hit) => hit.recordId)
      expect(tenantWideIds).toContain(recEligible)
      expect(tenantWideIds).toContain(recOtherOrg)
      expect(tenantWideIds).toContain(recNullOrg)
      expect(tenantWideIds).not.toContain(recOtherTenant)
      expect(tenantWideIds).not.toContain(recOtherEntity)

      // Preserve explicit null organizationId on returned hit
      const nullOrgHit = tenantWideHits.find((hit) => hit.recordId === recNullOrg)
      expect(nullOrgHit?.organizationId).toBeNull()

      // Cleanup
      await driver.purge?.(allowedEntity, tenantA)
      await driver.purge?.(deniedEntity, tenantA)
      await driver.purge?.(allowedEntity, tenantB)
    })

    it('supports scoped counts, deterministic paged list with entityAccess, and explicit null-org access', async () => {
      if (!driver.list || !driver.count) {
        throw new Error(`${name} must implement list() and count() for qualification`)
      }
      const entA = 'demo:list_a'
      const entB = 'demo:list_b'
      const recA1 = randomUUID()
      const recA2 = randomUUID()
      const recANull = randomUUID()
      const recB1 = randomUUID()
      const recTenantB = randomUUID()

      // Stagger inserts slightly so updatedAt ordering is deterministic
      for (const item of [
        { entityId: entA, recordId: recA1, tenantId: tenantA, organizationId: org1 },
        { entityId: entA, recordId: recA2, tenantId: tenantA, organizationId: org2 },
        { entityId: entA, recordId: recANull, tenantId: tenantA, organizationId: null },
        { entityId: entB, recordId: recB1, tenantId: tenantA, organizationId: org1 },
        { entityId: entA, recordId: recTenantB, tenantId: tenantB, organizationId: org1 },
      ]) {
        await driver.upsert(doc({ ...item, embedding: makeUnitVector(dimension, 2) }))
        await new Promise((resolve) => setTimeout(resolve, 15))
      }

      expect(await driver.count({ tenantId: tenantA, entityId: entA })).toBe(3)
      expect(await driver.count({ tenantId: tenantA, organizationId: org1, entityId: entA })).toBe(1)
      expect(await driver.count({ tenantId: tenantA, organizationId: org1 })).toBe(2)
      expect(await driver.count({ tenantId: tenantB })).toBe(1)

      // Deterministic pagination across page 1 & page 2 with limit 2
      const page1 = await driver.list({ tenantId: tenantA, limit: 2, offset: 0, orderBy: 'updated' })
      const page2 = await driver.list({ tenantId: tenantA, limit: 2, offset: 2, orderBy: 'updated' })
      expect(page1).toHaveLength(2)
      expect(page2).toHaveLength(2)
      const combined = [...page1, ...page2].map((e) => e.recordId)
      expect(new Set(combined)).toEqual(new Set([recA1, recA2, recANull, recB1]))

      // entityAccess pre-limit compound scope: org1 can read entB, org2 can read entA (excludes recA1 and recANull)
      const accessScoped = await driver.list({
        tenantId: tenantA,
        entityAccess: [
          { organizationId: org1, entityIds: [entB] },
          { organizationId: org2, entityIds: [entA] },
        ],
        limit: 10,
        offset: 0,
      })
      expect(new Set(accessScoped.map((e) => e.recordId))).toEqual(new Set([recB1, recA2]))

      // Empty entityAccess returns []
      expect(await driver.list({ tenantId: tenantA, entityAccess: [] })).toEqual([])

      // Scoped purge removes ONLY org1 for entA, keeping org2, null-org, entB, and tenantB intact
      await driver.purge?.(entA, tenantA, org1)
      expect(await driver.getChecksum(entA, recA1, tenantA)).toBeNull()
      expect(await driver.getChecksum(entA, recA2, tenantA)).not.toBeNull()
      expect(await driver.getChecksum(entA, recANull, tenantA)).not.toBeNull()
      expect(await driver.getChecksum(entB, recB1, tenantA)).not.toBeNull()
      expect(await driver.getChecksum(entA, recTenantB, tenantB)).not.toBeNull()

      // deleteForPrivacy is idempotent even when record is already absent
      await driver.deleteForPrivacy?.(entA, recA1, tenantA)
      await driver.deleteForPrivacy?.(entA, recA2, tenantA)
      expect(await driver.getChecksum(entA, recA2, tenantA)).toBeNull()

      // Cleanup
      await driver.purge?.(entA, tenantA)
      await driver.purge?.(entB, tenantA)
      await driver.purge?.(entA, tenantB)
    })

    it('handles concurrent upserts and deletes without corrupting other records', async () => {
      const entityId = 'demo:concurrent'
      const survivors = Array.from({ length: 4 }, () => randomUUID())
      const toDelete = Array.from({ length: 4 }, () => randomUUID())

      await Promise.all(
        [...survivors, ...toDelete].map((recordId, idx) =>
          driver.upsert(doc({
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
          driver.upsert(doc({
            entityId,
            recordId,
            tenantId: tenantA,
            organizationId: org1,
            checksum: `updated-${idx}`,
            embedding: makeUnitVector(dimension, idx),
          })),
        ),
        ...toDelete.map((recordId) => driver.delete(entityId, recordId, tenantA)),
      ])

      for (let i = 0; i < survivors.length; i += 1) {
        expect(await driver.getChecksum(entityId, survivors[i], tenantA)).toBe(`updated-${i}`)
      }
      for (const recordId of toDelete) {
        expect(await driver.getChecksum(entityId, recordId, tenantA)).toBeNull()
      }

      await driver.purge?.(entityId, tenantA)
    })

    if (options.supportsRemoveOrphans) {
      it('removes only stale orphans older than the cutoff within scope', async () => {
        const entityId = 'demo:orphans'
        const oldRec = randomUUID()
        const freshRec = randomUUID()
        await driver.upsert(doc({ entityId, recordId: oldRec, tenantId: tenantA, organizationId: org1, embedding: makeUnitVector(dimension, 0) }))
        await new Promise((resolve) => setTimeout(resolve, 40))
        const cutoff = new Date()
        await new Promise((resolve) => setTimeout(resolve, 40))
        await driver.upsert(doc({ entityId, recordId: freshRec, tenantId: tenantA, organizationId: org1, embedding: makeUnitVector(dimension, 1) }))

        await driver.removeOrphans?.({ entityId, tenantId: tenantA, organizationId: org1, olderThan: cutoff })

        expect(await driver.getChecksum(entityId, oldRec, tenantA)).toBeNull()
        expect(await driver.getChecksum(entityId, freshRec, tenantA)).not.toBeNull()
        await driver.purge?.(entityId, tenantA)
      })
    }

    if (options.createUnreachableDriver) {
      it('reports unavailable readiness when backend is unreachable without leaking vendor internals', async () => {
        const unreachable = await options.createUnreachableDriver!()
        try {
          if (unreachable.getStatus) {
            const status = await unreachable.getStatus()
            expect(status.available).toBe(false)
            expect(status.reason).toBeTruthy()
          }
          if (unreachable.isHealthy) {
            expect(await unreachable.isHealthy()).toBe(false)
          }
        } finally {
          await unreachable.close?.()
        }
      })
    }
  })
}
