import { beforeEach, describe, expect, it, jest } from '@jest/globals'
import type { EntityManager } from '@mikro-orm/postgresql'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerContactPoint, CustomerEntity } from '../../../data/entities'
import { reportContactPointUnreadable } from '../errors'
import {
  assertContactPointsReadable, describeContactPointState, ensureContactProjectionMaterialized, isKindReconciled,
  loadKindRows, reconcileKind,
} from '../reconcile'
import { onTransactionLifetimeComplete } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { emitCustomersEvent } from '../../../events'
import { emitContactPointEvents } from '../events'
import { applyTombstoneRetention } from '../retention'
import { advanceParentVersion } from '../versions'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../errors', () => ({
  contactPointUnreadable: jest.fn(async () => ({ status: 500, body: { code: 'CONTACT_POINT_UNREADABLE' } })),
  reportContactPointUnreadable: jest.fn(),
}))
jest.mock('../retention', () => ({ applyTombstoneRetention: jest.fn(async () => []) }))
jest.mock('../../../events', () => ({ emitCustomersEvent: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/shared/lib/commands/transaction-lifetime', () => ({
  ...jest.requireActual<typeof import('@open-mercato/shared/lib/commands/transaction-lifetime')>('@open-mercato/shared/lib/commands/transaction-lifetime'),
  onTransactionLifetimeComplete: jest.fn(),
}))
jest.mock('../versions', () => ({
  ...jest.requireActual<typeof import('../versions')>('../versions'), advanceParentVersion: jest.fn(),
}))

const guards = {
  child: jest.fn(async () => undefined),
  parent: jest.fn(async () => undefined),
  restore: jest.fn(async () => undefined),
}

const timestamp = new Date('2026-01-02T03:04:05.001Z')
const parent = Object.assign(new CustomerEntity(), {
  id: 'parent', kind: 'person' as const, organizationId: 'org', tenantId: 'tenant', updatedAt: timestamp,
})
const encrypted = 'AAAAAAAAAAAAAAAA:QQ==:AAAAAAAAAAAAAAAAAAAAAA==:v1'
const readPoints = jest.mocked(findWithDecryption<CustomerContactPoint>)

function point(id: string, value: string, isPrimary: boolean) {
  return Object.assign(new CustomerContactPoint(), {
    entity: parent, tenantId: parent.tenantId, organizationId: parent.organizationId, id, type: 'work',
    kind: 'email' as const, value, normalizedValue: value.toLowerCase(), isPrimary,
    deliveryStatus: 'bounced' as const, deliveryStatusAt: timestamp, deliverySource: 'private-provenance',
    createdAt: timestamp, updatedAt: timestamp, deletedAt: null,
  })
}

function setup(rows: CustomerContactPoint[]) {
  readPoints.mockImplementation(async (_em, _entity, where) => {
    const filter = where as { kind: string; id?: { $in: string[] }; deletedAt?: null }
    return rows.filter((row) => row.kind === filter.kind && (filter.deletedAt !== null || !row.deletedAt)
      && (!filter.id || filter.id.$in.includes(row.id)))
  })
  const livePrimaryCounts: number[] = []
  const manager = {
    create: jest.fn((_entity: unknown, data: Partial<CustomerContactPoint>) => {
      const row = Object.assign(new CustomerContactPoint(), { id: 'created-' + data.kind }, data)
      rows.push(row)
      return row
    }),
    flush: jest.fn(async () => {
      livePrimaryCounts.push(rows.filter((row) => row.kind === 'email' && !row.deletedAt && row.isPrimary).length)
    }),
  }
  return { em: manager as unknown as EntityManager, manager, livePrimaryCounts }
}

beforeEach(() => {
  jest.clearAllMocks()
  parent.primaryEmail = null
  parent.primaryPhone = null
})

