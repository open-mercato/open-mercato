import type { EntityManager } from '@mikro-orm/postgresql'
import {
  beginTransactionLifetime, completeTransactionLifetime, onTransactionLifetimeComplete, type TransactionOutcome,
} from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { CustomerContactPoint, CustomerEntity } from '../../../data/entities'
import {
  applyLegacyContactProjection, classifyLegacyProjectionKeys, finishLegacyUpdate, planLegacyBridge,
  prepareLegacyUpdate, reconcileBeforeLegacyWrite, resolveLegacyUpdateReplay, stripUnchangedProjectionKeys,
  undoLegacyUpdate, validateLiveSiblingSet, withParentContactTransaction, writeLegacyUpdateProjections,
  type LegacyNormalizer, type LegacyUpdateReplay,
} from '../bridge'
import { buildContactPointIdentity } from '../canonical'
import type { ContactPointKind } from '../constants'
import { applyTombstoneRetention } from '../retention'
import { advanceParentVersion } from '../versions'
import * as reconciliation from '../reconcile'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('../retention', () => ({ applyTombstoneRetention: jest.fn(async () => []) }))
jest.mock('../versions', () => ({ ...jest.requireActual('../versions'), advanceParentVersion: jest.fn() }))

const guards = {
  child: jest.fn(async () => undefined),
  parent: jest.fn(async () => undefined),
  restore: jest.fn(async () => undefined),
}

const initial = new Date('2099-01-02T03:04:05.100Z')
const encrypted = 'AAAAAAAAAAAAAAAA:AQ==:AAAAAAAAAAAAAAAAAAAAAA==:v1'
const scope = { tenantId: 'tenant', organizationId: 'org' }
const personSpelling: LegacyNormalizer = (kind, value) =>
  (kind === 'email' ? value?.trim().toLowerCase() : value?.trim()) || null
const companySpelling: LegacyNormalizer = (_kind, value) => value?.trim() || null
const oldEmail = 'old@example.com'
const newEmail = 'new@example.com'
const read = jest.mocked(findWithDecryption<CustomerContactPoint>)

function setup() {
  const parent = Object.assign(new CustomerEntity(), {
    ...scope, id: 'parent', kind: 'company' as const, primaryEmail: null, primaryPhone: null, updatedAt: initial,
  }) as CustomerEntity
  const rows: CustomerContactPoint[] = []
  function add(id: string, value: string, isPrimary: boolean, kind: ContactPointKind = 'email') {
    const row = Object.assign(new CustomerContactPoint(), buildContactPointIdentity({ kind, value, allowLegacyUnparsed: true }), {
      ...scope, entity: parent, id, kind, isPrimary, type: 'work', deliveryStatus: 'bounced' as const, deliveryStatusAt: initial,
      deliverySource: 'private-provenance', createdAt: initial, updatedAt: initial, deletedAt: null,
    })
    rows.push(row)
    return row
  }
  read.mockImplementation(async (_em, entity, where) => {
    expect(entity).toBe(CustomerContactPoint)
    const filter = where as { kind: string; id?: { $in: string[] }; deletedAt?: null }
    expect(where).toMatchObject({ entity: parent.id, ...scope })
    return rows.filter(row => row.kind === filter.kind && (filter.deletedAt !== null || !row.deletedAt)
      && (!filter.id || filter.id.$in.includes(row.id)))
  })
  const primaryIds: string[][] = []
  const manager = {
    create: jest.fn((_entity: unknown, data: Partial<CustomerContactPoint>) => {
      const row = Object.assign(new CustomerContactPoint(), data)
      rows.push(row)
      return row
    }),
    remove: jest.fn((row: CustomerContactPoint) => rows.splice(rows.indexOf(row), 1)),
    flush: jest.fn(async () => {
      const primaries = rows.filter(row => row.kind === 'email' && row.isPrimary && !row.deletedAt).map(row => row.id)
      primaryIds.push(primaries)
      expect(primaries.length).toBeLessThanOrEqual(1)
    }),
  }
  const em = manager as unknown as EntityManager
  const apply = (value: string | null, kind: ContactPointKind = 'email', redoIds?: Partial<Record<ContactPointKind, string>>) =>
    applyLegacyContactProjection(em, parent, { kind, value, redoIds }, guards)
  async function update(input: { primaryEmail?: string | null; primaryPhone?: string | null }, replay?: LegacyUpdateReplay) {
    const prepared = await prepareLegacyUpdate(em, parent, input, companySpelling, replay, guards)
    writeLegacyUpdateProjections(parent, prepared)
    return finishLegacyUpdate(em, parent, prepared, guards)
  }
  return { em, manager, parent, rows, add, apply, update, primaryIds }
}

