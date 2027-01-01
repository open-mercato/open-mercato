import { randomUUID } from 'node:crypto'
import { asValue, createContainer } from 'awilix'
import { LockMode } from '@mikro-orm/core'
import { commandRegistry, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { CustomerCompanyProfile, CustomerContactPoint, CustomerEntity } from '../../data/entities'
import { emitCustomersEvent } from '../../events'
import { lockCompanyHierarchy } from '../../lib/companyHierarchy'
import type { ParentContactLog } from '../../lib/contactPoints/bridge'
import type { ContactPointSnapshot } from '../../lib/contactPoints/types'
import '../companies'

jest.mock('../../events', () => ({ emitCustomersEvent: jest.fn() }))
jest.mock('../../lib/companyHierarchy', () => ({
  lockCompanyHierarchy: jest.fn(async () => undefined),
  assertValidCompanyParent: jest.fn(async () => undefined),
}))
jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots'),
  loadCustomFieldSnapshot: async () => ({}),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: Store, ...args: Parameters<Store['find']>) => em.find(...args),
  findOneWithDecryption: (em: Store, ...args: Parameters<Store['findOne']>) => em.findOne(...args),
}))

type Op = 'create' | 'update' | 'delete'
type Input = Record<string, unknown>
type Row = CustomerContactPoint | CustomerEntity | CustomerCompanyProfile
type Model = typeof CustomerContactPoint | typeof CustomerEntity | typeof CustomerCompanyProfile
const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const clock = new Date('2026-02-01T10:11:12.000Z')
const original = 'Original@Example.org'
const changed = 'Changed@Example.org'
const privateSource = 'private-delivery-source'
const hidden = 'secondary-only@example.org'
const sealed = 'AAAAAAAAAAAAAAAA:AQ==:AAAAAAAAAAAAAAAAAAAAAA==:v1'
const contactEvents = jest.mocked(emitCustomersEvent)
const command = (op: Op) => commandRegistry.get<Input, { entityId: string }>(`customers.companies.${op}`)!

class Store {
  entity: CustomerEntity | null = null
  profile: CustomerCompanyProfile | null = null
  rows: CustomerContactPoint[] = []
  lockedRead?: () => void
  pointReadError?: Error
  pointWriteError?: Error
  private pendingPointInsert = false
  private checkpoint?: { entity: CustomerEntity | null; profile: CustomerCompanyProfile | null; rows: CustomerContactPoint[] }
  fork = () => this
  isInTransaction = () => this.checkpoint !== undefined
  begin = jest.fn(async () => {
    this.checkpoint = structuredClone({ entity: this.entity, profile: this.profile, rows: this.rows })
  })
  commit = jest.fn(async () => { this.checkpoint = undefined })
  rollback = jest.fn(async () => {
    Object.assign(this, this.checkpoint)
    this.pendingPointInsert = false
    this.checkpoint = undefined
  })
  transactional = async <Result>(work: (em: Store) => Promise<Result>) => {
    await this.begin()
    try {
      const result = await work(this)
      await this.flush()
      await this.commit()
      return result
    } catch (error) {
      await this.rollback()
      throw error
    }
  }
  create = (model: Model, fields: object) => {
    const row = Object.assign(new model(), {
      id: randomUUID(), createdAt: new Date(clock), updatedAt: new Date(clock), deletedAt: null,
    }, fields)
    if (row instanceof CustomerContactPoint) this.persist(row)
    return row
  }
  persist = (row: Row) => {
    if (row === this.entity || row === this.profile || this.rows.includes(row as CustomerContactPoint)) return
    if (row instanceof CustomerEntity) this.entity = row
    if (row instanceof CustomerCompanyProfile) this.profile = row
    if (row instanceof CustomerContactPoint) {
      this.pendingPointInsert = true
      if (this.rows.some(point => point.id === row.id)) {
        throw Object.assign(new Error('Primary key conflict'), { code: '23505', constraint: 'customer_contact_points_pkey' })
      }
      this.rows.push(row)
    }
  }
  flush = jest.fn(async () => {
    if (this.pendingPointInsert && this.pointWriteError) throw this.pointWriteError
    this.pendingPointInsert = false
  })
  remove = (row: Row) => {
    if (row.id === this.entity?.id) this.entity = null
    else this.rows = this.rows.filter(point => point.id !== row.id)
  }
  count = async () => 0
  getReference = (_model: Model, id: string) => ({ id })
  createQueryBuilder = () => ({
    select() { return this }, where() { return this }, orderBy() { return this }, offset() { return this },
    async execute() { return [] },
  })
  findOne = jest.fn(async (model: unknown, _where: object, options?: { lockMode?: LockMode; refresh?: boolean }) => {
    if (model === Organization) return { id: scope.organizationId }
    if (model === CustomerEntity) {
      if (options?.lockMode) this.lockedRead?.()
      return this.entity
    }
    return model === CustomerCompanyProfile ? this.profile : null
  })
  find = jest.fn(async (model: unknown, where: Input, _options?: object) => {
    if (model !== CustomerContactPoint) return []
    if (this.pointReadError) throw this.pointReadError
    return this.rows.filter(row => Object.entries(where).every(([key, condition]) => {
      const value = key === 'entity' ? row.entity.id : Reflect.get(row, key)
      if (typeof condition === 'object' && condition !== null) {
        if ('$in' in condition && Array.isArray(condition.$in)) return condition.$in.includes(value)
        if ('$ne' in condition) return condition.$ne !== value
      }
      return condition === value
    }))
  })
  nativeUpdate = jest.fn()
  nativeDelete = async (model: unknown, where: Input) => {
    if (model === CustomerCompanyProfile) this.profile = null
    const removed = await this.find(model, where)
    this.rows = this.rows.filter(row => !removed.includes(row))
    return removed.length
  }
  seed(value: string, fields: Partial<CustomerContactPoint> = {}) {
    const row = Object.assign(new CustomerContactPoint(), {
      ...scope, id: randomUUID(), entity: this.entity!, kind: 'email', type: null, value, normalizedValue: value.toLowerCase(),
      normalizationState: 'valid', isPrimary: false, deliveryStatus: 'unknown', deliveryStatusAt: null,
      deliverySource: null, createdAt: new Date(clock), updatedAt: new Date(clock), deletedAt: null,
    }, fields)
    this.rows.push(row)
    return row
  }
}

