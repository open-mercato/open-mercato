import { randomUUID } from 'node:crypto'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import type { MutationGuardInput } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import { commandRegistry, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { extractUndoPayload } from '@open-mercato/shared/lib/commands/undo'
import { resolveRedoSnapshot } from '@open-mercato/shared/lib/commands/redo'
import { answerMissingWriteDek } from '@open-mercato/shared/lib/encryption/tenantDataEncryptionService'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { CustomerContactPoint, CustomerEntity, CustomerPersonProfile } from '../../data/entities'
import { emitCustomersEvent } from '../../events'
import '../people'
import '../contactPoints'

jest.mock('../../events', () => ({ emitCustomersEvent: jest.fn() }))
const mockTranslate = jest.fn((key: string, fallback?: string) => fallback ?? key)

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: mockTranslate }),
}))

const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const personId = randomUUID()
const clock = new Date('2026-03-04T05:06:07.000Z')
const original = 'old@example.org'
const updated = 'new@example.org'
const privateSource = 'private delivery provenance'
const ciphertext = 'AAAAAAAAAAAAAAAA:AQ==:AAAAAAAAAAAAAAAAAAAAAA==:v1'
type Op = 'create' | 'update' | 'delete'
type Input = Record<string, unknown>
type Row = CustomerEntity | CustomerPersonProfile | CustomerContactPoint | Organization
type RowClass = new () => Row
const command = (op: Op) => commandRegistry.get<Input, { entityId: string }>(`customers.people.${op}`)!

function fixture(organizationTenantId = scope.tenantId) {
  const parent: CustomerEntity = Object.assign(new CustomerEntity(), {
    ...scope, id: personId, kind: 'person' as const, displayName: 'Ada Hill', updatedAt: clock,
    deletedAt: null, primaryEmail: original, primaryPhone: null,
  })
  const profile = Object.assign(new CustomerPersonProfile(), { ...scope, id: randomUUID(), entity: parent, firstName: 'Ada', lastName: 'Hill' })
  const tenant = Object.assign(new Tenant(), { id: organizationTenantId })
  const organization = Object.assign(new Organization(), { id: scope.organizationId, tenant, deletedAt: null })
  const records = new Map<string, Row>([[parent.id, parent], [profile.id, profile], [organization.id, organization]])
  const points = () => [...records.values()].filter((row): row is CustomerContactPoint => row instanceof CustomerContactPoint)
  function seed(value: string, props: Partial<CustomerContactPoint> = {}) {
    const row = Object.assign(new CustomerContactPoint(), {
      ...scope, id: randomUUID(), entity: parent, kind: 'email' as const, type: null, isPrimary: false,
      value, normalizedValue: value.toLowerCase(), normalizationState: 'valid' as const, deliveryStatus: 'unknown' as const,
      deliverySource: null, deliveryStatusAt: null, createdAt: clock, updatedAt: clock, deletedAt: null, ...props,
    })
    records.set(row.id, row)
    return row
  }
  function lookup(ctor: RowClass, where: Input) {
    return [...records.values()].filter(row => row instanceof ctor && Object.entries(where).every(([key, condition]) => {
      const field: unknown = Reflect.get(row, key)
      const actual = field && typeof field === 'object' && 'id' in field ? field.id : field ?? null
      if (condition && typeof condition === 'object') {
        if ('$in' in condition && Array.isArray(condition.$in)) return condition.$in.includes(actual)
        if ('$ne' in condition) return condition.$ne !== actual
        if ('id' in condition) return condition.id === actual
      }
      return condition === actual
    }))
  }
  let saved: Array<{ row: Row; state: Partial<Row> }> = []
  const manager = {
    fork: () => manager,
    begin: jest.fn(async () => { saved = [...records.values()].map(row => ({ row, state: { ...row } })) }),
    commit: jest.fn(async () => { saved = [] }),
    rollback: jest.fn(async () => {
      records.clear()
      for (const { row, state } of saved) records.set(row.id, Object.assign(row, state))
      saved = []
    }),
    create: (ctor: RowClass, data: object) => {
      const row = Object.assign(new ctor(), { id: randomUUID() }, data)
      records.set(row.id, row)
      return row
    },
    persist: (row: Row) => {
      if (records.has(row.id) && records.get(row.id) !== row) {
        throw Object.assign(new Error('duplicate key'), { code: '23505', constraint: 'customer_contact_points_pkey' })
      }
      records.set(row.id, row)
    },
    remove: (row: Row) => { records.delete(row.id) },
    find: jest.fn(async (ctor: RowClass, where: Input, _opts?: object) => lookup(ctor, where)),
    findOne: jest.fn(async (ctor: RowClass, where: Input, _opts?: { lockMode?: LockMode; refresh?: boolean }) => lookup(ctor, where)[0] ?? null),
    count: async (ctor: RowClass, where: Input) => lookup(ctor, where).length,
    flush: jest.fn(async () => undefined),
    getReference: (ctor: RowClass, id: string) => records.get(id) ?? Object.assign(new ctor(), { id }),
    createQueryBuilder: () => ({
      select() { return this }, where() { return this }, offset() { return this }, orderBy() { return this }, async execute() { return [] },
    }),
    nativeUpdate: async (ctor: RowClass, where: Input, data: object) => {
      const matches = lookup(ctor, where)
      for (const row of matches) Object.assign(row, data)
      return matches.length
    },
    nativeDelete: jest.fn(async (ctor: RowClass, where: Input) => {
      const matches = lookup(ctor, where)
      for (const row of matches) records.delete(row.id)
      return matches.length
    }),
  }
  const rbac = { userHasAllFeaturesWithEntityManager: jest.fn().mockResolvedValue(true) }
  const ctx: CommandRuntimeContext = {
    container: createContainer().register({
      em: asValue(manager as unknown as EntityManager), rbacService: asValue(rbac),
      eventBus: asValue({ emitEvent: jest.fn().mockResolvedValue(undefined) }), dataEngine: asValue({ markOrmEntityChange: jest.fn() }),
    }),
    auth: { sub: randomUUID(), tenantId: scope.tenantId, orgId: scope.organizationId },
    selectedOrganizationId: scope.organizationId, organizationScope: null, organizationIds: [scope.organizationId],
  }
  async function run(op: Op, input: Input, redoLog?: CommandUndoLogEntry) {
    const handler = command(op)
    const snapshots = await handler.prepare?.(input, ctx) ?? {}
    const result = redoLog ? await handler.redo!({ logEntry: redoLog, input, ctx }) : await handler.execute(input, ctx)
    const after = await handler.captureAfter?.(input, result, ctx)
    const built = await handler.buildLog!({ input, ctx, result, snapshots: { ...snapshots, after } })
    const log: CommandUndoLogEntry = { ...built, commandPayload: { ...(built?.payload as Input | undefined), __redoInput: input } }
    return { log, result }
  }
  const undo = (op: Op, logEntry: CommandUndoLogEntry) =>
    command(op).undo!({ input: logEntry.commandPayload as Input, logEntry, ctx })
  const update = (input: Input, redoLog?: CommandUndoLogEntry) => run('update', { id: parent.id, ...input }, redoLog)
  const del = (redoLog?: CommandUndoLogEntry) => run('delete', { body: { id: parent.id } }, redoLog)
  return { parent, profile, records, points, seed, manager, rbac, ctx, run, undo, update, del }
}