beforeEach(() => jest.clearAllMocks())
afterEach(() => jest.restoreAllMocks())

describe('legacy contact projection', () => {
  it('classifies only submitted keys whose stored spelling differs under the parent lock', () => {
    const parent = { primaryEmail: oldEmail, primaryPhone: 'ext. 22' }
    expect(classifyLegacyProjectionKeys(parent, { primaryEmail: ' OLD@EXAMPLE.COM ', primaryPhone: ' ext. 22 ' }, personSpelling)).toEqual([])
    expect(classifyLegacyProjectionKeys(parent, { primaryEmail: ' OLD@EXAMPLE.COM ' }, companySpelling)).toEqual(['email'])
    expect(classifyLegacyProjectionKeys(parent, { primaryPhone: null }, personSpelling)).toEqual(['phone'])
    expect(classifyLegacyProjectionKeys(parent, {}, personSpelling)).toEqual([])
  })

  it('materializes the old projection, then overwrites that same row and leaves the parent version to the caller', async () => {
    const { parent, rows, em, apply } = setup()
    parent.primaryEmail = oldEmail
    const repair = jest.spyOn(reconciliation, 'ensureContactProjectionMaterialized')
    const repaired = await reconcileBeforeLegacyWrite(em, parent, ['email'], guards)
    expect(repair).toHaveBeenCalledWith(em, parent, ['email'], { parentVersion: 'caller', guards })
    expect(advanceParentVersion).not.toHaveBeenCalled()
    const id = repaired[0].after!.id
    const transitions = [{ id, action: 'overwrite' }]
    expect(planLegacyBridge(rows, 'email', newEmail)).toEqual(transitions)
    parent.primaryEmail = newEmail
    const bridge = await apply(newEmail)
    expect(bridge.transitions).toEqual(transitions)
    expect(bridge.before).toEqual([repaired[0].after])
    expect(bridge.after[0]).toMatchObject({ id, value: newEmail, parentKind: 'company' })
    expect(Date.parse(bridge.after[0].updatedAt)).toBeGreaterThan(Date.parse(bridge.before[0].updatedAt))
    expect(guards.child).toHaveBeenNthCalledWith(1, { operation: 'create', id, kind: 'email', value: oldEmail, isPrimary: true })
    expect(guards.child).toHaveBeenNthCalledWith(2, { operation: 'update', id, value: newEmail })
  })

  it('preserves the exact stored value, version and health for a spelling-only change', async () => {
    const { add, rows, apply, manager } = setup()
    const primary = add('primary', oldEmail, true)
    expect(planLegacyBridge(rows, 'email', ' Old@EXAMPLE.COM ')).toEqual([])
    const result = await apply(' Old@EXAMPLE.COM ')
    expect(result).toEqual({ transitions: [], changes: [], before: [], after: [], createdIds: [], softDeletedIds: [] })
    expect(primary).toMatchObject({ value: oldEmail, deliveryStatus: 'bounced', deliveryStatusAt: initial, deliverySource: 'private-provenance', updatedAt: initial })
    expect(manager.flush).not.toHaveBeenCalled()
  })

  it('demotes before promoting a matching secondary, retaining both rows’ health and updating both versions', async () => {
    const { add, rows, apply, primaryIds, parent } = setup()
    add('primary', oldEmail, true)
    add('secondary', newEmail, false)
    const transitions = [{ id: 'primary', action: 'demote' }, { id: 'secondary', action: 'promote' }]
    expect(planLegacyBridge(rows, 'email', newEmail)).toEqual(transitions)
    const result = await apply(newEmail)
    expect(result.transitions).toEqual(transitions)
    expect(primaryIds).toEqual([[], ['secondary']])
    expect(parent.primaryEmail).toBeNull()
    for (const row of result.after) {
      expect(row).toMatchObject({ deliveryStatus: 'bounced', deliveryStatusAt: initial.toISOString(), deliverySource: 'private-provenance' })
      expect(Date.parse(row.updatedAt)).toBe(initial.getTime() + 1)
    }
    expect(result.changes.map(change => change.change)).toEqual(['updated', 'updated'])
  })

  it('promotes a match even when there is no primary', async () => {
    const { add, apply } = setup()
    add('only', newEmail, false)
    const result = await apply(newEmail)
    expect(result.transitions).toEqual([{ id: 'only', action: 'promote' }])
    expect(result.createdIds).toEqual([])
    expect(result.after[0]).toMatchObject({ id: 'only', isPrimary: true, deliveryStatus: 'bounced' })
  })

  it('resets health on overwrite while preserving ID, creation time and type', async () => {
    const { add, apply } = setup()
    add('primary', oldEmail, true)
    const { before, after } = await apply('New@Example.com')
    expect(before[0]).toMatchObject({ value: oldEmail, deliveryStatus: 'bounced' })
    expect(after[0]).toMatchObject({
      id: 'primary', type: 'work', createdAt: initial.toISOString(), value: 'New@Example.com', normalizedValue: newEmail,
      isPrimary: true, deliveryStatus: 'unknown', deliveryStatusAt: null, deliverySource: null,
    })
  })

  it('soft-deletes the primary and retains every secondary without electing a substitute', async () => {
    const { add, apply, em, parent, rows } = setup()
    add('primary', oldEmail, true)
    const secondary = add('secondary', newEmail, false)
    const transitions = [{ id: 'primary', action: 'soft-delete' }]
    expect(planLegacyBridge(rows, 'email', null)).toEqual(transitions)
    const result = await apply(null)
    expect(result.transitions).toEqual(transitions)
    expect(result.softDeletedIds).toEqual(['primary'])
    expect(result.changes[0]).toMatchObject({ change: 'deleted', after: { id: 'primary', deletedAt: result.after[0].updatedAt } })
    expect(applyTombstoneRetention).toHaveBeenCalledWith(em, parent, 'email', guards)
    expect(secondary).toMatchObject({ isPrimary: false, deletedAt: null, updatedAt: initial })
    expect((await apply(null)).transitions).toEqual([])
  })

  it('keeps an unparsed legacy phone and reuses a logged ID on creation', async () => {
    const { apply, rows } = setup()
    const phone = '0048 / extension  7'
    const plan = [{ id: null, action: 'create' }]
    expect(planLegacyBridge(rows, 'phone', phone)).toEqual(plan)
    const result = await apply(phone, 'phone', { phone: 'original' })
    expect(result.transitions).toEqual(plan)
    expect(result.createdIds).toEqual(['original'])
    expect(result.before).toEqual([])
    expect(result.after[0]).toMatchObject({
      id: 'original', kind: 'phone', normalizationState: 'legacy_unparsed', value: phone, normalizedValue: null,
      deliveryStatus: 'unknown', deliverySource: null, deliveryStatusAt: null, ...scope,
    })
  })

  it('creates, changes and clears a primary beside 50 secondaries', async () => {
    const { rows, add, update, parent } = setup()
    for (let index = 0; index < 50; index++) add(String(index), `point${index}@example.com`, false)
    await update({ primaryEmail: oldEmail })
    expect(parent.primaryEmail).toBe(oldEmail)
    expect(rows.filter(row => !row.deletedAt)).toHaveLength(51)
    await update({ primaryEmail: newEmail })
    expect(parent.primaryEmail).toBe(newEmail)
    await update({ primaryEmail: null })
    expect(parent.primaryEmail).toBeNull()
    expect(rows.filter(row => !row.deletedAt)).toHaveLength(50)
    expect(guards.child).toHaveBeenCalledTimes(3)
    expect(guards.child).toHaveBeenLastCalledWith({ operation: 'delete', id: rows.find(row => row.deletedAt)?.id })
  })

  it('reads identity only for siblings and checks provenance on every row entering the log', async () => {
    const { add, apply, manager } = setup()
    add('phone', 'extension', true, 'phone').value = encrypted
    const secondary = add('secondary', newEmail, false)
    secondary.deliverySource = encrypted
    const error = { status: 500, body: { code: 'CONTACT_POINT_UNREADABLE' } }
    await expect(apply(newEmail)).rejects.toMatchObject(error)
    expect(manager.flush).not.toHaveBeenCalled()
    await expect(apply(oldEmail)).resolves.toMatchObject({ transitions: [{ action: 'create', id: null }] })
    secondary.value = encrypted
    await expect(apply(null)).rejects.toMatchObject(error)
  })

  it('propagates unavailable-key errors unchanged before a write', async () => {
    const { manager, apply } = setup()
    const error = new EncryptionUnavailableError()
    read.mockRejectedValueOnce(error)
    await expect(apply(newEmail)).rejects.toBe(error)
    expect(manager.create).not.toHaveBeenCalled()
    expect(manager.flush).not.toHaveBeenCalled()
  })
})