function fixture() {
  const store = new Store()
  const checkFeatures = jest.fn().mockResolvedValue(true)
  const ctx: CommandRuntimeContext = {
    container: createContainer().register({
      em: asValue(store),
      rbacService: asValue({ userHasAllFeaturesWithEntityManager: checkFeatures }),
      eventBus: asValue({ emitEvent: jest.fn().mockResolvedValue(undefined) }),
      dataEngine: asValue({ markOrmEntityChange: jest.fn(), flushOrmEntityChanges: jest.fn().mockResolvedValue(undefined) }),
    }),
    auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
    organizationScope: null, organizationIds: [scope.organizationId], selectedOrganizationId: scope.organizationId,
  }
  async function run(op: Op, input: Input, source?: CommandUndoLogEntry) {
    const handler = command(op)
    const snapshots = await handler.prepare?.(input, ctx) ?? {}
    const result = source ? await handler.redo!({ ctx, input, logEntry: source }) : await handler.execute(input, ctx)
    const after = await handler.captureAfter?.(input, result, ctx)
    const log = await handler.buildLog!({ ctx, input, result, snapshots: { ...snapshots, after } })
    const logEntry: CommandUndoLogEntry = { ...log, commandPayload: { __redoInput: input, ...log?.payload as object } }
    return { result, logEntry }
  }
  const undo = (op: Op, source: CommandUndoLogEntry) =>
    command(op).undo!({ input: source.commandPayload as Input, ctx, logEntry: source })
  const create = (input: Input = {}) => run('create', { ...scope, displayName: 'Company', ...input })
  const update = (input: Input) => run('update', { id: store.entity!.id, ...input })
  const remove = () => run('delete', { body: { id: store.entity!.id } })
  return { store, create, update, remove, undo, run, ctx, checkFeatures }
}

function childEventIds(action: string) {
  return contactEvents.mock.calls.filter(([event]) => event === `customers.contact_point.${action}`)
    .map(([, payload]) => (payload as { id: string }).id).sort()
}

afterEach(() => jest.clearAllMocks())