const previousPolicy = process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY

afterEach(() => {
  registerMutationGuards([])
  jest.clearAllMocks()
  if (previousPolicy === undefined) delete process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY
  else process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = previousPolicy
})

it('classifies under a refreshed row lock and leaves an unchanged legacy-only phone unmaterialized', async () => {
  const setup = fixture()
  setup.parent.primaryPhone = '+48 600 100 200'
  const find = setup.manager.findOne.getMockImplementation()!
  setup.manager.findOne.mockImplementation(async (ctor, where, opts) => {
    if (ctor === CustomerEntity && opts?.lockMode === LockMode.PESSIMISTIC_WRITE) {
      expect(opts.refresh).toBe(true)
      setup.parent.primaryEmail = updated
    }
    return find(ctor, where, opts)
  })
  const { log } = await setup.update({ primaryEmail: original.toUpperCase(), primaryPhone: setup.parent.primaryPhone })
  expect(setup.parent.primaryEmail).toBe(original)
  expect(setup.points()).toHaveLength(1)
  expect(setup.points()[0]).toMatchObject({ kind: 'email', value: original })
  expect(log.commandPayload).toMatchObject({ undo: { contactPoints: { kinds: {
    email: { projection: { before: updated, after: original }, reconciled: { after: [{ value: updated }] } },
  } } } })
  expect(log.commandPayload).not.toHaveProperty('undo.contactPoints.kinds.phone')
  const locked = setup.manager.findOne.mock.calls.findIndex(([ctor, , opts]) => ctor === CustomerEntity && opts?.lockMode === LockMode.PESSIMISTIC_WRITE)
  const child = setup.manager.find.mock.calls.findIndex(([ctor]) => ctor === CustomerContactPoint)
  expect(setup.manager.findOne.mock.invocationCallOrder[locked]).toBeLessThan(setup.manager.find.mock.invocationCallOrder[child])
})

it('keeps an inline repair on undo and can redo and undo the overwrite again', async () => {
  const setup = fixture()
  const input = { primaryEmail: updated }
  const { log } = await setup.update(input)
  const id = setup.points()[0].id
  await setup.undo('update', log)
  expect(setup.points()).toMatchObject([{ id, isPrimary: true, value: original }])
  const redone = await setup.update(input, log)
  expect(setup.points()).toMatchObject([{ id, value: updated }])
  await setup.undo('update', redone.log)
  expect(setup.parent.primaryEmail).toBe(original)
  expect(setup.points()).toMatchObject([{ id, value: original }])
})