describe('parent update replay', () => {
  it('restores a post-reconciliation row with a fresh version and redoes the overwrite under its original ID', async () => {
    const { em, rows, parent, update } = setup()
    parent.primaryEmail = oldEmail
    const { log } = await update({ primaryEmail: newEmail })
    const { reconciled, bridged } = log.kinds.email!
    expect(reconciled.before).toEqual([])
    expect(reconciled.after).toEqual(bridged.before)
    const id = rows[0].id
    const undone = await undoLegacyUpdate(em, parent, log.kinds, guards)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id, value: oldEmail })
    expect(parent.primaryEmail).toBe(oldEmail)
    expect(Date.parse(undone[0].after!.updatedAt)).toBeGreaterThan(Date.parse(bridged.after[0].updatedAt))
    const { log: nextLog, changes } = await update({ primaryEmail: newEmail }, log.kinds)
    expect(changes).toHaveLength(1)
    expect(nextLog.kinds.email!.reconciled).toEqual({ before: [], after: [] })
    expect(nextLog.kinds.email!.bridged.after[0].id).toBe(id)
    await undoLegacyUpdate(em, parent, nextLog.kinds, guards)
    expect(parent.primaryEmail).toBe(oldEmail)
  })

  it('omits a legacy primary clear whose tombstone retention purged at once from the post-state and refuses its undo', async () => {
    const { em, add, parent, update } = setup()
    parent.primaryEmail = oldEmail
    add('old', oldEmail, true)
    jest.mocked(applyTombstoneRetention).mockResolvedValueOnce(['old'])
    const { log, changes } = await update({ primaryEmail: null })
    const { bridged } = log.kinds.email!
    expect(bridged).toMatchObject({ softDeletedIds: ['old'], purgedIds: ['old'], after: [] })
    expect(bridged.before.map(row => row.id)).toEqual(['old'])
    expect(changes).toEqual([expect.objectContaining({ change: 'deleted', purged: true, after: expect.objectContaining({ id: 'old' }) })])
    await expect(undoLegacyUpdate(em, parent, log.kinds, guards)).rejects.toMatchObject({ status: 409 })
    expect(parent.primaryEmail).toBeNull()
  })

  it('undoes a promotion without violating the live-primary index at any flush', async () => {
    const { em, add, parent, update, primaryIds } = setup()
    parent.primaryEmail = oldEmail
    add('old', oldEmail, true)
    add('new', newEmail, false)
    const { log } = await update({ primaryEmail: newEmail })
    await undoLegacyUpdate(em, parent, log.kinds, guards)
    expect(primaryIds.at(-1)).toEqual(['old'])
    expect(parent.primaryEmail).toBe(oldEmail)
  })

  it('rejects duplicate identities and multiple live primaries in a proposed sibling set', async () => {
    const { add } = setup()
    const primary = add('current', oldEmail, true)
    await expect(validateLiveSiblingSet([primary, add('other', newEmail, true)])).rejects.toMatchObject({ status: 409 })
    await expect(validateLiveSiblingSet([primary, add('duplicate', oldEmail.toUpperCase(), false)])).rejects.toMatchObject({ status: 409 })
  })

  it('refuses undo when a new sibling would duplicate the restored value; refuses redo when a new match changes the plan', async () => {
    const { em, parent, rows, add, update } = setup()
    parent.primaryEmail = oldEmail
    const { log } = await update({ primaryEmail: newEmail })
    const duplicate = add('old-copy', oldEmail, false)
    await expect(undoLegacyUpdate(em, parent, log.kinds, guards)).rejects.toMatchObject({ status: 409 })
    expect(parent.primaryEmail).toBe(newEmail)
    expect(rows[0].value).toBe(newEmail)
    rows.splice(rows.indexOf(duplicate), 1)
    await undoLegacyUpdate(em, parent, log.kinds, guards)
    add('new-copy', newEmail, false)
    await expect(update({ primaryEmail: newEmail }, log.kinds)).rejects.toMatchObject({ status: 409 })
    expect(rows[0].value).toBe(oldEmail)
    expect(parent.primaryEmail).toBe(oldEmail)
  })

  it('revives a cleared primary; a purged tombstone fails its version fence', async () => {
    const { em, parent, rows, add, update } = setup()
    parent.primaryEmail = oldEmail
    add('primary', oldEmail, true)
    const { log } = await update({ primaryEmail: null })
    expect((await undoLegacyUpdate(em, parent, log.kinds, guards))[0].change).toBe('created')
    const redo = await update({ primaryEmail: null }, log.kinds)
    rows.length = 0
    await expect(undoLegacyUpdate(em, parent, redo.log.kinds, guards)).rejects.toMatchObject({ status: 409 })
    expect(parent.primaryEmail).toBeNull()
  })

  it('hard-deletes only the created row on undo and gives it the same ID on redo', async () => {
    const { em, rows, parent, update } = setup()
    const { log } = await update({ primaryEmail: oldEmail })
    const id = rows[0].id
    await undoLegacyUpdate(em, parent, log.kinds, guards)
    expect(rows).toHaveLength(0)
    await update({ primaryEmail: oldEmail }, log.kinds)
    expect(rows[0].id).toBe(id)
  })

  it('checks both projection and row fences across all requested kinds before applying undo or redo', async () => {
    const { em, manager, parent, rows, update } = setup()
    parent.primaryEmail = oldEmail
    parent.primaryPhone = 'ext 1'
    const input = { primaryEmail: newEmail, primaryPhone: 'ext 2' }
    const { log } = await update(input)
    manager.flush.mockClear()
    parent.primaryPhone = 'other'
    await expect(undoLegacyUpdate(em, parent, log.kinds, guards)).rejects.toMatchObject({ status: 409 })
    parent.primaryPhone = 'ext 2'
    const phone = rows.find(row => row.kind === 'phone')!
    const version = phone.updatedAt
    phone.updatedAt = new Date(version.getTime() + 1)
    await expect(undoLegacyUpdate(em, parent, log.kinds, guards)).rejects.toMatchObject({ status: 409 })
    expect(manager.flush).not.toHaveBeenCalled()
    phone.updatedAt = version
    await undoLegacyUpdate(em, parent, log.kinds, guards)
    manager.flush.mockClear()
    phone.deliverySource = 'changed'
    await expect(update(input, log.kinds)).rejects.toMatchObject({ status: 409 })
    expect(manager.flush).not.toHaveBeenCalled()
    expect(parent.primaryEmail).toBe(oldEmail)
  })

  it('attributes historical changes using the stored spelling and redo envelope; recorded empty deltas take precedence', () => {
    const before = { primaryEmail: oldEmail, primaryPhone: 'same' }
    const after = { primaryEmail: newEmail, primaryPhone: 'same' }
    const input = { primaryEmail: ' NEW@example.com ', primaryPhone: 'same', displayName: 'New name' }
    const replay = resolveLegacyUpdateReplay(undefined, before, after, { __redoInput: input }, personSpelling)
    expect(replay).toEqual({ email: { projection: { before: oldEmail, after: newEmail } } })
    expect(stripUnchangedProjectionKeys(input, replay)).toEqual({ primaryEmail: input.primaryEmail, displayName: 'New name' })
    expect(resolveLegacyUpdateReplay(undefined, before, after, input, companySpelling)).toEqual({})
    expect(resolveLegacyUpdateReplay({ version: 1, kinds: {} }, before, after, input, personSpelling)).toEqual({})
    expect(resolveLegacyUpdateReplay(undefined, before, after, { displayName: 'a' }, personSpelling)).toEqual({})
  })

  it('replays a historical write on a legacy-only record in either direction', async () => {
    const { em, parent, rows, update } = setup()
    parent.primaryEmail = newEmail
    const replay = { email: { projection: { before: oldEmail, after: newEmail } } }
    const changes = await undoLegacyUpdate(em, parent, replay, guards)
    expect(changes.map(change => change.change)).toEqual(['created', 'updated'])
    expect(rows[0].value).toBe(oldEmail)
    rows.length = 0
    await update({ primaryEmail: newEmail }, replay)
    expect(rows[0].value).toBe(newEmail)
  })
})