describe('reconciliation', () => {
  it('creates a new unknown primary for each pending projection, advances the parent once, then converges', async () => {
    const { em } = setup([])
    parent.primaryEmail = '  A@Example.com '
    parent.primaryPhone = 'Legacy ext. 1'
    const changes = await ensureContactProjectionMaterialized(em, parent, ['phone', 'email'], { guards })
    expect(changes).toHaveLength(2)
    expect(changes[0]).toMatchObject({
      before: null, change: 'created', after: {
        kind: 'email', value: 'A@Example.com', normalizedValue: 'a@example.com', normalizationState: 'valid',
        isPrimary: true, deliveryStatus: 'unknown', deliverySource: null, deliveryStatusAt: null,
      },
    })
    expect(changes[1].after).toMatchObject({
      kind: 'phone', value: 'Legacy ext. 1', normalizedValue: null, normalizationState: 'legacy_unparsed',
    })
    expect(parent.primaryEmail).toBe('  A@Example.com ')
    expect(jest.mocked(advanceParentVersion).mock.calls).toEqual([[em, parent, timestamp]])
    expect(await ensureContactProjectionMaterialized(em, parent, ['email', 'phone'], { guards })).toEqual([])
    expect(advanceParentVersion).toHaveBeenCalledTimes(1)
  })

  it('demotes before promoting a match and keeps the health on both rows', async () => {
    const first = point('first', 'old@example.com', true)
    const second = point('second', 'New@Example.com', false)
    const { em, livePrimaryCounts } = setup([first, second])
    parent.primaryEmail = 'new@example.com'
    const changes = await ensureContactProjectionMaterialized(em, parent, ['email'], { parentVersion: 'caller', guards })
    expect(livePrimaryCounts).toEqual([0, 1])
    expect(changes.map(({ after }) => [after?.id, after?.isPrimary])).toEqual([['first', false], ['second', true]])
    for (const { before, after } of changes) {
      expect(after?.deliveryStatus).toBe('bounced')
      expect(after?.deliveryStatusAt).toBe(timestamp.toISOString())
      expect(after?.deliverySource).toBe('private-provenance')
      expect(Date.parse(after!.updatedAt)).toBeGreaterThan(Date.parse(before!.updatedAt))
    }
    expect(advanceParentVersion).not.toHaveBeenCalled()
  })

  it('promotes only the existing matching secondary when there is no primary', async () => {
    const row = point('secondary', 'work@example.com', false)
    const { em } = setup([row])
    parent.primaryEmail = row.value.toUpperCase()
    const result = await reconcileKind(em, parent, 'email', guards)
    expect(result).toHaveLength(1)
    expect(result[0].after).toMatchObject({ id: row.id, isPrimary: true, value: row.value, deliveryStatus: 'bounced' })
  })

  it('overwrites the prior primary in place and resets only its delivery metadata', async () => {
    const row = point('prior', 'old@example.com', true)
    const { em } = setup([row])
    parent.primaryEmail = 'replacement@example.com'
    const [change] = await reconcileKind(em, parent, 'email', guards)
    expect(change.before).toMatchObject({ id: row.id, value: 'old@example.com', deliveryStatus: 'bounced' })
    expect(change.after).toMatchObject({
      id: row.id, value: parent.primaryEmail, isPrimary: true, type: 'work', deliveryStatus: 'unknown',
      deliveryStatusAt: null, deliverySource: null, normalizationState: 'valid',
    })
  })

  it.each([true, false])('keeps plaintext in snapshots when a write hook leaves the managed value sealed (existing=%s)', async (exists) => {
    const stored = exists ? [point('primary', 'prior@example.com', true)] : []
    const { em, manager } = setup(stored)
    parent.primaryEmail = 'new@example.com'
    manager.flush.mockImplementationOnce(async () => {
      stored[0].value = encrypted
      stored[0].normalizedValue = encrypted
    })
    const [change] = await reconcileKind(em, parent, 'email', guards)
    expect(stored[0].value).toBe(encrypted)
    expect(change.after).toMatchObject({ id: stored[0].id, value: 'new@example.com', normalizedValue: 'new@example.com' })
    expect(change.before?.value ?? null).toBe(exists ? 'prior@example.com' : null)
  })

  it('soft-deletes the previous primary of a cleared projection, applies retention, and does not elect a substitute', async () => {
    const first = point('primary', 'primary@example.com', true)
    const second = point('secondary', 'secondary@example.com', false)
    const { em } = setup([first, second])
    const changes = await reconcileKind(em, parent, 'email', guards)
    expect(changes).toHaveLength(1)
    expect(changes[0]).toMatchObject({ change: 'deleted', after: { id: first.id, deletedAt: expect.any(String) } })
    expect(second.isPrimary).toBe(false)
    expect(jest.mocked(applyTombstoneRetention).mock.calls).toEqual([[em, parent, 'email', guards]])
    expect(await reconcileKind(em, parent, 'email', guards)).toEqual([])
  })

  it('keeps the tombstone version for the deletion event when retention purges the row it just deleted', async () => {
    const first = point('primary', 'primary@example.com', true)
    const { em } = setup([first])
    jest.mocked(applyTombstoneRetention).mockResolvedValueOnce([first.id])
    const [deleted] = await reconcileKind(em, parent, 'email', guards)
    expect(deleted).toMatchObject({ change: 'deleted', purged: true, before: { updatedAt: timestamp.toISOString() } })
    expect(deleted.after).toMatchObject({ id: first.id, deletedAt: deleted.after?.updatedAt })
    expect(deleted.after!.updatedAt > timestamp.toISOString()).toBe(true)
    const events = jest.mocked(emitCustomersEvent)
    emitContactPointEvents(em, {}, [deleted])
    expect(jest.mocked(onTransactionLifetimeComplete)).toHaveBeenCalledTimes(1)
    await jest.mocked(onTransactionLifetimeComplete).mock.calls[0][1]('committed')
    expect(events).toHaveBeenCalledWith('customers.contact_point.deleted', expect.objectContaining({
      id: first.id, updatedAt: deleted.after!.updatedAt,
    }), expect.anything())
  })

  it('makes no write on an empty requested list', async () => {
    parent.primaryPhone = '+48 600 100 200'
    const { em, manager } = setup([])
    expect(await ensureContactProjectionMaterialized(em, parent, [], { guards })).toEqual([])
    expect(findWithDecryption).not.toHaveBeenCalled()
    expect(manager.flush).not.toHaveBeenCalled()
    expect(advanceParentVersion).not.toHaveBeenCalled()
  })
})