it('creates primary email and phone with private replay data and value-free events after commit', async () => {
  const fixtureState = fixture()
  const { store } = fixtureState
  const created = await fixtureState.create({ primaryEmail: original, primaryPhone: '+48 600 100 200' })
  const ids = store.rows.map(row => row.id).sort()
  expect(store.entity).toMatchObject({ primaryEmail: original, primaryPhone: '+48 600 100 200' })
  expect(store.rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'email', isPrimary: true, value: original }),
    expect.objectContaining({ kind: 'phone', isPrimary: true, value: '+48600100200' }),
  ]))
  expect(Object.keys(created.result).sort()).toEqual(['companyId', 'entityId', 'relationshipTypes'])
  expect(created.result).toMatchObject({ relationshipTypes: { before: [], after: [], changed: false } })
  expect(created.logEntry.snapshotAfter).not.toHaveProperty('contactPoints')
  expect(created.logEntry.snapshotAfter).toHaveProperty('entity.id', created.result.entityId)
  const legacyRedo = resolveRedoSnapshot(created.logEntry)
  expect(legacyRedo).toMatchObject({ contactPointsVersion: 1, count: 2 })
  expect(legacyRedo).not.toHaveProperty('entity')
  expect(extractUndoPayload<{ contactPoints: ParentContactLog }>(created.logEntry)?.contactPoints)
    .toMatchObject({ version: 1, created: expect.any(Array) })
  expect(childEventIds('created')).toEqual(ids)
  expect(contactEvents.mock.invocationCallOrder[0]).toBeGreaterThan(store.commit.mock.invocationCallOrder[0])
  expect(Object.keys(contactEvents.mock.calls[0][1] as object).sort())
    .toEqual(['entityId', 'id', 'kind', 'organizationId', 'tenantId', 'updatedAt'])
  await fixtureState.undo('create', created.logEntry)
  expect(store.entity).toBeNull()
  expect(childEventIds('deleted')).toEqual(ids)
  const redo = await fixtureState.run('create', {}, created.logEntry)
  expect(store.rows.map(row => row.id).sort()).toEqual(ids)
  expect(childEventIds('created')).toEqual([...ids, ...ids].sort())
  store.seed(hidden)
  await expect(fixtureState.undo('create', redo.logEntry)).rejects.toMatchObject({ status: 409 })
  expect(store.rows).toHaveLength(3)
})

it('classifies under a refreshed row lock after the hierarchy lock and shares the company lock for unrelated writes', async () => {
  const { store, create, update, ctx } = fixture()
  await create({ primaryEmail: original })
  store.findOne.mockClear()
  store.find.mockClear()
  await update({ legalName: 'Company Ltd' })
  expect(store.findOne.mock.calls.filter(([model, , options]) =>
    model === CustomerEntity && options?.lockMode === LockMode.PESSIMISTIC_WRITE && options.refresh)).toHaveLength(1)
  expect(store.find.mock.calls.some(([model]) => model === CustomerContactPoint)).toBe(false)
  store.findOne.mockClear()
  store.lockedRead = () => {
    store.entity!.primaryEmail = changed
    Object.assign(store.rows[0], { value: changed, normalizedValue: changed.toLowerCase() })
  }
  ctx.request = new Request('https://example.test', { headers: { 'x-om-ext-optimistic-lock-expected-updated-at': store.entity!.updatedAt.toISOString() } })
  const saved = await update({ parentCompanyId: randomUUID(), primaryEmail: original })
  const rowLock = store.findOne.mock.calls.findIndex(([model, , options]) =>
    model === CustomerEntity && options?.lockMode === LockMode.PESSIMISTIC_WRITE && options.refresh)
  expect(rowLock).toBeGreaterThanOrEqual(0)
  expect(store.findOne.mock.calls.slice(0, rowLock).filter(([model]) => model === CustomerEntity).at(-1)?.[2])
    .toEqual({ fields: ['id', 'tenantId', 'organizationId'] })
  expect(jest.mocked(lockCompanyHierarchy).mock.invocationCallOrder[0]).toBeLessThan(store.findOne.mock.invocationCallOrder[rowLock])
  expect(extractUndoPayload<{ contactPoints: ParentContactLog }>(saved.logEntry)?.contactPoints)
    .toMatchObject({ kinds: { email: { projection: { before: changed, after: original } } } })
})

it('returns the translated not-found when the company is deleted before the projection lock', async () => {
  const { store, create, update } = fixture()
  await create({ primaryEmail: original })
  store.lockedRead = () => { store.entity = null }
  await expect(update({ primaryEmail: changed }))
    .rejects.toMatchObject({ status: 404, body: { error: 'customers.errors.company_not_found' } })
  expect(store.rows.map(row => row.value)).toEqual([original])
})

