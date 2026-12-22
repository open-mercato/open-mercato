import { projectDatabaseUsageOverview } from '../projection'
import type { DatabaseUsageEntitySnapshot, DatabaseUsageSnapshot } from '../types'

function makeEntity(overrides: Partial<DatabaseUsageEntitySnapshot> & { id: string; displayLabel: string }): DatabaseUsageEntitySnapshot {
  return {
    canonicalId: `mod.${overrides.displayLabel}@public.${overrides.id}`,
    entityName: `mod.${overrides.displayLabel}`,
    moduleId: 'mod',
    moduleLabel: 'Module',
    ownerClaims: ['mod'],
    aliases: [],
    schemaName: 'public',
    tableName: overrides.id,
    qualifiedName: `public.${overrides.id}`,
    oid: 100,
    isPartitioned: false,
    partitionCount: 0,
    tableBytes: '100',
    indexBytes: '50',
    totalBytes: '150',
    estimatedRows: '10',
    estimateQuality: 'live_stats',
    missingRelation: false,
    source: 'package',
    ...overrides,
  }
}

function makeSnapshot(entities: DatabaseUsageEntitySnapshot[]): DatabaseUsageSnapshot {
  return {
    version: 1,
    deploymentId: 'dep-1',
    inventoryFingerprint: 'fp-1',
    collectedAt: '2026-11-30T10:00:00.000Z',
    databaseBytes: '1000000',
    trackedBytes: '500000',
    trackedEstimatedRows: '1000',
    trackedEstimateQuality: 'live_stats',
    coverage: {
      status: 'complete',
      enabledModuleCount: 2,
      attributedEntityCount: entities.length,
      physicalNodeCount: entities.length,
      physicalNodeCap: 2000,
      truncatedAtCap: false,
      missingRelationCount: 0,
      ambiguousOwnershipCount: 0,
      unsupportedRelationCount: 0,
      unknownEstimateCount: 0,
      rollingOwnershipFallback: false,
    },
    entities,
    modules: [],
  }
}

describe('projectDatabaseUsageOverview', () => {
  it('ranks without rounding, switches metric cleanly, and keeps zero and unknown rows visible in table', () => {
    const bigA = makeEntity({
      id: 'ent_000000000000000000000001',
      displayLabel: 'Big Bytes Small Rows',
      moduleId: 'audit_logs',
      moduleLabel: 'Audit Logs',
      totalBytes: '900719925474099300', // > Number.MAX_SAFE_INTEGER
      estimatedRows: '50',
    })
    const bigB = makeEntity({
      id: 'ent_000000000000000000000002',
      displayLabel: 'Big Bytes Plus One',
      moduleId: 'audit_logs',
      moduleLabel: 'Audit Logs',
      totalBytes: '900719925474099301',
      estimatedRows: '500000',
    })
    const zeroRow = makeEntity({
      id: 'ent_000000000000000000000003',
      displayLabel: 'Zero Rows',
      moduleId: 'auth',
      moduleLabel: 'Auth',
      totalBytes: '16384',
      estimatedRows: '0',
    })
    const unknownRow = makeEntity({
      id: 'ent_000000000000000000000004',
      displayLabel: 'Unknown Stats',
      moduleId: 'auth',
      moduleLabel: 'Auth',
      totalBytes: '8192',
      estimatedRows: null,
      estimateQuality: 'unknown',
    })

    const snap = makeSnapshot([bigA, bigB, zeroRow, unknownRow])

    const bySize = projectDatabaseUsageOverview({
      snapshot: snap,
      freshness: 'fresh',
      ageSeconds: 5,
      metric: 'size',
      q: '',
      module: '',
      page: 1,
      pageSize: 50,
    })
    expect(bySize.items.map((i) => i.id)).toEqual([bigB.id, bigA.id, zeroRow.id, unknownRow.id])
    expect(bySize.treemap.tiles.map((t) => t.id)).toEqual([bigB.id, bigA.id, zeroRow.id, unknownRow.id])

    const byRecords = projectDatabaseUsageOverview({
      snapshot: snap,
      freshness: 'fresh',
      ageSeconds: 5,
      metric: 'records',
      q: '',
      module: '',
      page: 1,
      pageSize: 50,
    })
    expect(byRecords.items.map((i) => i.id)).toEqual([bigB.id, bigA.id, zeroRow.id, unknownRow.id])
    // Zero and unknown remain in table, excluded from positive-weight treemap tiles.
    expect(byRecords.treemap.tiles.map((t) => t.id)).toEqual([bigB.id, bigA.id])
    expect(byRecords.items[3].sharePercent).toBeNull()
  })

  it('caps treemap tiles at 60 with an Other tile summarizing overflow', () => {
    const entities = Array.from({ length: 65 }, (_, index) =>
      makeEntity({
        id: `ent_${String(index + 1).padStart(24, '0')}`,
        displayLabel: `Entity ${index + 1}`,
        totalBytes: String((100 - index) * 1024),
        estimatedRows: String(100 - index),
      }),
    )

    const result = projectDatabaseUsageOverview({
      snapshot: makeSnapshot(entities),
      freshness: 'fresh',
      ageSeconds: 0,
      metric: 'size',
      q: '',
      module: '',
      page: 1,
      pageSize: 100,
    })

    expect(result.treemap.tiles).toHaveLength(60)
    const otherTile = result.treemap.tiles[59]
    expect(otherTile.isOther).toBe(true)
    expect(otherTile.groupedCount).toBe(6)
    expect(result.items).toHaveLength(65)
  })

  it('applies module filter and search consistently to treemap and table', () => {
    const entities = [
      makeEntity({ id: 'ent_000000000000000000000001', displayLabel: 'Access Log', moduleId: 'audit_logs', totalBytes: '1000' }),
      makeEntity({ id: 'ent_000000000000000000000002', displayLabel: 'Action Log', moduleId: 'audit_logs', totalBytes: '500' }),
      makeEntity({ id: 'ent_000000000000000000000003', displayLabel: 'User Session', moduleId: 'auth', totalBytes: '2000' }),
    ]

    const result = projectDatabaseUsageOverview({
      snapshot: makeSnapshot(entities),
      freshness: 'fresh',
      ageSeconds: 0,
      metric: 'size',
      q: 'access',
      module: 'audit_logs',
      page: 1,
      pageSize: 50,
    })

    expect(result.items.map((i) => i.displayLabel)).toEqual(['Access Log'])
    expect(result.treemap.tiles.map((t) => t.label)).toEqual(['Access Log'])
    expect(result.treemap.tiles[0].sharePercent).toBe(100)
  })
})