describe('withParentContactTransaction', () => {
  it('refuses an ambient transaction it cannot observe the outcome of', async () => {
    const transactional = jest.fn()
    const em = { isInTransaction: () => true, transactional } as unknown as EntityManager
    await expect(withParentContactTransaction(em, async () => 'done')).rejects.toThrow('[internal]')
    expect(transactional).not.toHaveBeenCalled()
  })

  it.each(['committed', 'rolled_back'] as const)('publishes nested writes only with the outer outcome and drops a rolled-back savepoint (%s)', async (outcome: TransactionOutcome) => {
    const baseEm = {
      isInTransaction: () => true,
      transactional: async <Result>(work: (em: EntityManager) => Promise<Result>) => work({} as EntityManager),
    } as unknown as EntityManager
    const published: string[] = []
    const announce = (eventEm: EntityManager, name: string) => onTransactionLifetimeComplete(eventEm, (completed) => {
      if (completed === 'committed') published.push(name)
    })
    await (async () => {
      await Promise.resolve()
      const lifetime = beginTransactionLifetime(baseEm)
      await expect(withParentContactTransaction(baseEm, async (_em, eventEm) => {
        announce(eventEm, 'rolled-back savepoint')
        throw new Error('[internal] nested failure')
      })).rejects.toThrow('[internal] nested failure')
      await expect(withParentContactTransaction(baseEm, async (_em, eventEm) => {
        announce(eventEm, 'released savepoint')
        return 'done'
      })).resolves.toBe('done')
      expect(published).toEqual([])
      await completeTransactionLifetime(baseEm, lifetime, outcome)
    })()
    expect(published).toEqual(outcome === 'committed' ? ['released savepoint'] : [])
  })

  it('refuses a nested transaction that hands back the outer manager instead of a savepoint fork', async () => {
    const baseEm = {
      isInTransaction: () => true,
      transactional: async <Result>(work: (em: EntityManager) => Promise<Result>) => work(baseEm),
    } as unknown as EntityManager
    const work = jest.fn(async () => 'done')
    await (async () => {
      await Promise.resolve()
      const lifetime = beginTransactionLifetime(baseEm)
      await expect(withParentContactTransaction(baseEm, work)).rejects.toThrow('[internal]')
      await completeTransactionLifetime(baseEm, lifetime, 'committed')
    })()
    expect(work).not.toHaveBeenCalled()
  })

  it('runs its own transaction when none is active', async () => {
    const em = {
      isInTransaction: () => false,
      transactional: async (work: (inner: EntityManager) => Promise<string>) => work(em),
    } as unknown as EntityManager
    await expect(withParentContactTransaction(em, async () => 'done')).resolves.toBe('done')
  })
})