it('reconciles once, keeps the repaired row on undo, and issues a fresh fence on redo', async () => {
  const { create, store, update, undo, run } = fixture()
  await create()
  store.entity!.primaryEmail = original
  await update({ primaryEmail: original })
  expect(store.rows).toHaveLength(0)
  const input = { id: store.entity!.id, primaryEmail: changed }
  const saved = await update(input)
  const row = store.rows[0]
  expect(row.value).toBe(changed)
  expect(extractUndoPayload<{ contactPoints: ParentContactLog }>(saved.logEntry)?.contactPoints).toMatchObject({
    kinds: { email: { reconciled: { before: [], after: [{ id: row.id, value: original }] },
      bridged: { before: [{ id: row.id, value: original }], after: [{ id: row.id, value: changed }] } } },
  })
  await undo('update', saved.logEntry)
  expect(store.rows).toMatchObject([{ id: row.id, value: original }])
  const redone = await run('update', input, saved.logEntry)
  expect(row.value).toBe(changed)
  expect(store.entity!.primaryEmail).toBe(changed)
  row.updatedAt = new Date(row.updatedAt.getTime() + 1)
  await expect(undo('update', redone.logEntry)).rejects.toMatchObject({ status: 409 })
  expect(store.rows).toMatchObject([{ id: row.id, value: changed }])
})

it.each(['undo', 'redo'] as const)('rejects a conflicting sibling before update %s', async (direction) => {
  const { create, store, update, undo, run } = fixture()
  await create({ primaryEmail: original })
  const input = { id: store.entity!.id, primaryEmail: changed }
  const saved = await update(input)
  if (direction === 'redo') await undo('update', saved.logEntry)
  store.seed(direction === 'redo' ? changed : original)
  const current = store.entity!.primaryEmail
  const replay = direction === 'redo' ? run('update', input, saved.logEntry) : undo('update', saved.logEntry)
  await expect(replay).rejects.toMatchObject({ status: 409 })
  expect(store.entity!.primaryEmail).toBe(current)
  expect(store.rows).toHaveLength(2)
})

it('preserves a later promotion through undo and redo of a form that resent an unchanged projection', async () => {
  const { create, store, update, undo, run } = fixture()
  await create({ primaryEmail: original })
  const input = { id: store.entity!.id, displayName: 'Edited', primaryEmail: original }
  const saved = await update(input)
  await update({ primaryEmail: changed })
  await undo('update', saved.logEntry)
  await run('update', input, saved.logEntry)
  expect(store.entity).toMatchObject({ displayName: 'Edited', primaryEmail: changed })
  expect(store.rows).toMatchObject([{ value: changed }])
})

it('preserves health on equivalent spellings and promotion, resets it on overwrite, and soft-deletes only the primary on clear', async () => {
  const { create, store, update } = fixture()
  await create({ primaryEmail: original })
  const first = store.rows[0]
  Object.assign(first, { deliveryStatus: 'bounced', deliverySource: privateSource })
  await update({ primaryEmail: original.toLowerCase() })
  expect(first.deliverySource).toBe(privateSource)
  const second = store.seed(changed, { deliveryStatus: 'deliverable', deliverySource: privateSource })
  await update({ primaryEmail: changed })
  expect(first).toMatchObject({ isPrimary: false, deliveryStatus: 'bounced' })
  expect(second).toMatchObject({ isPrimary: true, deliverySource: privateSource })
  await update({ primaryEmail: hidden })
  expect(second).toMatchObject({ deliveryStatus: 'unknown', deliverySource: null })
  await update({ primaryEmail: null })
  expect(second.deletedAt).toBeInstanceOf(Date)
  expect(first.deletedAt).toBeNull()
})

it('restores a full deleted set, emits live IDs only, and fences a later child on delete-redo', async () => {
  const { create, store, remove, undo, run, checkFeatures } = fixture()
  await create({ primaryEmail: original })
  const input = { body: { id: store.entity!.id } }
  const tombstone = store.seed(hidden, { deletedAt: clock, deliverySource: privateSource })
  const liveIds: string[] = Array.from({ length: 50 }, (_, index) => store.seed(`s${index}@example.org`).id)
  liveIds.push(store.rows[0].id)
  contactEvents.mockClear()
  const deleted = await remove()
  expect(JSON.stringify(deleted.logEntry.snapshotBefore)).not.toContain(hidden)
  expect(deleted.logEntry.snapshotBefore).toHaveProperty('entity.id', input.body.id)
  const legacyBefore = extractUndoPayload<{ before: unknown }>(deleted.logEntry)?.before
  expect(legacyBefore).toMatchObject({ contactPointsVersion: 1, count: 52 })
  expect(legacyBefore).not.toHaveProperty('entity')
  expect(JSON.stringify(deleted.result)).not.toContain(privateSource)
  expect(childEventIds('deleted')).toEqual(liveIds.sort())
  checkFeatures.mockResolvedValue(false)
  await expect(undo('delete', deleted.logEntry)).rejects.toMatchObject({ status: 404 })
  expect(store.entity).toBeNull()
  checkFeatures.mockResolvedValue(true)
  await undo('delete', deleted.logEntry)
  expect(store.rows).toHaveLength(52)
  expect(childEventIds('created')).toEqual(liveIds)
  expect(store.rows.find(row => row.id === tombstone.id)).toMatchObject({ deletedAt: clock, deliverySource: privateSource })
  store.seed('later@example.org')
  await expect(run('delete', input, deleted.logEntry)).rejects.toMatchObject({ status: 409 })
  expect(store.rows).toHaveLength(53)
})

