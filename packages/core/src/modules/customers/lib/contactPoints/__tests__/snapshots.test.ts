import { describe, expect, it } from '@jest/globals'
import { CustomerContactPoint, CustomerEntity } from '../../../data/entities'
import { serializeChangedPoint, serializeContactPointItem } from '../serialize'
import { auditContactPointSummary, buildContactPointLogSnapshots, contentEqualsSnapshot, restoreContactPoint, snapshotContactPoint } from '../snapshots'
import type { ContactPointSnapshot } from '../types'

const parent = Object.assign(new CustomerEntity(), { id: 'parent', kind: 'person' as const })
const date = new Date('2026-01-02T03:04:05.001Z')
const row = Object.assign(new CustomerContactPoint(), {
  entity: parent, id: 'point', tenantId: 'tenant', organizationId: 'org', kind: 'email' as const,
  value: 'A@Example.com', normalizedValue: 'a@example.com', type: 'work', isPrimary: true,
  normalizationState: 'valid' as const, deliveryStatus: 'bounced' as const, deliveryStatusAt: date,
  deliverySource: 'private-provenance', createdAt: date, updatedAt: date, deletedAt: null,
})
const snapshot = snapshotContactPoint(row, parent.kind)

describe('full snapshot and replay fence', () => {
  it('restores all persisted fields including scope, delivery provenance and original timestamps', () => {
    const restored = Object.assign(new CustomerContactPoint(), { entity: parent })
    const deleted = { ...snapshot, deletedAt: date.toISOString() }
    restoreContactPoint(restored, deleted, { exact: true })
    expect(snapshotContactPoint(restored, parent.kind)).toEqual(deleted)
    expect(restored.createdAt).toEqual(date)
    expect(restored.deletedAt).toEqual(date)
    expect(snapshot.entityId).toBe(parent.id)
    expect(snapshot.parentKind).toBe('person')
  })

  it('advances the locked version for ordinary replay, including when restoring an older snapshot', () => {
    const lockedVersion = new Date('2100-01-01T00:00:00.001Z')
    const restored = Object.assign(new CustomerContactPoint(), { entity: parent, updatedAt: lockedVersion })
    restoreContactPoint(restored, snapshot)
    expect(restored.updatedAt.getTime()).toBe(lockedVersion.getTime() + 1)
    const laterVersion = new Date(lockedVersion.getTime() + 100)
    restoreContactPoint(restored, snapshot, { previous: laterVersion })
    expect(restored.updatedAt.getTime()).toBe(laterVersion.getTime() + 1)
  })

  it('ignores only the update version when checking full content', () => {
    expect(contentEqualsSnapshot(row, { ...snapshot, updatedAt: new Date(0).toISOString() })).toBe(true)
    const changes: Partial<ContactPointSnapshot>[] = [
      { id: 'different' }, { entityId: 'different' }, { tenantId: 'different' }, { organizationId: 'different' },
      { kind: 'phone' }, { value: row.value.toLowerCase() }, { normalizedValue: null }, { type: null },
      { isPrimary: false }, { normalizationState: 'legacy_unparsed' }, { deliveryStatus: 'unknown' },
      { deliverySource: null }, { deliveryStatusAt: null }, { createdAt: new Date(0).toISOString() },
      { deletedAt: date.toISOString() },
    ]
    for (const change of changes) expect(contentEqualsSnapshot(row, { ...snapshot, ...change })).toBe(false)
  })
})

describe('public contact point shapes', () => {
  it('assigns explicit nulls, optional types, and the effective primary override without exposing provenance', () => {
    const typeEntry = { label: 'Work', icon: null, color: null }
    const item = serializeContactPointItem(row, { typeEntry, isPrimaryOverride: false })
    expect(item).toEqual({
      ...auditContactPointSummary(snapshot), entityId: row.entity.id, isPrimary: false, value: row.value,
      normalizedValue: row.normalizedValue, typeEntry,
    })
    expect(serializeContactPointItem(snapshot).typeEntry).toBeNull()
    expect(serializeChangedPoint({ ...snapshot, deletedAt: date.toISOString() }, 'deleted')).toMatchObject({
      deletedAt: date.toISOString(), change: 'deleted', typeEntry: null,
    })
  })

  it('includes exact projection spelling only for a projection change and omits contact values from summaries', () => {
    const input = { before: [snapshot], after: [{ ...snapshot, type: 'mobile' }] }
    const logs = buildContactPointLogSnapshots(input)
    expect(Object.keys(logs.snapshotBefore)).toEqual(['contactPoints'])
    const summary = logs.snapshotBefore.contactPoints[0]
    expect(Object.keys(summary).sort()).toEqual([
      'id', 'kind', 'type', 'isPrimary', 'normalizationState', 'deliveryStatus', 'deliveryStatusAt',
      'createdAt', 'updatedAt', 'deletedAt',
    ].sort())
    expect(JSON.stringify(logs)).not.toContain('example.com')
    expect(JSON.stringify(logs)).not.toContain('private-provenance')
    const projection = { kind: 'phone' as const, before: '+48 600 100 200', after: null }
    expect(buildContactPointLogSnapshots({ ...input, projection })).toEqual({
      snapshotBefore: { ...logs.snapshotBefore, primaryPhone: projection.before },
      snapshotAfter: { ...logs.snapshotAfter, primaryPhone: null },
    })
  })
})