describe('effective primary read', () => {
  it('recognizes equivalent legacy phone spellings', () => {
    const row = Object.assign(new CustomerContactPoint(), {
      ...point('primary', '+48600100200', true), kind: 'phone' as const,
    })
    parent.primaryPhone = '+48 600 100 200'
    expect(isKindReconciled(parent, 'phone', row)).toBe(true)
    const typeEntry = { label: 'Work', icon: null, color: null }
    expect(describeContactPointState(parent, 'phone', row, typeEntry)).toMatchObject({
      reconciliation: 'reconciled', primary: { id: row.id, pending: false, value: row.value, typeEntry },
    })
  })

  it('returns a pending stub for an overwrite, null for a cleared/blank field, and null for a reconciled empty kind', () => {
    const row = point('prior', 'prior@example.com', true)
    parent.primaryEmail = 'Next@Example.com'
    expect(describeContactPointState(parent, 'email', row)).toEqual({
      reconciliation: 'required', primary: { pending: true, id: null, kind: 'email', value: parent.primaryEmail },
    })
    parent.primaryEmail = '  '
    expect(describeContactPointState(parent, 'email', row)).toEqual({ reconciliation: 'required', primary: null })
    expect(describeContactPointState(parent, 'email', null)).toEqual({ reconciliation: 'reconciled', primary: null })
  })
})