it.each(['reconciled', 'projection', 'unaltered'] as const)('fences historical delete redo on a %s legacy-only company', async (change) => {
  const { create, store, remove, undo, run, checkFeatures } = fixture()
  await create()
  store.entity!.primaryEmail = original
  const input = { body: { id: store.entity!.id } }
  const { logEntry } = await remove()
  const historical = { ...logEntry, commandPayload: { __redoInput: input, undo: { before: logEntry.snapshotBefore } } }
  checkFeatures.mockResolvedValue(false)
  await undo('delete', historical)
  expect(checkFeatures).not.toHaveBeenCalled()
  if (change === 'reconciled') store.seed(original, { isPrimary: true })
  if (change === 'projection') store.entity!.primaryEmail = changed
  if (change === 'unaltered') {
    await run('delete', input, historical)
    expect(store.entity).toBeNull()
  } else {
    await expect(run('delete', input, historical)).rejects.toMatchObject({ status: 409 })
    expect(store.entity).not.toBeNull()
  }
})

it('propagates unavailable storage and refuses unreadable encrypted provenance without deleting or emitting', async () => {
  const { create, store, remove } = fixture()
  await create({ primaryEmail: original })
  contactEvents.mockClear()
  store.pointReadError = new EncryptionUnavailableError()
  await expect(remove()).rejects.toBe(store.pointReadError)
  store.pointReadError = undefined
  store.rows[0].deliverySource = sealed
  await expect(remove()).rejects.toMatchObject({ status: 500, body: { code: 'CONTACT_POINT_UNREADABLE' } })
  expect(store.entity).not.toBeNull()
  expect(store.rows).toHaveLength(1)
  expect(contactEvents).not.toHaveBeenCalled()
})


it.each([true, false])('attributes historical update replay to the logged input (submitted=%s)', async (submitted) => {
  const { create, store, undo, run } = fixture()
  await create()
  const id = store.entity!.id
  store.entity!.displayName = 'Renamed'
  store.entity!.primaryEmail = changed
  const input = { id, displayName: 'Renamed', ...(submitted && { primaryEmail: changed }) }
  const base = { entity: { id, ...scope, isActive: true }, profile: { id: store.profile!.id }, tagIds: [], deals: [], members: [] }
  const before = { ...base, entity: { ...base.entity, primaryEmail: original, displayName: 'Company' } }
  const after = { ...base, entity: { ...base.entity, primaryEmail: changed, displayName: 'Renamed' } }
  const historical = { resourceId: id, commandPayload: { __redoInput: input, undo: { before, after } } }
  await undo('update', historical)
  expect(store.entity!.displayName).toBe('Company')
  expect(store.entity!.primaryEmail).toBe(submitted ? original : changed)
  expect(store.rows.map(point => point.value)).toEqual(submitted ? [original] : [])
  await run('update', input, historical)
  expect(store.entity!.primaryEmail).toBe(changed)
  expect(store.rows.map(point => point.value)).toEqual(submitted ? [changed] : [])
})

it('rolls back a newly created company on a contact write failure without emitting child events', async () => {
  const { create, store } = fixture()
  store.pointWriteError = new EncryptionUnavailableError()
  await expect(create({ primaryEmail: original })).rejects.toBe(store.pointWriteError)
  expect(store.entity).toBeNull()
  expect(store.profile).toBeNull()
  expect(contactEvents).not.toHaveBeenCalled()
})

