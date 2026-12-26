import type { EntityManager } from '@mikro-orm/postgresql'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { beginTransactionLifetime, completeTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { loadEntityChildIndexEntries, removeEntityChildren } from '../../../commands/entityChildren'
import { CustomerContactPoint, CustomerEntity } from '../../../data/entities'
import { emitCustomersEvent } from '../../../events'
import { emitContactPointEvents } from '../events'
import {
  assertCreateUndoSafe, assertDeleteRedoSafe, assertParentRestorable, authorizeAbsentParentRestore,
  encodeParentRestore, readParentRestore, removeParentContactPoints,
  restoreAbsentParentContactPoints, rethrowParentContactRestoreError, snapshotParentContactPoints,
} from '../parentSnapshots'
import { restoreContactPoint, snapshotContactPoint } from '../snapshots'
import type { ContactPointSnapshot } from '../types'

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../../../events', () => ({ emitCustomersEvent: jest.fn() }))

const guards = {
  child: jest.fn(async () => undefined),
  parent: jest.fn(async () => undefined),
  restore: jest.fn(async () => undefined),
}

const scope = { tenantId: 'tenant', organizationId: 'org' }
const date = '2026-10-22T00:00:00.001Z'
const updated = '2026-10-22T00:00:00.002Z'
const deleted = '2026-10-22T00:00:00.003Z'
const projection = { email: 'Primary@Example.org', phone: null }
const live: ContactPointSnapshot = {
  ...scope, id: 'primary', entityId: 'parent', parentKind: 'person', kind: 'email', type: 'work',
  value: projection.email, normalizedValue: projection.email.toLowerCase(), normalizationState: 'valid', isPrimary: true,
  deliveryStatus: 'bounced', deliveryStatusAt: date, deliverySource: 'private-source',
  createdAt: date, updatedAt: updated, deletedAt: null,
}
const tombstone: ContactPointSnapshot = {
  ...live, id: 'old', kind: 'phone', isPrimary: false, value: 'old extension', normalizedValue: null,
  normalizationState: 'legacy_unparsed', deletedAt: deleted, updatedAt: deleted,
}
const parent = Object.assign(new CustomerEntity(), {
  ...scope, id: live.entityId, kind: live.parentKind, primaryEmail: projection.email, primaryPhone: null,
})
const unavailable = new EncryptionUnavailableError()
const conflict = { status: 409 }
const replay = { status: 409, body: { error: 'customers.contactPoints.errors.replayConflict' } }
const missing = { status: 404, body: { error: 'customers.contactPoints.errors.notFound' } }
const read = jest.mocked(findWithDecryption<CustomerContactPoint>)

function storedRow(snapshot: ContactPointSnapshot) {
  const row = Object.assign(new CustomerContactPoint(), { entity: parent })
  restoreContactPoint(row, snapshot, { exact: true })
  return row
}

function readRows(rows: readonly ContactPointSnapshot[]) {
  read.mockImplementation(async (_em, _entity, where) => {
    const filter = where as { kind: string }
    return rows.filter(row => row.kind === filter.kind).map(storedRow)
  })
}

function manager() {
  const persisted: CustomerContactPoint[] = []
  const mock = {
    count: jest.fn(async () => 0),
    nativeDelete: jest.fn(async (_entity: unknown, where: { id?: { $in: string[] } }) => where.id?.$in.length ?? 0),
    getReference: jest.fn(() => parent),
    persist: jest.fn((row: CustomerContactPoint) => { persisted.push(row) }),
    flush: jest.fn(async () => undefined),
  }
  return { em: mock as unknown as EntityManager, mock, persisted }
}

beforeEach(() => {
  jest.clearAllMocks()
  readRows([])
})

describe('mixed-version parent replay', () => {
  const before = { entity: { id: parent.id, nextInteractionAt: date } }
  const options = { datePaths: ['before.entity.nextInteractionAt'] }

  it('preserves legacy payloads without contacts and revives dates after decoding a protected snapshot', async () => {
    const empty = { before, contactPoints: { version: 1 as const, rows: [], projection } }
    expect(encodeParentRestore(empty)).toEqual(empty)
    const snapshot = { before: { entity: { id: parent.id, nextInteractionAt: new Date(date) } } }
    await expect(readParentRestore({ snapshotBefore: before }, options)).resolves.toMatchObject(snapshot)
    const undo = encodeParentRestore({ before, contactPoints: { version: 1, rows: [live, tombstone], projection } })
    await expect(readParentRestore({ commandPayload: { undo } }, options)).resolves.toMatchObject(snapshot)
  })

  it('refuses missing, truncated and unknown-version child restores even when a public parent snapshot exists', async () => {
    const contacts = { version: 1 as const, rows: [live, tombstone], projection }
    const undo = encodeParentRestore({ before, contactPoints: contacts })
    for (const damaged of [
      { ...undo, contactPoints: undefined },
      { ...undo, contactPoints: { ...contacts, rows: [live] } },
      { ...undo, before: { ...undo.before, contactPointsVersion: 2 } },
    ]) {
      await expect(readParentRestore({ snapshotBefore: before, commandPayload: { undo: damaged } })).rejects.toMatchObject(replay)
    }
  })
})

describe('snapshots under the parent lock', () => {
  it('reads both complete scoped sets, including deleted rows, provenance and original versions', async () => {
    const { em } = manager()
    readRows([tombstone, live])
    expect(await snapshotParentContactPoints(em, parent)).toEqual([live, tombstone])
    for (const kind of ['email', 'phone']) {
      expect(read).toHaveBeenCalledWith(em, CustomerContactPoint, { ...scope, entity: parent.id, kind }, {
        refresh: true, orderBy: expect.anything(),
      }, scope)
    }
  })

  it('rejects unreadable tombstone provenance and preserves key-unavailable errors on a full read', async () => {
    const { em } = manager()
    readRows([{ ...tombstone, deliverySource: 'AAAAAAAAAAAAAAAA:AQ==:AAAAAAAAAAAAAAAAAAAAAA==:v1' }])
    const unreadable = { status: 500, body: { code: 'CONTACT_POINT_UNREADABLE' } }
    await expect(snapshotParentContactPoints(em, parent)).rejects.toMatchObject(unreadable)
    await expect(assertCreateUndoSafe(em, parent, [])).rejects.toMatchObject(unreadable)
    await expect(assertDeleteRedoSafe(em, parent, { rows: [], projection })).rejects.toMatchObject(unreadable)
    read.mockRejectedValueOnce(unavailable)
    await expect(snapshotParentContactPoints(em, parent)).rejects.toBe(unavailable)
  })

  it('uses the exact ID set including tombstones, row versions and deleted timestamps for create undo', async () => {
    const { em } = manager()
    readRows([])
    await assertCreateUndoSafe(em, parent, [])
    for (const current of [[], [tombstone], [live, tombstone], [{ ...live, id: 'replacement' }],
      [{ ...live, updatedAt: deleted }], [{ ...live, deletedAt: date }]]) {
      readRows(current)
      await expect(assertCreateUndoSafe(em, parent, [live])).rejects.toMatchObject(conflict)
    }
    readRows([{ ...tombstone, deletedAt: date }])
    await expect(assertCreateUndoSafe(em, parent, [tombstone])).rejects.toMatchObject(conflict)
    readRows([tombstone, live])
    await assertCreateUndoSafe(em, parent, [live, tombstone])
    await expect(assertCreateUndoSafe(em, parent, [live, live])).rejects.toMatchObject(conflict)
  })

  it('allows only version differences on delete redo and checks both original projection strings on legacy logs', async () => {
    const { em } = manager()
    const redo = (rows: ContactPointSnapshot[]) => assertDeleteRedoSafe(em, parent, { rows, projection })
    readRows([{ ...live, updatedAt: deleted }, tombstone])
    await redo([tombstone, live])
    for (const current of [[live], [live, tombstone, { ...live, id: 'extra' }], [{ ...live, id: 'replacement' }, tombstone],
      [{ ...live, deliverySource: null }, tombstone], [live, { ...tombstone, deletedAt: null }],
      [{ ...live, value: live.value.toLowerCase() }, tombstone]]) {
      readRows(current)
      await expect(redo([live, tombstone])).rejects.toMatchObject(conflict)
    }
    readRows([])
    await redo([])
    for (const changed of [{ ...parent, primaryEmail: 'primary@example.org' }, { ...parent, primaryPhone: '+48600123456' }]) {
      await expect(assertDeleteRedoSafe(em, changed as CustomerEntity, { rows: [], projection })).rejects.toMatchObject(conflict)
    }
    readRows([live])
    await expect(redo([])).rejects.toMatchObject(conflict)
  })
})

describe('parent removal and absent-parent restore', () => {
  it('removes all scoped rows explicitly and restores original IDs and exact timestamps without the ordinary limit', async () => {
    const { em, mock, persisted } = manager()
    const logs = [live, ...Array.from({ length: 60 }, (_, index) => ({ ...tombstone, id: 'old-' + index }))]
    const lifetime = beginTransactionLifetime(em)
    const removed = await removeParentContactPoints(em, parent, logs, guards)
    expect(mock.nativeDelete).toHaveBeenCalledWith(CustomerContactPoint, {
      ...scope, entity: parent.id, id: { $in: logs.map(row => row.id) },
    })
    emitContactPointEvents(em, {}, removed)
    const restored = await restoreAbsentParentContactPoints(em, logs, parent, guards)
    expect(persisted.map(row => snapshotContactPoint(row, parent.kind))).toEqual(logs)
    expect(mock.flush).toHaveBeenCalledTimes(1)
    emitContactPointEvents(em, {}, restored)
    expect(emitCustomersEvent).not.toHaveBeenCalled()
    await completeTransactionLifetime(em, lifetime, 'committed')
    expect(jest.mocked(emitCustomersEvent).mock.calls.map(([event, payload]) => [event, payload.id]))
      .toEqual([['customers.contact_point.deleted', live.id], ['customers.contact_point.created', live.id]])
  })

  it('avoids writes for an empty pre-release log and rejects foreign snapshots before any row is touched', async () => {
    const { em, mock } = manager()
    expect(await removeParentContactPoints(em, parent, [], guards)).toEqual([])
    expect(await restoreAbsentParentContactPoints(em, [], parent, guards)).toEqual([])
    for (const foreign of [{ entityId: 'other' }, { tenantId: 'other' }, { organizationId: 'other' }, { parentKind: 'company' as const }]) {
      const rows = [live, { ...tombstone, ...foreign }]
      await expect(removeParentContactPoints(em, parent, rows, guards)).rejects.toMatchObject(missing)
      await expect(restoreAbsentParentContactPoints(em, rows, parent, guards)).rejects.toMatchObject(missing)
      await expect(restoreAbsentParentContactPoints(em, rows, undefined, guards)).rejects.toMatchObject(missing)
    }
    expect(mock.nativeDelete).not.toHaveBeenCalled()
    expect(mock.persist).not.toHaveBeenCalled()
    expect(mock.flush).not.toHaveBeenCalled()
  })

  it('refuses to restore onto a parent that still holds any contact row, including for an empty log', async () => {
    const { em, mock } = manager()
    for (const rows of [[live, tombstone], []]) {
      mock.count.mockResolvedValueOnce(1)
      await expect(restoreAbsentParentContactPoints(em, rows, parent, guards)).rejects.toMatchObject(replay)
    }
    expect(mock.count).toHaveBeenCalledWith(CustomerContactPoint, { ...scope, entity: parent.id })
    expect(mock.persist).not.toHaveBeenCalled()
    expect(mock.flush).not.toHaveBeenCalled()
  })

  it('refuses a live parent only when the log restores contact rows', async () => {
    await expect(assertParentRestorable({ deletedAt: null }, [live])).rejects.toMatchObject(replay)
    await expect(assertParentRestorable({ deletedAt: null }, [])).resolves.toBeUndefined()
    await expect(assertParentRestorable({ deletedAt: new Date(deleted) }, [live])).resolves.toBeUndefined()
    await expect(assertParentRestorable(null, [live])).resolves.toBeUndefined()
  })

  it('maps primary-key claim collisions and preserves other database or encryption failures', async () => {
    const { em, mock } = manager()
    for (const constraint of ['customer_entities_pkey', 'customer_contact_points_pkey']) {
      for (const snapshots of [[live], []]) {
        await expect(rethrowParentContactRestoreError({ cause: { code: '23505', constraint } }, snapshots)).rejects.toMatchObject(replay)
      }
    }
    const primaryCollision = { code: '23505', constraint: 'customer_contact_points_primary_uniq' }
    await expect(rethrowParentContactRestoreError(primaryCollision, [])).rejects.toBe(primaryCollision)
    mock.flush.mockRejectedValueOnce({ cause: { code: '23505', constraint: 'customer_contact_points_pkey', detail: 'Key (id)=(old) already exists.' } })
    await expect(restoreAbsentParentContactPoints(em, [live, tombstone], parent, guards)).rejects.toMatchObject(replay)
    mock.flush.mockRejectedValueOnce({ code: '23505', constraint: 'customer_contact_points_primary_uniq' })
    await expect(restoreAbsentParentContactPoints(em, [live], parent, guards)).rejects.toMatchObject({
      status: 500, body: { code: 'CONTACT_POINT_PRIMARY_INVARIANT' },
    })
    for (const error of [unavailable, { code: '23505', constraint: 'other_unique' }]) {
      mock.flush.mockRejectedValueOnce(error)
      await expect(restoreAbsentParentContactPoints(em, [live], parent, guards)).rejects.toBe(error)
    }
  })
})

it('a competing restore waits for the winner and rolls back its entire batch on a conflicting ID', async () => {
  const committed = new Map<string, ContactPointSnapshot>()
  const winner = manager()
  const competitor = manager()
  const winnerCommitted = Promise.withResolvers<void>()
  const claimAttempted = Promise.withResolvers<void>()
  const winnerOnly = { ...tombstone, id: 'winner-only' }
  const competitorOnly = { ...tombstone, id: 'competitor-only' }
  winner.mock.flush.mockImplementationOnce(async () => {
    await claimAttempted.promise
    for (const row of winner.persisted) committed.set(row.id, snapshotContactPoint(row, parent.kind))
    winnerCommitted.resolve()
  })
  competitor.mock.flush.mockImplementationOnce(async () => {
    claimAttempted.resolve()
    await winnerCommitted.promise
    const staged = new Map(committed)
    for (const row of competitor.persisted) {
      if (staged.has(row.id)) {
        throw { code: '23505', constraint: 'customer_contact_points_pkey', detail: 'Key (id)=(' + row.id + ') already exists.' }
      }
      staged.set(row.id, snapshotContactPoint(row, parent.kind))
    }
    for (const [id, snapshot] of staged) committed.set(id, snapshot)
  })
  const results = await Promise.allSettled([
    restoreAbsentParentContactPoints(winner.em, [live, winnerOnly], parent, guards),
    restoreAbsentParentContactPoints(competitor.em, [competitorOnly, live], parent, guards),
  ])
  expect(results[0].status).toBe('fulfilled')
  expect(results[1]).toMatchObject({ status: 'rejected', reason: replay })
  expect([...committed.values()]).toEqual([live, winnerOnly])
  expect(winner.mock.flush).toHaveBeenCalledTimes(1)
  expect(competitor.mock.flush).toHaveBeenCalledTimes(1)
})

describe('absent-parent replay authorization', () => {
  const grants = jest.fn(async () => true)
  const resolve = jest.fn(() => ({ userHasAllFeaturesWithEntityManager: grants }))
  const visible = { tenantId: scope.tenantId, selectedId: 'current-org', filterIds: ['current-org', scope.organizationId], allowedIds: ['current-org', scope.organizationId] }
  const ctx: CommandRuntimeContext = {
    auth: { sub: 'actor', tenantId: scope.tenantId, orgId: 'current-org' },
    organizationScope: visible, organizationIds: visible.allowedIds, selectedOrganizationId: 'current-org',
    container: { resolve } as unknown as CommandRuntimeContext['container'],
  }
  const target = { ...scope, parentKind: 'person' as const, hasContactRows: true }
  const { em } = manager()

  it('preserves historical authorization and recognizes an unauthenticated system actor', async () => {
    await authorizeAbsentParentRestore(em, { ...ctx, auth: null }, { ...target, hasContactRows: false })
    await authorizeAbsentParentRestore(em, { ...ctx, auth: null, systemActor: true }, target)
    expect(resolve).not.toHaveBeenCalled()
  })

  it.each([['company', 'companies'], ['person', 'people']] as const)('checks both %s grants in the logged organization', async (parentKind, feature) => {
    await authorizeAbsentParentRestore(em, ctx, { ...target, parentKind })
    expect(grants).toHaveBeenCalledTimes(1)
    expect(grants).toHaveBeenCalledWith(em, 'actor', ['customers.' + feature + '.view', 'customers.' + feature + '.manage'], scope)
  })

  it('maps revoked access, missing services, scope mismatch and RBAC failures to the same 404', async () => {
    const report = jest.fn()
    const release = registerTelemetryErrorReporter(report)
    try {
      grants.mockResolvedValueOnce(false)
      await expect(authorizeAbsentParentRestore(em, { ...ctx, systemActor: true }, target)).rejects.toMatchObject(missing)
      expect(report).not.toHaveBeenCalled()
      grants.mockRejectedValueOnce(new Error('RBAC failed'))
      await expect(authorizeAbsentParentRestore(em, ctx, target)).rejects.toMatchObject(missing)
      expect(report).toHaveBeenCalledTimes(1)
      expect(report.mock.calls[0][1]).toMatchObject({ code: 'customers.contact_point_authorization_failed', attributes: scope })
    } finally {
      release()
    }
    resolve.mockImplementationOnce(() => { throw new Error('Unregistered service') })
    await expect(authorizeAbsentParentRestore(em, ctx, target)).rejects.toMatchObject(missing)
    await expect(authorizeAbsentParentRestore(em, { ...ctx, auth: null }, target)).rejects.toMatchObject(missing)
    await expect(authorizeAbsentParentRestore(em, ctx, { ...target, tenantId: 'other' })).rejects.toMatchObject(missing)
  })

  it('applies the tenant and organization scope to a system actor and to a user before any grant check', async () => {
    const system = { ...ctx, auth: null, systemActor: true }
    for (const denied of [
      { ctx: system, target: { ...target, tenantId: 'other' } },
      { ctx: { ...system, organizationScope: { ...visible, allowedIds: [] } }, target },
      { ctx: { ...system, organizationScope: { ...visible, allowedIds: ['current-org'] } }, target },
      { ctx: { ...system, organizationScope: null }, target },
      { ctx: { ...ctx, organizationScope: { ...visible, allowedIds: ['current-org'] } }, target },
    ]) {
      await expect(authorizeAbsentParentRestore(em, denied.ctx, denied.target)).rejects.toMatchObject(missing)
    }
    expect(resolve).not.toHaveBeenCalled()
  })
})

it('keeps contact points out of indexed child lookup and deletion', async () => {
  const { em, mock } = manager()
  await loadEntityChildIndexEntries(em, parent)
  await removeEntityChildren(em, parent)
  const readEntities = read.mock.calls.map(([, entity]) => entity)
  const deletedEntities = mock.nativeDelete.mock.calls.map(([entity]) => entity)
  expect(readEntities.length).toBeGreaterThan(0)
  expect(deletedEntities.length).toBeGreaterThan(0)
  expect(readEntities).not.toContain(CustomerContactPoint)
  expect(deletedEntities).not.toContain(CustomerContactPoint)
})