describe('scoped decryption', () => {
  it('refuses to materialize a sealed projection and checks only the requested kind', async () => {
    const { em, manager } = setup([])
    parent.primaryPhone = encrypted
    await expect(reconcileKind(em, parent, 'email', guards)).resolves.toEqual([])
    await expect(reconcileKind(em, parent, 'phone', guards)).rejects.toMatchObject({ status: 500 })
    expect(reportContactPointUnreadable).toHaveBeenCalledWith(expect.anything(), {
      entityId: parent.id, tenantId: parent.tenantId, organizationId: parent.organizationId, kind: 'phone',
    })
    expect(manager.flush).not.toHaveBeenCalled()
  })

  it('honors read requirements for provenance and always checks both identity columns', async () => {
    const row = point('row', 'work@example.com', false)
    const context = { entityId: parent.id, tenantId: parent.tenantId, organizationId: parent.organizationId }
    row.deliverySource = encrypted
    await expect(assertContactPointsReadable([row], 'identity', context)).resolves.toBeUndefined()
    const error = { status: 500, body: { code: 'CONTACT_POINT_UNREADABLE' } }
    await expect(assertContactPointsReadable([row], 'full', context)).rejects.toMatchObject(error)
    expect(reportContactPointUnreadable).toHaveBeenCalledWith(expect.anything(), { ...context, contactPointId: row.id })
    row.normalizedValue = encrypted
    await expect(assertContactPointsReadable([row], 'identity', context)).rejects.toMatchObject(error)
    row.normalizedValue = 'work@example.com'
    row.value = encrypted
    await expect(assertContactPointsReadable([row], 'identity', context)).rejects.toMatchObject(error)
  })

  it('reads with tenant, organization, kind and parent predicates and stable ordering', async () => {
    const { em } = setup([])
    await loadKindRows(em, parent, 'email', { includeDeleted: true, need: 'full' })
    const scope = { tenantId: parent.tenantId, organizationId: parent.organizationId }
    expect(readPoints.mock.calls.at(-1)).toEqual([em, CustomerContactPoint, {
      ...scope, entity: parent.id, kind: 'email',
    }, { refresh: true, orderBy: { isPrimary: 'desc', createdAt: 'asc', id: 'asc' } }, scope])
    await loadKindRows(em, parent, 'phone', { includeDeleted: false })
    expect(readPoints.mock.calls.at(-1)).toEqual([em, CustomerContactPoint, {
      ...scope, entity: parent.id, kind: 'phone', deletedAt: null,
    }, expect.objectContaining({ exclude: ['deliverySource'] }), scope])
  })

  it('propagates unavailable-key and query errors unchanged', async () => {
    const { em } = setup([])
    for (const error of [new EncryptionUnavailableError(), new Error('query failed')]) {
      jest.mocked(findWithDecryption).mockRejectedValueOnce(error)
      await expect(reconcileKind(em, parent, 'email', guards)).rejects.toBe(error)
    }
    expect(reportContactPointUnreadable).not.toHaveBeenCalled()
  })

  it('checks full readability before writing a changed row and allows unreadable provenance on untouched siblings', async () => {
    const first = point('primary', 'first@example.com', true)
    const second = point('secondary', 'second@example.com', false)
    const { em, manager } = setup([first, second])
    second.deliverySource = encrypted
    parent.primaryEmail = 'other@example.com'
    await expect(reconcileKind(em, parent, 'email', guards)).resolves.toHaveLength(1)
    parent.primaryEmail = second.value
    const flushed = manager.flush.mock.calls.length
    await expect(reconcileKind(em, parent, 'email', guards)).rejects.toMatchObject({ status: 500 })
    expect(manager.flush.mock.calls).toHaveLength(flushed)
    expect(first.isPrimary).toBe(true)
  })
})