it('replays a primary email change and relationship health together', async () => {
  const setup = fixture()
  const input = { primaryEmail: updated, relationshipHealth: ' Monitor ' }
  const { log } = await setup.update(input)
  expect(setup.parent).toMatchObject({ primaryEmail: updated, relationshipHealth: 'Monitor' })
  await setup.undo('update', log)
  expect(setup.parent).toMatchObject({ primaryEmail: original, relationshipHealth: null, relationshipHealthHash: null })
  expect(setup.points()).toMatchObject([{ isPrimary: true, value: original }])
  await setup.update(input, log)
  expect(setup.parent).toMatchObject({ primaryEmail: updated, relationshipHealth: 'Monitor' })
  expect(setup.points()).toMatchObject([{ isPrimary: true, value: updated }])
})

it('preserves the health of a promoted secondary, and keeps contact values and provenance out of public results and events', async () => {
  const setup = fixture()
  const prior = setup.seed(original, { isPrimary: true })
  const other = setup.seed(updated, { deliveryStatus: 'bounced', deliverySource: privateSource })
  const { log, result } = await setup.update({ primaryEmail: updated })
  expect(prior.isPrimary).toBe(false)
  expect(other).toMatchObject({ isPrimary: true, deliveryStatus: 'bounced', deliverySource: privateSource })
  expect(log.commandPayload).toHaveProperty('undo.contactPoints.kinds.email.bridged.after')
  expect(JSON.stringify(log.commandPayload)).toContain(privateSource)
  expect(log.snapshotBefore).not.toHaveProperty('contactPoints')
  expect(log.snapshotAfter).not.toHaveProperty('contactPoints')
  expect(JSON.stringify([log.snapshotBefore, log.snapshotAfter, result])).not.toContain(privateSource)
  expect(JSON.stringify(result)).not.toContain(updated)
  const emitted = jest.mocked(emitCustomersEvent).mock.calls
  expect(emitted.map(([name, payload]) => [name, payload.id])).toEqual([
    ['customers.contact_point.updated', prior.id], ['customers.contact_point.updated', other.id],
  ])
  expect(JSON.stringify(emitted)).not.toMatch(/example\.org|private delivery provenance/)
})