it('returns a conflict and rolls back an absent-parent restore if a child ID was claimed', async () => {
  const { create, store, remove, undo } = fixture()
  await create({ primaryEmail: original, primaryPhone: '+48 600 100 200' })
  const foreign = Object.assign(new CustomerContactPoint(), store.rows[1], { entity: { id: randomUUID() } })
  const removed = await remove()
  store.rows.push(foreign)
  contactEvents.mockClear()
  await expect(undo('delete', removed.logEntry)).rejects.toMatchObject({ status: 409 })
  expect(store.entity).toBeNull()
  expect(store.profile).toBeNull()
  expect(store.rows.map(point => point.id)).toEqual([foreign.id])
  expect(contactEvents).not.toHaveBeenCalled()
})


it('update undo rolls back the projection, contact rows and events when resetting custom fields fails, and a retry succeeds', async () => {
  const { create, store, update, undo, ctx } = fixture()
  await create({ primaryEmail: original })
  const { logEntry } = await update({ primaryEmail: changed })
  const payload = logEntry.commandPayload as { undo: { before: { custom?: Record<string, unknown> } } }
  payload.undo.before.custom = { priority: 'high' }
  const setCustomFields = jest.fn().mockRejectedValueOnce(new Error('[internal] custom field write failed')).mockResolvedValue(undefined)
  Object.assign(ctx.container.resolve<object>('dataEngine'), { setCustomFields })
  const state = () => ({ email: store.entity!.primaryEmail, rows: store.rows.map(row => [row.id, row.value, row.isPrimary]) })
  const afterUpdate = state()
  contactEvents.mockClear()
  await expect(undo('update', logEntry)).rejects.toThrow('[internal] custom field write failed')
  expect(state()).toEqual(afterUpdate)
  expect(contactEvents).not.toHaveBeenCalled()
  await undo('update', logEntry)
  expect(store.entity!.primaryEmail).toBe(original)
  expect(store.rows.map(row => row.value)).toEqual([original])
  expect(setCustomFields).toHaveBeenLastCalledWith(expect.objectContaining({ values: { priority: 'high' }, transactionalEm: expect.anything() }))
})

it('recreates both the legacy company and its profile when a delete commits between the profile read and the row lock on update undo', async () => {
  const { create, store, update, undo } = fixture()
  await create()
  const profileId = store.profile!.id
  const { logEntry } = await update({ displayName: 'Renamed' })
  delete (logEntry.commandPayload as { undo: { taxChange?: unknown } }).undo.taxChange
  store.lockedRead = () => {
    store.entity = null
    store.profile = null
    store.lockedRead = undefined
  }
  await undo('update', logEntry)
  expect(store.entity).toMatchObject({ displayName: 'Company', deletedAt: null })
  expect(store.profile).toMatchObject({ id: profileId, entity: store.entity })
})

it('rolls back contact changes when a later rename conflicts with the same undo', async () => {
  const { create, store, update, undo } = fixture()
  await create({ primaryEmail: original })
  const { logEntry } = await update({ primaryEmail: changed, displayName: 'Renamed' })
  await update({ displayName: 'Later name' })
  contactEvents.mockClear()
  await expect(undo('update', logEntry)).rejects.toMatchObject({ status: 409 })
  expect(store.entity).toMatchObject({ displayName: 'Later name', primaryEmail: changed })
  expect(store.rows.filter(row => row.isPrimary && !row.deletedAt).map(row => row.value)).toEqual([changed])
  expect(contactEvents).not.toHaveBeenCalled()
})

it('takes the hierarchy lock before the row lock and preserves a concurrent reparent when undoing a rename', async () => {
  const { create, store, update, undo } = fixture()
  await create()
  const parentId = randomUUID()
  await update({ parentCompanyId: parentId })
  const { logEntry } = await update({ displayName: 'Renamed' })
  const concurrentParentId = randomUUID()
  store.lockedRead = () => {
    store.profile!.parentCompanyId = concurrentParentId
    store.lockedRead = undefined
  }
  jest.mocked(lockCompanyHierarchy).mockClear()
  store.findOne.mockClear()
  await undo('update', logEntry)
  const rowLock = store.findOne.mock.calls.findIndex(([model, , options]) => model === CustomerEntity && options?.lockMode)
  expect(rowLock).toBeGreaterThanOrEqual(0)
  expect(jest.mocked(lockCompanyHierarchy)).toHaveBeenCalledTimes(1)
  expect(jest.mocked(lockCompanyHierarchy).mock.invocationCallOrder[0]).toBeLessThan(store.findOne.mock.invocationCallOrder[rowLock])
  expect(store.entity!.displayName).toBe('Company')
  expect(store.profile!.parentCompanyId).toBe(concurrentParentId)
})