it.each(['duplicate on undo', 'new promotion on redo', 'changed version on undo'] as const)('rejects %s without changing either record', async scenario => {
  const setup = fixture()
  const primary = setup.seed(original, { isPrimary: true })
  const input = { primaryEmail: updated, displayName: 'New name' }
  const { log } = await setup.update(input)
  if (scenario === 'new promotion on redo') {
    await setup.undo('update', log)
    setup.seed(updated)
  } else if (scenario === 'duplicate on undo') {
    setup.seed(original)
  } else {
    primary.updatedAt = new Date(primary.updatedAt.getTime() + 1)
  }
  const before = setup.points().map(row => [row.id, row.value, row.isPrimary, row.updatedAt])
  const name = setup.parent.displayName
  jest.mocked(emitCustomersEvent).mockClear()
  const attempt = scenario === 'new promotion on redo' ? setup.update(input, log) : setup.undo('update', log)
  await expect(attempt).rejects.toMatchObject({ status: 409 })
  expect(setup.points().map(row => [row.id, row.value, row.isPrimary, row.updatedAt])).toEqual(before)
  expect(setup.parent.displayName).toBe(name)
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('rolls back a storage failure during the bridge and publishes no child event', async () => {
  const setup = fixture()
  setup.manager.flush.mockImplementation(async () => {
    if (setup.points().some(row => row.value === updated)) throw new EncryptionUnavailableError()
    return undefined
  })
  await expect(setup.update({ primaryEmail: updated })).rejects.toMatchObject({ status: 503 })
  expect(setup.parent.primaryEmail).toBe(original)
  expect(setup.points()).toEqual([])
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('requires readable provenance for a touched row and skips it when the profile resends the same value', async () => {
  const setup = fixture()
  setup.seed(original, { isPrimary: true, deliverySource: ciphertext })
  await setup.update({ primaryEmail: original, displayName: 'Already reconciled' })
  await expect(setup.update({ primaryEmail: updated })).rejects.toMatchObject({ status: 500, body: { code: 'CONTACT_POINT_UNREADABLE' } })
  expect(setup.parent.primaryEmail).toBe(original)
})

it('refuses to create a person and contact points in an organization belonging to another tenant', async () => {
  const setup = fixture(randomUUID())
  const originalIds = Array.from(setup.records.keys())
  await expect(setup.run('create', { ...scope, firstName: 'Ada', lastName: 'Hill', primaryEmail: updated }))
    .rejects.toMatchObject({ status: 403 })
  expect(Array.from(setup.records.keys())).toEqual(originalIds)
  expect(setup.points()).toEqual([])
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('create undo rejects new tombstones and create redo restores the original ids', async () => {
  const setup = fixture()
  const create = { ...scope, firstName: 'Ada', lastName: 'Hill', primaryEmail: 'NEW@EXAMPLE.ORG', primaryPhone: '+48600100200' }
  const { log, result } = await setup.run('create', create)
  const created = setup.points()
  expect(log.snapshotAfter).toHaveProperty('entity.id', result.entityId)
  const legacyRedo = resolveRedoSnapshot(log)
  expect(legacyRedo).toMatchObject({ contactPointsVersion: 1, count: 2 })
  expect(legacyRedo).not.toHaveProperty('entity')
  expect(created.map(row => row.value)).toEqual([updated, '+48600100200'])
  const tombstone = setup.seed('retired@example.org', { entity: setup.records.get(result.entityId) as CustomerEntity, deletedAt: clock })
  await expect(setup.undo('create', log)).rejects.toMatchObject({ status: 409 })
  expect(setup.records.has(result.entityId)).toBe(true)
  setup.records.delete(tombstone.id)
  await setup.undo('create', log)
  expect(setup.records.has(result.entityId)).toBe(false)
  jest.mocked(emitCustomersEvent).mockClear()
  await setup.run('create', create, log)
  expect(setup.points().map(row => row.id).sort()).toEqual(created.map(row => row.id).sort())
  expect(jest.mocked(emitCustomersEvent).mock.calls.map(([name, row]) => [name, row.id])).toEqual(
    created.map(row => ['customers.contact_point.created', row.id]),
  )
})

it('create redo rolls back the person, its contact rows and their events when restoring custom fields fails', async () => {
  const setup = fixture()
  const create = { ...scope, firstName: 'Ada', lastName: 'Hill', primaryEmail: 'NEW@EXAMPLE.ORG' }
  const { log, result } = await setup.run('create', create)
  await setup.undo('create', log)
  const payload = log.commandPayload as { undo: { after: { snapshot: { custom?: Record<string, unknown> } } } }
  payload.undo.after.snapshot.custom = { priority: 'high' }
  jest.mocked(emitCustomersEvent).mockClear()
  await expect(setup.run('create', create, log)).rejects.toBeDefined()
  expect(setup.records.has(result.entityId)).toBe(false)
  expect(setup.points()).toEqual([])
  expect(emitCustomersEvent).not.toHaveBeenCalled()
  delete payload.undo.after.snapshot.custom
  await setup.run('create', create, log)
  expect(setup.records.has(result.entityId)).toBe(true)
  expect(setup.points()).toHaveLength(1)
})

it('update undo rolls back the projection, contact rows and events when resetting custom fields fails, and a retry succeeds', async () => {
  const setup = fixture()
  setup.seed(original, { isPrimary: true })
  const { log } = await setup.update({ primaryEmail: updated })
  const payload = log.commandPayload as { undo: { before: { custom?: Record<string, unknown> } } }
  payload.undo.before.custom = { priority: 'high' }
  const setCustomFields = jest.fn().mockRejectedValueOnce(new Error('[internal] custom field write failed')).mockResolvedValue(undefined)
  Object.assign(setup.ctx.container.resolve<object>('dataEngine'), { setCustomFields })
  const state = () => ({ email: setup.parent.primaryEmail, rows: setup.points().map(row => [row.id, row.value, row.isPrimary]) })
  const changed = state()
  jest.mocked(emitCustomersEvent).mockClear()
  await expect(setup.undo('update', log)).rejects.toThrow('[internal] custom field write failed')
  expect(state()).toEqual(changed)
  expect(emitCustomersEvent).not.toHaveBeenCalled()
  await setup.undo('update', log)
  expect(setup.parent.primaryEmail).toBe(original)
  expect(setup.points().map(row => row.value)).toEqual([original])
  expect(setCustomFields).toHaveBeenLastCalledWith(expect.objectContaining({
    recordId: setup.profile.id, values: { priority: 'high' }, transactionalEm: setup.manager,
  }))
})

it('delete undo refuses a live person holding other contact points and changes neither the profile nor its contacts', async () => {
  const setup = fixture()
  setup.seed(original, { isPrimary: true })
  const { log } = await setup.del()
  setup.records.set(setup.parent.id, setup.parent)
  setup.records.set(setup.profile.id, setup.profile)
  setup.parent.displayName = 'Live name'
  const disjoint = setup.seed('other@example.org')
  await expect(setup.undo('delete', log)).rejects.toMatchObject({ status: 409 })
  expect(setup.parent).toMatchObject({ displayName: 'Live name', deletedAt: null })
  expect(setup.points().map(row => row.id)).toEqual([disjoint.id])
})

it('create redo onto a soft-deleted person without a profile returns the translated not-found and restores nothing', async () => {
  const setup = fixture()
  const create = { ...scope, firstName: 'Ada', lastName: 'Hill', primaryEmail: 'NEW@EXAMPLE.ORG' }
  const created = await setup.run('create', create)
  await setup.undo('create', created.log)
  const retired = Object.assign(new CustomerEntity(), {
    ...scope, id: created.result.entityId, kind: 'person' as const, displayName: 'Retired', updatedAt: clock,
    deletedAt: clock, primaryEmail: null, primaryPhone: null,
  })
  setup.records.set(retired.id, retired)
  jest.mocked(emitCustomersEvent).mockClear()
  await expect(setup.run('create', create, created.log)).rejects.toMatchObject({ status: 404, body: { error: 'Person profile not found' } })
  expect(mockTranslate).toHaveBeenCalledWith('customers.errors.person_profile_not_found', 'Person profile not found')
  expect(retired).toMatchObject({ displayName: 'Retired', deletedAt: clock })
  expect(setup.points()).toEqual([])
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('delete undo and create redo refuse a live person with no contact rows and change neither its profile nor its projection', async () => {
  const setup = fixture()
  setup.seed(original, { isPrimary: true })
  const { log } = await setup.del()
  setup.records.set(setup.parent.id, setup.parent)
  setup.records.set(setup.profile.id, setup.profile)
  Object.assign(setup.parent, { displayName: 'Live name', primaryEmail: 'live@example.org', deletedAt: null })
  await expect(setup.undo('delete', log)).rejects.toMatchObject({ status: 409 })
  expect(setup.parent).toMatchObject({ displayName: 'Live name', primaryEmail: 'live@example.org', deletedAt: null })
  expect(setup.points()).toEqual([])
  const create = { ...scope, firstName: 'Ada', lastName: 'Hill', primaryEmail: 'NEW@EXAMPLE.ORG' }
  const created = await setup.run('create', create)
  await setup.undo('create', created.log)
  const recreated = Object.assign(new CustomerEntity(), {
    ...scope, id: created.result.entityId, kind: 'person' as const, displayName: 'Recreated', updatedAt: clock,
    deletedAt: null, primaryEmail: null, primaryPhone: null,
  })
  setup.records.set(recreated.id, recreated)
  jest.mocked(emitCustomersEvent).mockClear()
  await expect(setup.run('create', create, created.log)).rejects.toMatchObject({ status: 409 })
  expect(recreated).toMatchObject({ displayName: 'Recreated', primaryEmail: null })
  expect(setup.points()).toEqual([])
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('delete undo restores custom fields in its transaction, so a failure rolls back the person and contacts and a retry succeeds', async () => {
  const setup = fixture()
  const live = setup.seed(original, { isPrimary: true })
  const { log } = await setup.del()
  const envelope = log.commandPayload as { undo: { before: { snapshot: { custom?: Record<string, unknown> } } } }
  envelope.undo.before.snapshot.custom = { priority: 'high' }
  const setCustomFields = jest.fn().mockRejectedValueOnce(new Error('[internal] custom field write failed')).mockResolvedValue(undefined)
  Object.assign(setup.ctx.container.resolve<object>('dataEngine'), { setCustomFields })
  jest.mocked(emitCustomersEvent).mockClear()
  await expect(setup.undo('delete', log)).rejects.toThrow('[internal] custom field write failed')
  expect(setup.records.has(personId)).toBe(false)
  expect(setup.points()).toEqual([])
  expect(emitCustomersEvent).not.toHaveBeenCalled()
  await setup.undo('delete', log)
  expect(setup.records.get(personId)).toMatchObject({ primaryEmail: original })
  expect(setup.records.get(live.id)).toMatchObject({ value: original, isPrimary: true })
  expect(setCustomFields).toHaveBeenLastCalledWith(expect.objectContaining({ values: { priority: 'high' }, transactionalEm: setup.manager }))
})

it('fences legacy person delete undo and restores all contact data on a compatible retry', async () => {
  const setup = fixture()
  setup.seed(original, { isPrimary: true })
  const secondary = setup.seed(updated, { deliveryStatus: 'bounced', deliveryStatusAt: clock, deliverySource: privateSource })
  const { log } = await setup.del()
  const persisted: CommandUndoLogEntry = JSON.parse(JSON.stringify(log))
  expect(persisted.snapshotBefore).toHaveProperty('entity.id', personId)
  const legacyBefore = extractUndoPayload<{ before: unknown }>(persisted)?.before
  expect(legacyBefore).toMatchObject({ contactPointsVersion: 1, count: 2 })
  expect(legacyBefore).not.toHaveProperty('entity')
  expect(setup.records.has(personId)).toBe(false)
  await setup.undo('delete', persisted)
  expect(setup.records.get(secondary.id)).toMatchObject({
    value: updated, deliveryStatus: 'bounced', deliveryStatusAt: clock, deliverySource: privateSource,
  })
})

it('delete snapshots live and soft-deleted points. Restore checks access and announces only live ids', async () => {
  const setup = fixture()
  const live = setup.seed(original, { isPrimary: true, deliverySource: privateSource })
  const tombstone = setup.seed('past@example.org', { deletedAt: clock })
  const { log, result } = await setup.del()
  expect(setup.points()).toEqual([])
  expect(log.commandPayload).toHaveProperty('undo.contactPoints.rows')
  expect(JSON.stringify(log.snapshotBefore)).not.toContain(tombstone.value)
  expect(JSON.stringify(result)).not.toContain(privateSource)
  setup.rbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(false)
  await expect(setup.undo('delete', log)).rejects.toMatchObject({ status: 404 })
  expect(setup.records.has(personId)).toBe(false)
  setup.rbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
  jest.mocked(emitCustomersEvent).mockClear()
  await setup.undo('delete', log)
  expect(setup.records.get(live.id)).toMatchObject({ deliverySource: privateSource, updatedAt: live.updatedAt })
  expect(setup.records.get(tombstone.id)).toMatchObject({ deletedAt: clock })
  expect(jest.mocked(emitCustomersEvent).mock.calls.map(([name, row]) => [name, row.id])).toEqual([['customers.contact_point.created', live.id]])
  expect(setup.rbac.userHasAllFeaturesWithEntityManager).toHaveBeenCalledWith(
    setup.manager, setup.ctx.auth?.sub, ['customers.people.view', 'customers.people.manage'], scope,
  )
  await setup.del(log)
  expect(setup.points()).toEqual([])
})

it.each(['extra row', 'projection changed'] as const)('historical delete redo refuses a restored legacy parent after %s', async interference => {
  const setup = fixture()
  const { log } = await setup.del()
  const envelope = log.commandPayload as { undo: { contactPoints?: unknown } }
  delete envelope.undo.contactPoints
  setup.rbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(false)
  await setup.undo('delete', log)
  expect(setup.rbac.userHasAllFeaturesWithEntityManager).not.toHaveBeenCalled()
  const restored = setup.records.get(personId) as CustomerEntity
  if (interference === 'extra row') setup.seed(original, { entity: restored, isPrimary: true })
  else restored.primaryEmail = updated
  await expect(setup.del(log)).rejects.toMatchObject({ status: 409 })
  expect(setup.records.has(personId)).toBe(true)
})

it.each(['new', 'historical'] as const)('leaves a concurrent projection move alone when undoing and redoing a %s name edit', async era => {
  const setup = fixture()
  const input = { id: personId, displayName: 'Ada Hunt', primaryEmail: original }
  const handler = command('update')
  const before = await handler.prepare!(input, setup.ctx)
  const result = await handler.execute(input, setup.ctx)
  setup.parent.primaryEmail = updated
  const promoted = setup.seed(updated, { isPrimary: true })
  const after = await handler.captureAfter!(input, result, setup.ctx)
  const built = await handler.buildLog!({ input, ctx: setup.ctx, result, snapshots: { ...before, after } })
  const payload = built?.payload as { undo: { contactPoints?: unknown } }
  const envelope = { ...payload, __redoInput: input }
  if (era === 'historical') delete envelope.undo.contactPoints
  else expect(envelope.undo.contactPoints).toEqual({ version: 1, kinds: {} })
  const log = { commandPayload: envelope }
  await setup.undo('update', log)
  expect(setup.parent.displayName).toBe('Ada Hill')
  await setup.update(input, log)
  expect(setup.parent.primaryEmail).toBe(updated)
  expect(setup.points()).toEqual([promoted])
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('replays a pre-release update through the bridge using the stored spelling of its input', async () => {
  const setup = fixture()
  const input = { id: personId, primaryEmail: updated.toUpperCase() }
  const handler = command('update')
  const before = await handler.prepare!(input, setup.ctx)
  setup.parent.primaryEmail = updated
  const after = await handler.captureAfter!(input, { entityId: personId }, setup.ctx)
  const log = { commandPayload: { __redoInput: input, undo: { ...before, after } } }
  await setup.undo('update', log)
  expect(setup.parent.primaryEmail).toBe(original)
  expect(setup.points()).toMatchObject([{ value: original, isPrimary: true }])
  await setup.update(input, log)
  expect(setup.parent.primaryEmail).toBe(updated)
  expect(setup.points()).toMatchObject([{ value: updated, isPrimary: true }])
})

it('preserves the locked delete projection when the prepared snapshot predates a concurrent promotion', async () => {
  const setup = fixture()
  const handler = command('delete')
  const input = { body: { id: personId } }
  const snapshots = await handler.prepare!(input, setup.ctx) ?? {}
  setup.parent.primaryEmail = updated
  setup.seed(updated, { isPrimary: true })
  const result = await handler.execute(input, setup.ctx)
  const built = await handler.buildLog!({ input, ctx: setup.ctx, result, snapshots })
  const log = { commandPayload: built?.payload }
  await setup.undo('delete', log)
  expect(setup.records.get(personId)).toHaveProperty('primaryEmail', updated)
  expect(setup.points()).toMatchObject([{ value: updated }])
  await setup.del(log)
  expect(setup.records.has(personId)).toBe(false)
})

it('rejects a competing child primary-key claim and rolls the entire restore back', async () => {
  const setup = fixture()
  const first = setup.seed(original, { isPrimary: true })
  const later = setup.seed('retired@example.org', { deletedAt: clock })
  const { log } = await setup.del()
  const unrelated = Object.assign(new CustomerEntity(), { ...scope, id: randomUUID(), kind: 'person' })
  setup.records.set(later.id, Object.assign(new CustomerContactPoint(), later, { entity: unrelated }))
  jest.mocked(emitCustomersEvent).mockClear()
  await expect(setup.undo('delete', log)).rejects.toMatchObject({ status: 409 })
  expect(setup.records.has(personId)).toBe(false)
  expect(setup.records.has(first.id)).toBe(false)
  expect(setup.points()).toMatchObject([{ id: later.id, entity: { id: unrelated.id } }])
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('clears only the live primary and keeps secondaries when a legacy write submits null', async () => {
  const setup = fixture()
  const primary = setup.seed(original, { isPrimary: true, deliveryStatus: 'bounced', deliverySource: privateSource })
  const secondary = setup.seed(updated)
  const { log } = await setup.update({ primaryEmail: null })
  expect(setup.parent.primaryEmail).toBeNull()
  expect(primary.deletedAt).toBeInstanceOf(Date)
  expect(secondary.deletedAt).toBeNull()
  expect(secondary.isPrimary).toBe(false)
  await setup.undo('update', log)
  expect(primary).toMatchObject({ deletedAt: null, deliveryStatus: 'bounced', deliverySource: privateSource, isPrimary: true })
  expect(setup.parent.primaryEmail).toBe(original)
})

it('refuses update undo onto a missing parent when the edit logged contact rows it can no longer fence', async () => {
  const setup = fixture()
  setup.seed(original, { isPrimary: true, type: 'work', deliveryStatus: 'bounced' })
  const { log } = await setup.update({ primaryEmail: updated })
  setup.records.clear()
  jest.mocked(emitCustomersEvent).mockClear()
  await expect(setup.undo('update', log)).rejects.toMatchObject({ status: 409, body: { error: expect.any(String) } })
  expect(setup.records.size).toBe(0)
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('restores a missing parent on historical update undo without re-creating its contact rows', async () => {
  const setup = fixture()
  const { log } = await setup.update({ primaryEmail: updated })
  delete (log.commandPayload as { undo: { contactPoints?: unknown } }).undo.contactPoints
  setup.records.clear()
  jest.mocked(emitCustomersEvent).mockClear()
  setup.manager.find.mockClear()
  await setup.undo('update', log)
  expect(setup.records.get(personId)).toHaveProperty('primaryEmail', original)
  expect(setup.points()).toEqual([])
  expect(setup.manager.find.mock.calls.some(([ctor]) => ctor === CustomerContactPoint)).toBe(false)
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('writes plaintext under the plaintext policy but refuses a read requiring an unavailable key', async () => {
  process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'plaintext'
  const setup = fixture()
  setup.manager.flush.mockImplementation(async () => { answerMissingWriteDek(scope.tenantId, undefined, undefined) })
  const { result } = await setup.run('create', { ...scope, firstName: 'Ada', lastName: 'Hill', primaryEmail: original })
  const created = setup.records.get(result.entityId) as CustomerEntity
  const [point] = setup.points()
  expect(created.primaryEmail).toBe(original)
  expect(point).toMatchObject({ entity: created, value: original })
  await setup.run('update', { id: created.id, primaryEmail: updated })
  expect(created.primaryEmail).toBe(updated)
  expect(setup.points()).toMatchObject([{ id: point.id, value: updated }])
  const lookup = setup.manager.find.getMockImplementation()!
  point.value = ciphertext
  setup.manager.find.mockImplementation(async (ctor, where, opts) => {
    const matches = await lookup(ctor, where, opts)
    if (matches.includes(point)) throw new EncryptionUnavailableError()
    return matches
  })
  jest.mocked(emitCustomersEvent).mockClear()
  await expect(setup.run('update', { id: created.id, primaryEmail: original })).rejects.toMatchObject({ status: 503 })
  expect(created.primaryEmail).toBe(updated)
  expect(point.value).toBe(ciphertext)
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('rejects an unavailable key while creating the inline reconciliation row', async () => {
  process.env.OM_ENCRYPTION_UNAVAILABLE_POLICY = 'reject'
  const setup = fixture()
  setup.manager.flush.mockImplementation(async () => {
    if (setup.points().length) answerMissingWriteDek(scope.tenantId, undefined, undefined)
  })
  await expect(setup.update({ primaryEmail: updated })).rejects.toMatchObject({ status: 503 })
  expect(setup.points()).toEqual([])
  expect(setup.parent.primaryEmail).toBe(original)
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it.each(['delete snapshot', 'update undo'])('rolls back a 503 from the %s contact read', async action => {
  const setup = fixture()
  setup.seed(original, { isPrimary: true })
  const { log } = await setup.update({ primaryEmail: updated })
  const lookup = setup.manager.find.getMockImplementation()!
  setup.manager.find.mockImplementation(async (ctor, where, opts) => {
    if (ctor === CustomerContactPoint) throw new EncryptionUnavailableError()
    return lookup(ctor, where, opts)
  })
  jest.mocked(emitCustomersEvent).mockClear()
  await expect(action === 'delete snapshot' ? setup.del() : setup.undo('update', log)).rejects.toMatchObject({ status: 503 })
  expect(setup.records.has(personId)).toBe(true)
  expect(setup.points()).toMatchObject([{ value: updated }])
  expect(setup.parent.primaryEmail).toBe(updated)
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('a competing promotion and person update acquire the same parent lock first and complete in that order', async () => {
  const setup = fixture()
  setup.seed(original, { isPrimary: true })
  const secondary = setup.seed(updated)
  const locks: Array<{ actor: string; ctor: RowClass; id: unknown; refresh?: boolean }> = []
  const locked = Promise.withResolvers<void>()
  const waiting = Promise.withResolvers<void>()
  const committed = Promise.withResolvers<void>()
  const findOne = setup.manager.findOne.getMockImplementation()!
  const promotionManager = {
    ...setup.manager,
    begin: async () => {},
    commit: async () => { committed.resolve() },
    findOne: async (ctor: RowClass, where: Input, opts?: { lockMode?: LockMode; refresh?: boolean }) => {
      if (opts?.lockMode) locks.push({ actor: 'promotion', ctor, id: where.id, refresh: opts.refresh })
      return findOne(ctor, where, opts)
    },
  }
  setup.manager.findOne.mockImplementation(async (ctor, where, opts) => {
    if (opts?.lockMode) {
      locks.push({ actor: 'person', ctor, id: where.id, refresh: opts.refresh })
      waiting.resolve()
      await committed.promise
    }
    return findOne(ctor, where, opts)
  })
  const promote = commandRegistry.get('customers.contact_points.update')!.execute({ ...scope, id: secondary.id, isPrimary: true }, {
    ...setup.ctx, transactionalEm: promotionManager as unknown as EntityManager,
    bulkImport: { skipEvents: true, skipReindex: true },
    beforeTransactionalWrite: async () => { locked.resolve(); await waiting.promise },
  })
  await Promise.race([locked.promise, promote])
  const [, { log }] = await Promise.all([promote, setup.update({ primaryEmail: original })])
  expect(locks).toEqual([
    { actor: 'promotion', ctor: CustomerEntity, id: personId, refresh: true },
    { actor: 'person', ctor: CustomerEntity, id: personId, refresh: true },
  ])
  expect(log.commandPayload).toHaveProperty('undo.contactPoints.kinds.email.projection', { before: updated, after: original })
  expect(setup.points().filter(row => row.isPrimary)).toMatchObject([{ value: original }])
})

it('rolls back both legacy fields and a prior inline repair on a later child veto', async () => {
  const setup = fixture()
  setup.parent.primaryPhone = '+48600123456'
  const phone = setup.seed(setup.parent.primaryPhone, { kind: 'phone', isPrimary: true })
  const afterSuccess = jest.fn()
  const validate = jest.fn(async (input: MutationGuardInput) => ({
    ok: input.resourceId !== phone.id, status: 423, body: { code: 'record_locked' }, shouldRunAfterSuccess: true,
  }))
  registerMutationGuards([{ moduleId: 'customers', guards: [{
    id: 'customers.test', targetEntity: 'customers.contact_point', operations: ['create', 'update', 'delete'], validate, afterSuccess,
  }] }])
  await expect(setup.update({ primaryEmail: updated, primaryPhone: null }))
    .rejects.toMatchObject({ status: 423, body: { code: 'record_locked' } })
  expect(validate.mock.calls.map(([input]) => input.operation)).toEqual(['create', 'update', 'delete'])
  expect(setup.parent).toMatchObject({ primaryEmail: original, primaryPhone: phone.value, updatedAt: clock })
  expect(setup.points()).toEqual([phone])
  expect(phone.deletedAt).toBeNull()
  expect(afterSuccess).not.toHaveBeenCalled()
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})