it('restores the original parent when the update itself reparented the company', async () => {
  const { create, store, update, undo } = fixture()
  await create()
  const parentId = randomUUID()
  await update({ parentCompanyId: parentId })
  const { logEntry } = await update({ parentCompanyId: randomUUID() })
  await undo('update', logEntry)
  expect(store.profile!.parentCompanyId).toBe(parentId)
})

it('locks the company row before the restorability check on delete undo, after the hierarchy lock only when the snapshot has a parent', async () => {
  const lockedRestore = async (parentCompanyId?: string) => {
    const { create, store, update, remove, undo } = fixture()
    await create({ primaryEmail: original })
    if (parentCompanyId) await update({ parentCompanyId })
    const { logEntry } = await remove()
    jest.mocked(lockCompanyHierarchy).mockClear()
    store.findOne.mockClear()
    await undo('delete', logEntry)
    const companyReads = store.findOne.mock.calls.flatMap(([model, , options], index) => model === CustomerEntity ? [{ options, index }] : [])
    expect(companyReads[0]?.options).toMatchObject({ lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    expect(store.entity).toMatchObject({ deletedAt: null })
    return { hierarchy: jest.mocked(lockCompanyHierarchy).mock.invocationCallOrder, rowLock: store.findOne.mock.invocationCallOrder[companyReads[0]!.index] }
  }
  const withParent = await lockedRestore(randomUUID())
  expect(withParent.hierarchy).toHaveLength(1)
  expect(withParent.hierarchy[0]).toBeLessThan(withParent.rowLock)
  expect((await lockedRestore()).hierarchy).toHaveLength(0)
})

it('refuses update undo onto a deleted company when the edit logged contact rows, but restores one from a historical log', async () => {
  const { create, store, update, undo } = fixture()
  await create({ primaryEmail: original })
  const { logEntry } = await update({ primaryEmail: changed })
  const gone = () => { store.entity = null; store.profile = null; store.rows = [] }
  gone()
  contactEvents.mockClear()
  await expect(undo('update', logEntry)).rejects.toMatchObject({ status: 409, body: { error: expect.any(String) } })
  expect(store.entity).toBeNull()
  expect(store.profile).toBeNull()
  expect(contactEvents).not.toHaveBeenCalled()
  delete (logEntry.commandPayload as { undo: { contactPoints?: unknown } }).undo.contactPoints
  delete (logEntry.commandPayload as { undo: { taxChange?: unknown } }).undo.taxChange
  await undo('update', logEntry)
  expect(store.entity).toMatchObject({ primaryEmail: original })
  expect(store.profile).not.toBeNull()
  expect(store.rows).toEqual([])
  expect(contactEvents).not.toHaveBeenCalled()
})

it('refuses delete undo and create redo onto a live company with no contact rows and leaves it unchanged', async () => {
  const { create, store, remove, undo, run } = fixture()
  await create({ primaryEmail: original })
  const id = store.entity!.id
  const { logEntry } = await remove()
  const rows = extractUndoPayload<{ contactPoints: { rows: ContactPointSnapshot[] } }>(logEntry)!.contactPoints.rows
  store.entity = Object.assign(new CustomerEntity(), {
    ...scope, id, kind: 'company', displayName: 'Live company', primaryEmail: null, primaryPhone: null,
    createdAt: new Date(clock), updatedAt: new Date(clock), deletedAt: null,
  })
  contactEvents.mockClear()
  await expect(undo('delete', logEntry)).rejects.toMatchObject({ status: 409 })
  await expect(run('create', {}, { ...logEntry, commandPayload: { undo: {
    after: logEntry.snapshotBefore, contactPoints: { version: 1, created: rows },
  } } })).rejects.toMatchObject({ status: 409 })
  expect(store.entity).toMatchObject({ id, displayName: 'Live company', primaryEmail: null, deletedAt: null })
  expect(store.rows).toEqual([])
  expect(contactEvents).not.toHaveBeenCalled()
})

it('retains the ID of an update-created primary through redo and supports undoing the redo', async () => {
  const { create, store, update, undo, run } = fixture()
  await create()
  const input = { id: store.entity!.id, primaryEmail: original }
  const created = await update(input)
  const id = store.rows[0].id
  await undo('update', created.logEntry)
  expect(store.rows).toHaveLength(0)
  const redone = await run('update', input, created.logEntry)
  expect(store.rows.map(point => point.id)).toEqual([id])
  await undo('update', redone.logEntry)
  expect(store.entity!.primaryEmail).toBeNull()
  expect(store.rows).toHaveLength(0)
})

it('only emits live IDs when a create redo restores logged tombstones', async () => {
  const { create, store, run, remove } = fixture()
  await create({ primaryEmail: original })
  const liveId = store.rows[0].id
  const tombstone = store.seed(hidden, { deletedAt: clock })
  const { logEntry } = await remove()
  const undo = extractUndoPayload<{ contactPoints: { rows: ContactPointSnapshot[] } }>(logEntry)!
  contactEvents.mockClear()
  await run('create', {}, { ...logEntry, commandPayload: { undo: {
    after: logEntry.snapshotBefore, contactPoints: { version: 1, created: undo.contactPoints.rows },
  } } })
  expect(store.rows.map(point => point.id).sort()).toEqual([liveId, tombstone.id].sort())
  expect(childEventIds('created')).toEqual([liveId])
  expect(childEventIds('deleted')).toEqual([])
})

it('maps the primary unique constraint and rolls back reconciliation without emitting', async () => {
  const { create, store, update } = fixture()
  await create()
  store.entity!.primaryEmail = original
  store.pointWriteError = Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'customer_contact_points_primary_uniq' })
  await expect(update({ primaryEmail: changed })).rejects.toMatchObject({ status: 500, body: { code: 'CONTACT_POINT_PRIMARY_INVARIANT' } })
  expect(store.entity!.primaryEmail).toBe(original)
  expect(store.rows).toHaveLength(0)
  expect(contactEvents).not.toHaveBeenCalled()
})

it('restores the projections captured under the delete lock despite an intervening projection-only write after prepare', async () => {
  const { create, store, remove, undo } = fixture()
  await create()
  store.entity!.primaryEmail = original
  store.lockedRead = () => { store.entity!.primaryEmail = changed }
  const { logEntry } = await remove()
  store.lockedRead = undefined
  expect(logEntry.snapshotBefore).toMatchObject({ entity: { primaryEmail: original } })
  await undo('delete', logEntry)
  expect(store.entity!.primaryEmail).toBe(changed)
})


it('serializes a reparenting projection update and a concurrent delete through the same hierarchy lock before their refreshed row locks', async () => {
  const writer = fixture()
  const remover = fixture()
  await writer.create({ primaryEmail: original })
  remover.store.entity = writer.store.entity
  remover.store.profile = writer.store.profile
  remover.store.rows = writer.store.rows

  function gate() {
    let open!: () => void
    const wait = new Promise<void>(resolve => { open = resolve })
    return { open, wait }
  }
  const writerHasHierarchy = gate()
  const deletionWaiting = gate()
  const resumeWriter = gate()
  const writerCommitted = gate()
  const hierarchy = jest.mocked(lockCompanyHierarchy)
  hierarchy.mockImplementationOnce(async () => {
    writerHasHierarchy.open()
    await resumeWriter.wait
  }).mockImplementationOnce(async () => {
    deletionWaiting.open()
    await writerCommitted.wait
  })

  const rowLockOrder = (store: Store) => {
    const index = store.findOne.mock.calls.findIndex(([model, , options]) =>
      model === CustomerEntity && options?.lockMode === LockMode.PESSIMISTIC_WRITE && options.refresh)
    return index < 0 ? undefined : store.findOne.mock.invocationCallOrder[index]
  }
  const update = writer.update({ parentCompanyId: randomUUID(), primaryEmail: changed })
  await writerHasHierarchy.wait
  const deletion = remover.remove()
  await deletionWaiting.wait
  expect(rowLockOrder(writer.store)).toBeUndefined()
  expect(rowLockOrder(remover.store)).toBeUndefined()
  resumeWriter.open()
  const saved = await update
  writerCommitted.open()
  const deleted = await deletion

  expect(hierarchy.mock.calls.map(([em, target]) => ({ em, target }))).toEqual([
    { em: writer.store, target: scope }, { em: remover.store, target: scope },
  ])
  expect(rowLockOrder(writer.store)).toBeGreaterThan(hierarchy.mock.invocationCallOrder[0])
  expect(rowLockOrder(remover.store)).toBeGreaterThan(hierarchy.mock.invocationCallOrder[1])
  expect(rowLockOrder(remover.store)).toBeGreaterThan(writer.store.commit.mock.invocationCallOrder.at(-1)!)
  expect(saved.logEntry.snapshotAfter).toMatchObject({ entity: { primaryEmail: changed } })
  expect(extractUndoPayload<{ contactPoints: ParentContactLog }>(deleted.logEntry)?.contactPoints)
    .toMatchObject({ projection: { email: changed }, rows: [{ value: changed }] })
})
