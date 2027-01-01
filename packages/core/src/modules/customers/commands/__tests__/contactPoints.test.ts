import { randomUUID } from 'node:crypto'
import { registerMutationGuards } from '@open-mercato/shared/lib/crud/mutation-guard-store'
import type { MutationGuardInput } from '@open-mercato/shared/lib/crud/mutation-guard-registry'
import type { EntityManager } from '@mikro-orm/postgresql'
import { asValue, createContainer } from 'awilix'
import {
  CommandBus, commandRegistry, type CommandRuntimeContext, type CommandUndoLogEntry,
} from '@open-mercato/shared/lib/commands'
import { registerCommandInterceptors } from '@open-mercato/shared/lib/commands/command-interceptor-store'
import { withAtomicFlush } from '@open-mercato/shared/lib/commands/flush'
import { getTransactionLifetime } from '@open-mercato/shared/lib/commands/transaction-lifetime'
import { EncryptionUnavailableError } from '@open-mercato/shared/lib/encryption/encryptionUnavailableError'
import { registerTelemetryErrorReporter } from '@open-mercato/shared/lib/telemetry/runtime'
import { CustomerContactPoint, CustomerDictionaryEntry, CustomerEntity } from '../../data/entities'
import { emitCustomersEvent } from '../../events'
import type { ChangedPoint, ContactPointItem, ContactPointReconcileResult } from '../../lib/contactPoints/types'
import '../contactPoints'

jest.mock('../../events', () => ({ emitCustomersEvent: jest.fn() }))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string, fallback?: string) => fallback ?? key, locale: 'en' }),
}))

type Op = 'create' | 'update' | 'delete' | 'reconcile'
type Result = ContactPointReconcileResult & {
  item: ContactPointItem; id: string; updatedAt: string; deletedAt: string; changedPoints: ChangedPoint[]; projectionChanged: string[]
}
const handler = (op: Op) => commandRegistry.get<unknown, Result>(`customers.contact_points.${op}`)!
const scope = { tenantId: randomUUID(), organizationId: randomUUID() }
const actorId = randomUUID()
const clock = new Date('2026-03-04T05:06:07.000Z')
const ciphertext = 'AAAAAAAAAAAAAAAA:AQ==:AAAAAAAAAAAAAAAAAAAAAA==:v1'
const optimisticLockSwitch = process.env.OM_OPTIMISTIC_LOCK

function fixture(kind: 'person' | 'company' = 'person') {
  const parent: CustomerEntity = Object.assign(new CustomerEntity(), {
    ...scope, id: randomUUID(), kind, updatedAt: new Date(clock), deletedAt: null, primaryEmail: null, primaryPhone: null,
  })
  const rows = new Map<string, CustomerContactPoint>()
  const logState = { claimed: false }
  const lookup = (entity: unknown, where: Record<string, unknown>, options?: { offset?: number }) => {
    const records = entity === CustomerEntity ? [parent] : entity === CustomerContactPoint ? [...rows.values()] : []
    return records.filter(record => Object.entries(where).every(([key, condition]) => {
      const field = Reflect.get(record, key)
      const actual = key === 'entity' ? field.id : field ?? null
      if (typeof condition === 'object' && condition !== null) {
        if ('$in' in condition && Array.isArray(condition.$in)) return condition.$in.includes(actual)
        if ('$ne' in condition) return condition.$ne !== actual
      }
      return condition === actual
    })).sort((left, right) => (left.deletedAt?.getTime() ?? 0) - (right.deletedAt?.getTime() ?? 0)
      || left.id.localeCompare(right.id)).slice(options?.offset ?? 0)
  }
  function save() {
    return { parent: { ...parent }, rows: [...rows.values()].map(row => ({ ...row })), claimed: logState.claimed }
  }
  let saved: ReturnType<typeof save> | null = null
  const mock = {
    begin: jest.fn(async () => { saved = save() }),
    commit: jest.fn(async () => { saved = null }),
    isInTransaction: () => saved !== null,
    rollback: jest.fn(async () => {
      if (!saved) throw new Error('[internal] Missing fixture transaction')
      Object.assign(parent, saved.parent)
      rows.clear()
      for (const data of saved.rows) rows.set(data.id, Object.assign(new CustomerContactPoint(), data))
      logState.claimed = saved.claimed
      saved = null
    }),
    find: jest.fn(async (...args: Parameters<typeof lookup>) => lookup(...args)),
    findOne: jest.fn(async (...args: Parameters<typeof lookup>) => lookup(...args)[0] ?? null),
    count: jest.fn(async (...args: Parameters<typeof lookup>) => lookup(...args).length),
    createQueryBuilder(entity: unknown) {
      let where: Record<string, unknown> = {}
      let offset = 0
      return {
        select() { return this },
        where(filter: Record<string, unknown>) { where = filter; return this },
        orderBy() { return this },
        offset(skip: number) { offset = skip; return this },
        async execute() { return lookup(entity, where).reverse().slice(offset) },
      }
    },
    create: jest.fn((_entity: typeof CustomerContactPoint, data: Partial<CustomerContactPoint>) => {
      const row = Object.assign(new CustomerContactPoint(), { id: randomUUID() }, data)
      rows.set(row.id, row)
      return row
    }),
    persist: jest.fn((row: CustomerContactPoint) => rows.set(row.id, row)),
    remove: jest.fn((row: CustomerContactPoint) => rows.delete(row.id)),
    flush: jest.fn(async () => undefined),
    nativeDelete: jest.fn(async (...args: Parameters<typeof lookup>) => {
      const matches = lookup(...args)
      for (const row of matches) rows.delete(row.id)
      return matches.length
    }),
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, values: object) => {
      const records = lookup(entity, where)
      for (const record of records) Object.assign(record, values)
      return records.length
    }),
    fork: jest.fn(() => em),
  }
  const em = mock as unknown as EntityManager
  const rbac = { userHasAllFeaturesWithEntityManager: jest.fn().mockResolvedValue(true) }
  const emitEvent = jest.fn().mockResolvedValue(undefined)
  const mark = jest.fn()
  function makeEngine() {
    return {
      markOrmEntityChange: mark,
      createCommandTransactionScope: () => ({ dataEngine: makeEngine(), complete: jest.fn().mockResolvedValue(undefined) }),
      flushOrmEntityChanges: jest.fn().mockResolvedValue(undefined),
    }
  }
  const container = createContainer().register({
    em: asValue(mock), dataEngine: asValue(makeEngine()), eventBus: asValue({ emitEvent }),
    rbacService: asValue(rbac), organizationHierarchyService: asValue({ resolveAncestorIds: async () => [] }),
  })
  const ctx: CommandRuntimeContext = {
    container, auth: { sub: actorId, tenantId: scope.tenantId, orgId: scope.organizationId },
    organizationScope: null, selectedOrganizationId: scope.organizationId, organizationIds: [scope.organizationId],
  }
  function seed(value: string, data: Partial<CustomerContactPoint> = {}) {
    const row = Object.assign(new CustomerContactPoint(), {
      ...scope, entity: parent, kind: 'email', value, normalizedValue: value.toLowerCase(), type: null,
      id: randomUUID(), updatedAt: new Date(clock), deletedAt: null, ...data,
    })
    rows.set(row.id, row)
    if (row.isPrimary && !row.deletedAt) {
      if (row.kind === 'email') parent.primaryEmail = kind === 'person' ? row.normalizedValue : row.value
      else parent.primaryPhone = row.value
    }
    return row
  }
  async function run(op: Op, input: object, context = ctx) {
    return handler(op).execute({ ...scope, ...input }, context)
  }
  const create = (value: string, input: object = {}) => run('create', { entityId: parent.id, kind: 'email', value, ...input })
  const update = (id: string, input: object = {}) => run('update', { id, ...input })
  const remove = (id: string) => run('delete', { id })
  const reconcile = (kinds: string[] = ['email']) => run('reconcile', { entityId: parent.id, kinds })
  async function log(op: Op, result: Result): Promise<CommandUndoLogEntry> {
    const built = await handler(op).buildLog!({ input: {}, snapshots: {}, result, ctx })
    return { ...built, commandPayload: built!.payload, commandId: handler(op).id, id: randomUUID() }
  }
  const undo = (op: Op, logEntry: CommandUndoLogEntry) => handler(op).undo!({ input: {}, ctx: { ...ctx, transactionalEm: em }, logEntry })
  const redo = (op: Op, logEntry: CommandUndoLogEntry) => handler(op).redo!({ input: {}, ctx: { ...ctx, transactionalEm: em }, logEntry })
  return { ctx, em, mock, rows, parent, create, update, remove, reconcile, run, seed, log, undo, redo, emitEvent, mark, logState, rbac }
}

afterEach(() => {
  registerMutationGuards([])
  jest.useRealTimers()
  jest.clearAllMocks()
  registerCommandInterceptors([])
  if (optimisticLockSwitch === undefined) delete process.env.OM_OPTIMISTIC_LOCK
  else process.env.OM_OPTIMISTIC_LOCK = optimisticLockSwitch
})

it('creates a scoped secondary without changing the parent and keeps values in the undo payload', async () => {
  const setup = fixture()
  const result = await setup.create(' Private@Example.org ')
  expect(result).toMatchObject({
    item: { entityId: setup.parent.id, value: 'Private@Example.org', normalizedValue: 'private@example.org', isPrimary: false },
    changedPoints: [], projectionChanged: [], entityUpdatedAt: clock.toISOString(),
  })
  expect(setup.rows.get(result.item.id)).toMatchObject(scope)
  expect(setup.mark).not.toHaveBeenCalled()
  const entry = await setup.log('create', result)
  expect(entry).toMatchObject({ resourceKind: 'customers.contact_point', resourceId: result.item.id, parentResourceId: setup.parent.id, parentResourceKind: 'customers.person' })
  expect(entry).not.toHaveProperty('context')
  expect(JSON.stringify(entry.snapshotAfter)).not.toContain('example.org')
  expect(JSON.stringify(entry.commandPayload)).toContain('Private@Example.org')
  expect(JSON.stringify(result)).not.toContain('deliverySource')
})

it.each([['person', 'new@example.org'], ['company', 'New@Example.org']] as const)('sets the %s projection and returns the demoted primary', async (kind, expected) => {
  const setup = fixture(kind)
  const old = setup.seed('Old@example.org', { isPrimary: true, deliveryStatus: 'bounced', deliverySource: 'private provenance' })
  const result = await setup.create('New@Example.org', { isPrimary: true })
  expect(setup.parent.primaryEmail).toBe(expected)
  expect(result).toMatchObject({ projectionChanged: ['email'], changedPoints: [{ id: old.id, change: 'updated', isPrimary: false, deliveryStatus: 'bounced' }] })
  expect(result.changedPoints[0]).not.toHaveProperty('deliverySource')
  expect(old.deliverySource).toBe('private provenance')
  expect(result.entityUpdatedAt > clock.toISOString()).toBe(true)
  expect(await setup.log('create', result)).toMatchObject({ context: { cacheAliases: [`customers.${kind}`] }, snapshotAfter: { primaryEmail: expected } })
  expect(setup.mark).toHaveBeenCalledTimes(1)
})

it('requires reconciliation before the binding and before changing rows', async () => {
  const setup = fixture()
  setup.parent.primaryEmail = 'legacy@example.org'
  setup.ctx.beforeTransactionalWrite = jest.fn()
  await expect(setup.create('new@example.org')).rejects.toMatchObject({ status: 409, body: { code: 'CONTACT_POINT_RECONCILIATION_REQUIRED', kind: 'email' } })
  expect(setup.ctx.beforeTransactionalWrite).not.toHaveBeenCalled()
  expect(setup.rows.size).toBe(0)
})

it.each(['create', 'update', 'delete', 'reconcile'] as const)('binds %s once on the owned transaction before writing', async op => {
  const setup = fixture()
  const row = setup.seed('original@example.org')
  const original = JSON.stringify(row)
  const input = op === 'create' ? { kind: 'email', entityId: setup.parent.id, value: 'other@example.org' }
    : op === 'reconcile' ? { entityId: setup.parent.id, kinds: [] } : { id: row.id }
  const rejection = new Error('binding rejected')
  const bind = jest.fn(async (em, bound) => {
    expect(em).toBe(setup.em)
    expect(bound).toEqual({ ...scope, ...input })
    expect(setup.mock.findOne).toHaveBeenCalledWith(CustomerEntity, expect.objectContaining({ id: setup.parent.id, tenantId: scope.tenantId }), expect.objectContaining({ refresh: true, lockMode: expect.anything() }))
    if (op === 'update' || op === 'delete') {
      expect(setup.mock.findOne).toHaveBeenCalledWith(CustomerContactPoint, expect.objectContaining({ id: row.id, tenantId: scope.tenantId, entity: setup.parent.id }), expect.objectContaining({ refresh: true }))
    }
    expect(setup.mock.flush).not.toHaveBeenCalled()
    throw rejection
  })
  await expect(setup.run(op, input, { ...setup.ctx, transactionalEm: setup.em, beforeTransactionalWrite: bind })).rejects.toBe(rejection)
  expect(bind).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(setup.rows.get(row.id))).toBe(original)
  expect(setup.mock.fork).not.toHaveBeenCalled()
  expect(emitCustomersEvent).not.toHaveBeenCalled()
})

it('binds a missing child and returns the uniform 404 for soft deletion on direct calls', async () => {
  const setup = fixture()
  const bind = jest.fn()
  await expect(setup.run('delete', { id: randomUUID() }, { ...setup.ctx, beforeTransactionalWrite: bind })).rejects.toMatchObject({ status: 404 })
  expect(bind).toHaveBeenCalledTimes(1)
  const row = setup.seed('removed@example.org', { deletedAt: new Date() })
  await expect(setup.update(row.id)).rejects.toMatchObject({ status: 404 })
})

it('binds a missing or foreign parent before the uniform 404 on create and reconcile', async () => {
  const setup = fixture()
  const mismatch = Object.assign(new Error('mismatch'), { status: 409 })
  const bind = jest.fn().mockRejectedValue(mismatch)
  const missing = randomUUID()
  await expect(setup.run('create', { entityId: missing, kind: 'email', value: 'new@example.org' }, { ...setup.ctx, beforeTransactionalWrite: bind }))
    .rejects.toBe(mismatch)
  await expect(setup.run('reconcile', { entityId: missing, kinds: ['email'] }, { ...setup.ctx, beforeTransactionalWrite: bind }))
    .rejects.toBe(mismatch)
  expect(bind).toHaveBeenCalledTimes(2)
  expect(bind).toHaveBeenNthCalledWith(1, expect.anything(), expect.objectContaining({ entityId: missing, kind: 'email' }))
  const accept = jest.fn()
  await expect(setup.run('create', { entityId: missing, kind: 'email', value: 'new@example.org' }, { ...setup.ctx, beforeTransactionalWrite: accept }))
    .rejects.toMatchObject({ status: 404 })
  expect(accept).toHaveBeenCalledTimes(1)
  expect(setup.rows.size).toBe(0)
})

it('uses only the trusted tenant and authorized parent organization', async () => {
  const setup = fixture()
  const foreign = randomUUID()
  const wrongTenant = setup.seed('a@example.org', { tenantId: foreign })
  const wrongOrg = setup.seed('b@example.org', { organizationId: foreign })
  const wrongParent = setup.seed('c@example.org', { entity: Object.assign(new CustomerEntity(), { id: foreign }) })
  for (const row of [wrongTenant, wrongOrg, wrongParent]) await expect(setup.update(row.id)).rejects.toMatchObject({ status: 404 })
  await expect(setup.create('x@example.org', { organizationId: foreign })).rejects.toMatchObject({ status: 404 })
  setup.mock.findOne.mockClear()
  await expect(setup.create('x@example.org', { tenantId: foreign })).rejects.toMatchObject({ status: 404 })
  expect(setup.mock.findOne).not.toHaveBeenCalled()
})

it('checks only the explicit parent token on a projection change and ignores the child header in direct dispatch', async () => {
  const setup = fixture()
  const row = setup.seed('new@example.org', { updatedAt: new Date(clock.getTime() - 10) })
  const stale = new Date(clock.getTime() - 20).toISOString()
  setup.ctx.request = new Request('https://example.test', { headers: { 'x-om-ext-optimistic-lock-expected-updated-at': setup.parent.updatedAt.toISOString() } })
  await expect(setup.update(row.id, { entityUpdatedAt: stale, isPrimary: true })).rejects.toMatchObject({ status: 409, body: { code: 'optimistic_lock_conflict' } })
  setup.ctx.request.headers.set('x-om-ext-optimistic-lock-expected-updated-at', stale)
  expect((await setup.update(row.id, { entityUpdatedAt: stale, value: 'NEW@example.org' })).entityUpdatedAt).toBe(clock.toISOString())
  await setup.update(row.id, { entityUpdatedAt: clock.toISOString(), isPrimary: true })
  process.env.OM_OPTIMISTIC_LOCK = 'off'
  await setup.update(row.id, { entityUpdatedAt: stale, isPrimary: false })
  expect(setup.parent.primaryEmail).toBeNull()
})

it('keeps increasing both row and parent tokens at a fixed clock, including reconciliation', async () => {
  jest.useFakeTimers().setSystemTime(clock)
  const setup = fixture()
  const first = setup.seed('first@example.org')
  const second = setup.seed('second@example.org')
  const promotion = await setup.update(first.id, { isPrimary: true })
  const swap = await setup.update(second.id, { isPrimary: true })
  expect(promotion.entityUpdatedAt > clock.toISOString()).toBe(true)
  expect(swap.entityUpdatedAt > promotion.entityUpdatedAt).toBe(true)
  expect(first.updatedAt.toISOString() > promotion.item.updatedAt).toBe(true)
  setup.parent.primaryEmail = 'legacy@example.org'
  expect((await setup.reconcile()).entityUpdatedAt > swap.entityUpdatedAt).toBe(true)
})

it('treats an update that changes no field as a no-op without a version, event or log', async () => {
  const setup = fixture()
  const primary = setup.seed('lead@example.org', { isPrimary: true })
  const secondary = setup.seed('Side@Example.org')
  const versions = () => [setup.parent.updatedAt, ...setup.rows.values()].map(entry => entry instanceof Date ? entry : entry.updatedAt)
    .map(version => version.toISOString())
  const unchanged = versions()
  const requests = [
    [secondary.id, { isPrimary: false }],
    [secondary.id, { value: ' Side@Example.org ', isPrimary: false }],
    [primary.id, { value: 'lead@example.org', isPrimary: true }],
  ] as const
  for (const [id, input] of requests) {
    const result = await setup.update(id, input)
    expect(result).toMatchObject({
      item: { id, updatedAt: clock.toISOString() }, changedPoints: [], projectionChanged: [], entityUpdatedAt: clock.toISOString(),
    })
    expect(await handler('update').buildLog!({ input: {}, snapshots: {}, result, ctx: setup.ctx })).toEqual({ skipLog: true })
  }
  expect(versions()).toEqual(unchanged)
  expect(emitCustomersEvent).not.toHaveBeenCalled()
  expect(setup.mark).not.toHaveBeenCalled()
  const edited = await setup.update(secondary.id, { value: 'side@example.org' })
  expect(edited.item.updatedAt > clock.toISOString()).toBe(true)
  expect(emitCustomersEvent).toHaveBeenCalledTimes(1)
})

it('keeps an unchanged legacy_unparsed value on resend and still validates a changed one', async () => {
  const setup = fixture()
  const legacy = { kind: 'phone', value: '600 100 200', normalizedValue: null, normalizationState: 'legacy_unparsed' } as const
  const row = setup.seed(legacy.value, legacy)
  const unchanged = await setup.update(row.id, { value: ' 600 100 200 ', isPrimary: false })
  expect(unchanged).toMatchObject({ item: { id: row.id, updatedAt: clock.toISOString() }, changedPoints: [], projectionChanged: [] })
  expect(await handler('update').buildLog!({ input: {}, snapshots: {}, result: unchanged, ctx: setup.ctx })).toEqual({ skipLog: true })
  const retyped = await setup.update(row.id, { value: '600 100 200', type: 'mobile' })
  expect(retyped.item).toMatchObject({ value: legacy.value, normalizationState: 'legacy_unparsed', type: 'mobile' })
  expect(setup.rows.get(row.id)).toMatchObject({ ...legacy, type: 'mobile' })
  await expect(setup.update(row.id, { value: '600 100 201' })).rejects.toMatchObject({ status: 422, body: { fieldErrors: { value: expect.any(String) } } })
  const repaired = await setup.update(row.id, { value: '+48 600 100 200' })
  expect(repaired.item).toMatchObject({ value: '+48600100200', normalizationState: 'valid' })
})

it('preserves canonical-equivalent delivery health and resets it for a new destination', async () => {
  const setup = fixture()
  const health = { deliveryStatus: 'bounced' as const, deliveryStatusAt: new Date(clock), deliverySource: 'smtp' }
  const row = setup.seed('first@example.org', health)
  await setup.update(row.id, { value: 'First@Example.org', isPrimary: true })
  expect(row).toMatchObject(health)
  await setup.update(row.id, { isPrimary: false })
  expect(row).toMatchObject(health)
  await setup.update(row.id, { value: 'second@example.org' })
  expect(row).toMatchObject({ deliveryStatus: 'unknown', deliveryStatusAt: null, deliverySource: null })
})

it('distinguishes verified duplicates, unreadable identities and unreadable copied provenance', async () => {
  const setup = fixture()
  const row = setup.seed('exist@example.org')
  await expect(setup.create('EXIST@example.org')).rejects.toMatchObject({ status: 409, body: { code: 'CONTACT_POINT_DUPLICATE' } })
  setup.rows.get(row.id)!.normalizedValue = ciphertext
  await expect(setup.create('new@example.org')).rejects.toMatchObject({ status: 500, body: { code: 'CONTACT_POINT_UNREADABLE' } })
  expect(setup.rows.size).toBe(1)
  await setup.create('+48 600 100 200', { kind: 'phone' })
  Object.assign(setup.rows.get(row.id)!, { normalizedValue: row.value, deliverySource: ciphertext })
  await expect(setup.update(row.id, { value: 'changed@example.org' })).rejects.toMatchObject({ status: 500, body: { code: 'CONTACT_POINT_UNREADABLE' } })
  await setup.create('sibling@example.org')
  expect(setup.rows.get(row.id)!.value).toBe(row.value)
})

it('validates the resulting non-primary count after promotion, demotion and creation', async () => {
  const setup = fixture()
  const secondary = Array.from({ length: 50 }, (_, index) => setup.seed(`s${index}@example.org`))
  const primary = await setup.create('primary@example.org', { isPrimary: true })
  const limit = { status: 422, body: { code: 'CONTACT_POINT_LIMIT', error: expect.any(String) } }
  await expect(setup.create('extra@example.org')).rejects.toMatchObject(limit)
  await expect(setup.create('extra@example.org', { isPrimary: true })).rejects.toMatchObject(limit)
  await expect(setup.update(primary.item.id, { isPrimary: false })).rejects.toMatchObject(limit)
  await setup.update(secondary[0].id, { isPrimary: true })
  expect([...setup.rows.values()].filter(row => !row.isPrimary)).toHaveLength(50)
})

it('validates types, canonicalizes phones and reports value rules as 422', async () => {
  const setup = fixture()
  const row = setup.seed('original@example.org', { type: 'removed' })
  expect((await setup.update(row.id, { type: 'removed' })).item.type).toBe('removed')
  await expect(setup.update(row.id, { type: 'switchboard' })).rejects.toMatchObject({ status: 422, body: { fieldErrors: { type: expect.any(String) } } })
  for (const value of ['   ', '+0123456789', '600 100 200', '9'.repeat(51)]) {
    await expect(setup.create(value, { kind: 'phone' })).rejects.toMatchObject({ status: 422, body: { fieldErrors: { value: expect.any(String) } } })
  }
  const result = await setup.create('+48 600 100 200', { kind: 'phone', type: 'mobile' })
  expect(result.item).toMatchObject({ value: '+48600100200', typeEntry: { label: 'Mobile' } })
  expect(setup.mock.create).not.toHaveBeenCalledWith(CustomerDictionaryEntry, expect.anything())
})

it('soft-deletes the primary, clears the projection and retains only the fifty newest tombstones', async () => {
  const setup = fixture()
  const old = Array.from({ length: 50 }, (_, index) => setup.seed(`deleted${index}@example.org`, { deletedAt: new Date(index + 1) }))
  const row = setup.seed('primary@example.org', { isPrimary: true })
  const result = await setup.remove(row.id)
  expect(result).toMatchObject({ id: row.id, updatedAt: expect.any(String), deletedAt: expect.any(String), projectionChanged: ['email'], changedPoints: [] })
  expect(setup.parent.primaryEmail).toBeNull()
  expect(setup.rows.size).toBe(50)
  expect(setup.rows.has(old[0].id)).toBe(false)
  expect(emitCustomersEvent).toHaveBeenCalledTimes(1)
})

it('omits an immediately purged tombstone from the delete and delete-redo audit post-state and refuses its undo', async () => {
  jest.useFakeTimers().setSystemTime(clock)
  const later = (setup: ReturnType<typeof fixture>) => Array.from({ length: 50 }, (_, index) =>
    setup.seed(`later${index}@example.org`, { deletedAt: new Date(clock.getTime() + 60_000 + index) }))
  const setup = fixture()
  const purgedOnDelete = setup.seed('purged@example.org')
  later(setup)
  const deleted = await setup.remove(purgedOnDelete.id)
  expect(deleted).toMatchObject({ id: purgedOnDelete.id, deletedAt: expect.any(String), changedPoints: [] })
  expect(setup.rows.has(purgedOnDelete.id)).toBe(false)
  expect(emitCustomersEvent).toHaveBeenLastCalledWith('customers.contact_point.deleted',
    expect.objectContaining({ id: purgedOnDelete.id, updatedAt: deleted.updatedAt }), expect.anything())
  const deleteEntry = await setup.log('delete', deleted)
  expect(deleteEntry.snapshotAfter).toEqual({ contactPoints: [] })
  await expect(setup.undo('delete', deleteEntry)).rejects.toMatchObject({ status: 409 })

  const replayed = fixture()
  const redone = replayed.seed('redone@example.org')
  const firstEntry = await replayed.log('delete', await replayed.remove(redone.id))
  await replayed.undo('delete', firstEntry)
  expect(replayed.rows.get(redone.id)?.deletedAt).toBeNull()
  later(replayed)
  const again = await replayed.redo('delete', firstEntry)
  expect(replayed.rows.has(redone.id)).toBe(false)
  const redoEntry = await replayed.log('delete', again)
  expect(redoEntry.snapshotAfter).toEqual({ contactPoints: [] })
  await expect(replayed.undo('delete', redoEntry)).rejects.toMatchObject({ status: 409 })
})

it('reconciles a cleared primary and omits its immediately purged tombstone from changedPoints', async () => {
  jest.useFakeTimers().setSystemTime(clock)
  const setup = fixture()
  const primary = setup.seed('primary@example.org', { isPrimary: true })
  setup.parent.primaryEmail = null
  for (let index = 0; index < 50; index++) {
    setup.seed(`deleted${index}@example.org`, { deletedAt: new Date(clock.getTime() + 1000 + index) })
  }

  const result = await setup.reconcile(['email'])

  expect(result).toMatchObject({
    previousEntityUpdatedAt: clock.toISOString(), changedPoints: [],
    reconciliation: { email: 'reconciled', phone: 'reconciled' },
  })
  expect(result.entityUpdatedAt > result.previousEntityUpdatedAt).toBe(true)
  expect(setup.parent.updatedAt.toISOString()).toBe(result.entityUpdatedAt)
  expect(setup.rows.has(primary.id)).toBe(false)
  expect(setup.rows.size).toBe(50)
  expect(emitCustomersEvent).toHaveBeenCalledTimes(1)
  expect(emitCustomersEvent).toHaveBeenCalledWith(
    'customers.contact_point.deleted',
    expect.objectContaining({ id: primary.id, entityId: setup.parent.id, kind: 'email', ...scope }),
    { persistent: true, ...scope },
  )
})

it('reconciles idempotently and gives the parent its own related, non-undoable log', async () => {
  const setup = fixture()
  setup.parent.primaryEmail = 'Legacy@Example.org'
  const initial = await setup.reconcile([])
  expect(initial).toMatchObject({
    reconciliation: { email: 'required', phone: 'reconciled' }, previousEntityUpdatedAt: clock.toISOString(),
    entityUpdatedAt: clock.toISOString(), changedPoints: [],
  })
  const updated = await setup.reconcile()
  expect(updated).toMatchObject({
    projection: { email: 'Legacy@Example.org', phone: null }, previousEntityUpdatedAt: initial.entityUpdatedAt,
    changedPoints: [{ change: 'created', value: 'Legacy@Example.org' }], reconciliation: { email: 'reconciled', phone: 'reconciled' },
  })
  const noOp = await setup.reconcile()
  expect(noOp).toMatchObject({ entityUpdatedAt: updated.entityUpdatedAt, previousEntityUpdatedAt: updated.entityUpdatedAt, changedPoints: [] })
  expect(setup.mark).toHaveBeenCalledTimes(1)
  expect(handler('reconcile').isUndoable).toBe(false)
  const entry = await setup.log('reconcile', updated)
  expect(entry).toMatchObject({ parentResourceKind: 'customers.person', parentResourceId: setup.parent.id,
    resourceKind: 'customers.contact_point_reconcile', resourceId: setup.parent.id, context: { cacheAliases: ['customers.person'] } })
  expect(JSON.stringify(entry.snapshotAfter)).not.toContain('Legacy@Example.org')
  expect((await setup.log('reconcile', noOp))).not.toHaveProperty('context')
})

it('reads each requested kind once under the parent lock and audits the reconciliation plan it applied', async () => {
  const setup = fixture()
  setup.parent.primaryEmail = 'Legacy@Example.org'
  setup.parent.primaryPhone = '+48 600 700 800'
  setup.mock.find.mockClear()
  const result = await setup.reconcile(['email', 'phone'])
  const liveReads = setup.mock.find.mock.calls.filter(([entity, where]) =>
    entity === CustomerContactPoint && where.deletedAt === null && !('id' in where))
  expect(liveReads.map(([, where]) => where.kind)).toEqual(['email', 'phone'])
  const entry = await setup.log('reconcile', result)
  expect(entry.commandPayload).toMatchObject({ plan: { op: 'reconcile', entityId: setup.parent.id, actions: [
    { kind: 'email', id: null, action: 'create' }, { kind: 'phone', id: null, action: 'create' },
  ] } })
})

it.each(['create', 'update', 'delete'] as const)('atomically replays %s with the same IDs and logs fresh redo versions', async op => {
  const setup = fixture()
  expect(handler(op)).toMatchObject({ atomicReplay: true, isUndoable: true })
  const source = setup.seed('original@example.org', { isPrimary: true, deliverySource: 'verified' })
  const result = op === 'create' ? await setup.create('new@example.org', { isPrimary: true })
    : op === 'delete' ? await setup.remove(source.id) : await setup.update(source.id, { value: 'new@example.org' })
  const id = result.item?.id ?? result.id
  const entry = await setup.log(op, result)
  setup.mock.fork.mockClear()
  setup.parent.updatedAt = new Date(setup.parent.updatedAt.getTime() + 100)
  await setup.undo(op, entry)
  expect(setup.parent.primaryEmail).toBe('original@example.org')
  expect(setup.rows.get(source.id)).toMatchObject({ isPrimary: true, deliverySource: 'verified' })
  if (op === 'create') expect(setup.rows.has(id)).toBe(false)
  const redone = await setup.redo(op, entry)
  expect(redone.item?.id ?? redone.id).toBe(id)
  const redoVersion = redone.item?.updatedAt ?? redone.updatedAt
  expect(redoVersion > (result.item?.updatedAt ?? result.updatedAt)).toBe(true)
  const newEntry = await setup.log(op, redone)
  const logged = newEntry.commandPayload as { undo: { rows: { after: ContactPointItem }[] } }
  expect(logged.undo.rows.find(change => change.after.id === id)?.after.updatedAt).toBe(redoVersion)
  await expect(setup.undo(op, entry)).rejects.toMatchObject({ status: 409 })
  await setup.undo(op, newEntry)
  expect(setup.parent.primaryEmail).toBe('original@example.org')
  expect(setup.mock.fork).not.toHaveBeenCalled()
})

it('rejects the new undo after an intervening edit and refuses redo across a case-only value change', async () => {
  const setup = fixture()
  const row = setup.seed('original@example.org')
  const result = await setup.update(row.id, { value: 'new@example.org' })
  const entry = await setup.log('update', result)
  await setup.undo('update', entry)
  await setup.update(row.id, { value: 'Original@Example.org' })
  await expect(setup.redo('update', entry)).rejects.toMatchObject({ status: 409 })
  await setup.update(row.id, { value: 'original@example.org' })
  const newEntry = await setup.log('update', await setup.redo('update', entry))
  await setup.update(row.id, { value: 'NEW@example.org' })
  await expect(setup.undo('update', newEntry)).rejects.toMatchObject({ status: 409 })
})

it('fences intervening promotions and exact projection spelling', async () => {
  const setup = fixture('company')
  const first = setup.seed('first@example.org', { isPrimary: true })
  const second = setup.seed('second@example.org')
  const result = await setup.update(second.id, { isPrimary: true })
  const entry = await setup.log('update', result)
  setup.parent.primaryEmail = 'SECOND@example.org'
  await expect(setup.undo('update', entry)).rejects.toMatchObject({ status: 409 })
  expect(setup.parent.primaryEmail).toBe('SECOND@example.org')
  setup.parent.primaryEmail = 'second@example.org'
  await setup.update(first.id, { isPrimary: true })
  await expect(setup.undo('update', entry)).rejects.toMatchObject({ status: 409 })
  expect(setup.rows.get(first.id)!.isPrimary).toBe(true)
})

it.each(['duplicate', 'limit', 'purge'])('validates %s on undo before restoring a deleted row', async failure => {
  const setup = fixture()
  const child = setup.seed('removed@example.org')
  const entry = await setup.log('delete', await setup.remove(child.id))
  if (failure === 'duplicate') setup.seed('REMOVED@example.org')
  if (failure === 'limit') for (let index = 0; index < 50; index++) setup.seed(`s${index}@example.org`)
  if (failure === 'purge') setup.rows.delete(child.id)
  const count = setup.rows.size
  await expect(setup.undo('delete', entry)).rejects.toMatchObject({ status: 409 })
  expect(setup.rows.size).toBe(count)
  if (failure !== 'purge') expect(setup.rows.get(child.id)!.deletedAt).toBeTruthy()
})

it('declares both parent permission pairs for contact point undo and redo', () => {
  for (const op of ['create', 'update', 'delete'] as const) {
    expect(handler(op).replayAuthorization).toEqual({
      features: [
        ['customers.people.view', 'customers.people.manage'],
        ['customers.companies.view', 'customers.companies.manage'],
      ],
    })
  }
})

it('checks the live parent permissions before claiming an undo or redo log', async () => {
  const setup = fixture('company')
  const logEntry = await setup.log('create', await setup.create('new@example.org'))
  const ctx = { ...setup.ctx, transactionalEm: setup.em }
  const authorize = (operation: 'undo' | 'redo') =>
    handler('create').authorizeReplay!({ operation, input: {}, ctx, logEntry })
  for (const operation of ['undo', 'redo'] as const) {
    setup.rbac.userHasAllFeaturesWithEntityManager.mockImplementation((_em, _actor, features: string[]) =>
      features.every(feature => feature.startsWith('customers.people.')))
    await expect(authorize(operation)).rejects.toMatchObject({ status: 404 })
    setup.rbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
    await expect(authorize(operation)).resolves.toBeUndefined()
  }
  expect(setup.logState.claimed).toBe(false)
})

it('reauthorizes execute, undo and redo with both parent features', async () => {
  const setup = fixture('company')
  const result = await setup.create('new@example.org')
  const entry = await setup.log('create', result)
  for (const granted of ['customers.companies.view', 'customers.companies.manage']) {
    setup.rbac.userHasAllFeaturesWithEntityManager.mockImplementation((_em, _actor, features: string[]) =>
      features.every(feature => feature === granted))
    await expect(setup.create('other@example.org')).rejects.toMatchObject({ status: 404 })
    await expect(setup.undo('create', entry)).rejects.toMatchObject({ status: 404 })
    await expect(setup.redo('create', entry)).rejects.toMatchObject({ status: 404 })
  }
  expect(setup.rows.size).toBe(1)
})

it('denies an unauthorized direct caller and replay with the uniform 404 before reading encrypted parent projections', async () => {
  const setup = fixture()
  const result = await setup.create('new@example.org')
  const entry = await setup.log('create', result)
  const failure = new EncryptionUnavailableError()
  const lookup = setup.mock.findOne.getMockImplementation()!
  setup.mock.findOne.mockImplementation(async (...args) => {
    const [entity, , options] = args
    if (entity === CustomerEntity && !(options && 'fields' in options)) throw failure
    return lookup(...args)
  })
  setup.rbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(false)
  await expect(setup.create('other@example.org')).rejects.toMatchObject({ status: 404 })
  await expect(setup.update(result.item.id, { value: 'changed@example.org' })).rejects.toMatchObject({ status: 404 })
  await expect(setup.remove(result.item.id)).rejects.toMatchObject({ status: 404 })
  await expect(setup.reconcile()).rejects.toMatchObject({ status: 404 })
  await expect(setup.undo('create', entry)).rejects.toMatchObject({ status: 404 })
  await expect(setup.redo('create', entry)).rejects.toMatchObject({ status: 404 })
  setup.rbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
  await expect(setup.create('other@example.org')).rejects.toBe(failure)
  expect([...setup.rows.values()].map(row => row.value)).toEqual(['new@example.org'])
})

it('honors multi-organization command scope and scoped system actors', async () => {
  const setup = fixture()
  const other = randomUUID()
  setup.ctx.selectedOrganizationId = other
  setup.ctx.organizationScope = {
    tenantId: scope.tenantId, selectedId: other, allowedIds: [scope.organizationId, other], filterIds: [other],
  }
  await setup.create('multi@example.org')
  setup.ctx.organizationScope.allowedIds = [other]
  await expect(setup.create('denied@example.org')).rejects.toMatchObject({ status: 404 })
  setup.ctx.organizationScope.allowedIds = [scope.organizationId, other]
  setup.ctx.auth = null
  setup.ctx.systemActor = true
  setup.rbac.userHasAllFeaturesWithEntityManager.mockResolvedValue(false)
  await setup.create('system@example.org')
})

it('rejects an organization outside the command scope before reading or locking any parent or child row', async () => {
  const setup = fixture()
  const point = setup.seed('kept@example.org', { isPrimary: true })
  const other = randomUUID()
  setup.ctx.selectedOrganizationId = other
  setup.ctx.organizationScope = { tenantId: scope.tenantId, selectedId: other, allowedIds: [other], filterIds: [other] }
  setup.mock.findOne.mockClear()
  setup.mock.find.mockClear()
  await expect(setup.create('denied@example.org')).rejects.toMatchObject({ status: 404 })
  await expect(setup.update(point.id, { value: 'changed@example.org' })).rejects.toMatchObject({ status: 404 })
  await expect(setup.remove(point.id)).rejects.toMatchObject({ status: 404 })
  await expect(setup.reconcile()).rejects.toMatchObject({ status: 404 })
  expect(setup.mock.findOne).not.toHaveBeenCalled()
  expect(setup.mock.find).not.toHaveBeenCalled()
  expect(setup.rows.get(point.id)).toMatchObject({ value: 'kept@example.org', deletedAt: null })
})

it('maps only the named primary constraint and rolls back without retry', async () => {
  const setup = fixture()
  const report = jest.fn()
  const release = registerTelemetryErrorReporter(report)
  try {
    setup.mock.flush.mockRejectedValueOnce({ cause: { code: '23505', constraint: 'customer_contact_points_primary_uniq' } })
    await expect(setup.create('new@example.org')).rejects.toMatchObject({ status: 500, body: { code: 'CONTACT_POINT_PRIMARY_INVARIANT' } })
    expect(report).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ code: 'customers.contact_point_primary_invariant' }))
    const other = { code: '23505', constraint: 'other_unique' }
    setup.mock.flush.mockRejectedValueOnce(other)
    await expect(setup.create('new@example.org')).rejects.toBe(other)
    expect(setup.mock.begin).toHaveBeenCalledTimes(2)
    expect(setup.rows.size).toBe(0)
  } finally { release() }
})

it('propagates unavailable keys unchanged on read, write, reconcile and undo and rolls back', async () => {
  const setup = fixture()
  const failure = new EncryptionUnavailableError()
  setup.mock.findOne.mockRejectedValueOnce(failure)
  await expect(setup.create('new@example.org')).rejects.toBe(failure)
  setup.mock.flush.mockRejectedValueOnce(failure)
  await expect(setup.create('new@example.org')).rejects.toBe(failure)
  setup.parent.primaryEmail = 'legacy@example.org'
  setup.mock.flush.mockRejectedValueOnce(failure)
  await expect(setup.reconcile()).rejects.toBe(failure)
  expect(setup.rows.size).toBe(0)
  setup.parent.primaryEmail = null
  const result = await setup.create('new@example.org')
  const entry = await setup.log('create', result)
  setup.mock.flush.mockRejectedValueOnce(failure)
  await expect(setup.undo('create', entry)).rejects.toBe(failure)
  expect(setup.rows.has(result.item.id)).toBe(true)
  expect(emitCustomersEvent).toHaveBeenCalledTimes(1)
})

it('uses the final interceptor input for planning, validation, the route binding and the log', async () => {
  const setup = fixture()
  const bus = new CommandBus()
  const log = jest.fn(async input => ({ ...input, id: randomUUID() }))
  setup.ctx.container.register('actionLogService', asValue({ log }))
  const first = setup.seed('first@example.org')
  const target = setup.seed('second@example.org')
  const input = { ...scope, id: first.id, isPrimary: false }
  const rewritten = { id: target.id, isPrimary: true, value: 'Changed@example.org' }
  const beforeExecute = jest.fn().mockResolvedValue({ modifiedInput: rewritten })
  registerCommandInterceptors([{ moduleId: 'customers', interceptors: [{
    id: 'customers.rewrite', targetCommand: handler('update').id, beforeExecute,
  }] }])
  const bind = jest.fn()
  await withAtomicFlush(setup.em, [async () => {
    const { ambient } = await bus.execute(handler('update').id, { input, ctx: {
      ...setup.ctx, transactionalEm: setup.em, transactionLifetime: getTransactionLifetime(setup.em)!, beforeTransactionalWrite: bind,
    } })
    expect(ambient?.tentativeResult).toMatchObject({ item: { id: target.id, isPrimary: true }, projectionChanged: ['email'] })
    expect(bind).toHaveBeenCalledWith(setup.em, { ...scope, ...rewritten })
    expect(log).toHaveBeenCalledWith(expect.objectContaining({
      commandPayload: expect.objectContaining({ __redoInput: { ...scope, ...rewritten } }),
    }), setup.em)
    expect(emitCustomersEvent).not.toHaveBeenCalled()
  }], { transaction: true })
  expect(setup.parent.primaryEmail).toBe('changed@example.org')
  expect(setup.rows.get(first.id)!.isPrimary).toBe(false)
  beforeExecute.mockResolvedValue({ modifiedInput: { value: ' ' } })
  await expect(bus.execute(handler('update').id, { input, ctx: setup.ctx })).rejects.toMatchObject({ status: 422 })
  beforeExecute.mockResolvedValue({ ok: false, status: 423, body: { error: 'custom contract' } })
  await expect(bus.execute(handler('update').id, { input, ctx: setup.ctx })).rejects.toMatchObject({ status: 423, body: { error: 'custom contract' } })
})

it('rolls back the domain mutation and scheduled events if the ambient log cannot be encrypted', async () => {
  const setup = fixture()
  const failure = new EncryptionUnavailableError()
  setup.ctx.container.register('actionLogService', asValue({ log: jest.fn().mockRejectedValue(failure) }))
  const bus = new CommandBus()
  await expect(withAtomicFlush(setup.em, [async () => {
    await bus.execute(handler('create').id, {
      input: { ...scope, entityId: setup.parent.id, kind: 'email', value: 'new@example.org', isPrimary: true },
      ctx: { ...setup.ctx, transactionalEm: setup.em, transactionLifetime: getTransactionLifetime(setup.em)! },
    })
  }], { transaction: true })).rejects.toBe(failure)
  expect(setup.parent.primaryEmail).toBeNull()
  expect(setup.rows.size).toBe(0)
  expect(emitCustomersEvent).not.toHaveBeenCalled()
  expect(setup.emitEvent).not.toHaveBeenCalled()
})

it('keeps the original action log claimable when an atomic bus undo fails its version fence', async () => {
  const setup = fixture()
  const result = await setup.create('new@example.org')
  const source = await setup.log('create', result)
  const row = setup.rows.get(result.item.id)!
  const version = row.updatedAt
  row.updatedAt = new Date(version.getTime() + 1)
  const service = {
    findByUndoToken: jest.fn().mockResolvedValue(source),
    claimForUndo: jest.fn(async (_id: string, em: EntityManager) => {
      expect(em).toBe(setup.em)
      if (setup.logState.claimed) return false
      setup.logState.claimed = true
      return true
    }),
    markUndone: jest.fn(),
  }
  setup.ctx.container.register('actionLogService', asValue(service))
  setup.mock.fork.mockClear()
  const bus = new CommandBus()
  await expect(bus.undo('test-token', setup.ctx)).rejects.toMatchObject({ status: 409 })
  expect(setup.logState.claimed).toBe(false)
  expect(service.markUndone).not.toHaveBeenCalled()
  setup.rows.get(row.id)!.updatedAt = version
  await bus.undo('test-token', setup.ctx)
  expect(service.markUndone).toHaveBeenCalledTimes(1)
  expect(setup.mock.fork).not.toHaveBeenCalled()
  expect(setup.rows.size).toBe(0)
})

it('uses plaintext captured before the encryption subscriber seals the managed row', async () => {
  const setup = fixture()
  setup.mock.flush.mockImplementation(async () => {
    for (const row of setup.rows.values()) Object.assign(row, { value: ciphertext, normalizedValue: ciphertext })
  })
  const result = await setup.create('New@Example.org')
  expect(result.item.value).toBe('New@Example.org')
  const entry = await setup.log('create', result)
  expect(JSON.stringify(entry.commandPayload)).not.toContain(ciphertext)
  expect(JSON.stringify(entry.commandPayload)).toContain('New@Example.org')
})

it('reconciles one kind alongside a corrupt primary of the other kind', async () => {
  const setup = fixture()
  setup.seed('+48123456789', { kind: 'phone', isPrimary: true, normalizedValue: ciphertext })
  setup.parent.primaryEmail = 'legacy@example.org'
  const result = await setup.reconcile(['email'])
  expect(result.reconciliation).toEqual({ email: 'reconciled', phone: 'required' })
  expect(result.changedPoints.map(row => row.kind)).toEqual(['email'])
})

it('reuses the replay transaction for the new redo log and undoes that entry with fresh versions', async () => {
  jest.useFakeTimers().setSystemTime(clock)
  const setup = fixture()
  const bus = new CommandBus()
  const logs = new Map<string, CommandUndoLogEntry>()
  const service = {
    log: jest.fn(async (metadata: CommandUndoLogEntry) => {
      const row = { ...metadata, id: randomUUID() }
      logs.set(row.undoToken!, row)
      return row
    }),
    findByUndoToken: jest.fn(async (token: string) => logs.get(token)),
    claimForRedo: jest.fn().mockResolvedValue(true),
    claimForUndo: jest.fn().mockResolvedValue(true),
    markUndone: jest.fn(),
  }
  setup.ctx.container.register('actionLogService', asValue(service))
  const input = { ...scope, entityId: setup.parent.id, kind: 'email', value: 'primary@example.org', isPrimary: true }
  const created = await bus.execute<typeof input, Result>(handler('create').id, { input, ctx: setup.ctx })
  const source = created.logEntry!
  await bus.undo(source.undoToken!, setup.ctx)
  expect(setup.rows.size).toBe(0)
  setup.mock.fork.mockClear()
  const redone = await bus.execute<typeof input, Result>(handler('create').id, { input, ctx: setup.ctx, redoLogEntry: source })
  expect(redone.result.item.id).toBe(created.result.item.id)
  expect(redone.result.item.updatedAt > created.result.item.updatedAt).toBe(true)
  expect(service.log).toHaveBeenLastCalledWith(expect.objectContaining({
    resourceId: source.resourceId, changes: expect.not.objectContaining({ value: expect.anything() }),
  }), setup.em)
  await bus.undo(redone.logEntry!.undoToken!, setup.ctx)
  expect(setup.rows.size).toBe(0)
  expect(setup.mock.fork).not.toHaveBeenCalled()
  expect(setup.parent.primaryEmail).toBeNull()
})

describe('contact point cascade guards', () => {
  function guard(validate: (input: MutationGuardInput) => { ok: boolean; modifiedPayload?: Record<string, unknown> }) {
    const afterSuccess = jest.fn()
    const check = jest.fn(async (input: MutationGuardInput) => ({
      status: 423, body: { code: 'record_locked', resourceId: input.resourceId },
      shouldRunAfterSuccess: true, ...validate(input),
    }))
    registerMutationGuards([{ moduleId: 'customers', guards: [{
      id: 'customers.test', targetEntity: '*', operations: ['update', 'delete', 'create'], validate: check, afterSuccess,
    }] }])
    return { check, afterSuccess }
  }

  it.each(['promotion', 'reconciliation'])('rolls back %s when a parent or sibling refuses the write', async operation => {
    for (const blocked of ['parent', 'primary']) {
      const setup = fixture()
      const primary = setup.seed('old@example.org', { isPrimary: true })
      const next = setup.seed('new@example.org')
      if (operation === 'reconciliation') setup.parent.primaryEmail = next.value
      const previous = setup.parent.primaryEmail
      const id = blocked === 'parent' ? setup.parent.id : primary.id
      const { afterSuccess } = guard(input => ({ ok: input.resourceId !== id }))
      const write = operation === 'promotion' ? setup.update(next.id, { isPrimary: true }) : setup.reconcile()
      await expect(write).rejects.toMatchObject({ status: 423, body: { code: 'record_locked', resourceId: id } })
      expect(setup.parent).toMatchObject({ primaryEmail: previous, updatedAt: clock })
      expect(setup.rows.get(primary.id)).toMatchObject({ isPrimary: true, updatedAt: clock })
      expect(setup.rows.get(next.id)).toMatchObject({ isPrimary: false, updatedAt: clock })
      expect(afterSuccess).not.toHaveBeenCalled()
      expect(setup.mock.rollback).toHaveBeenCalledTimes(1)
    }
  })

  it('passes only the parent version to a projected company and commits both callbacks in the outer transaction', async () => {
    const setup = fixture('company')
    const primary = setup.seed('old@example.org', { isPrimary: true })
    const next = setup.seed('new@example.org')
    const versionHeader = 'x-om-ext-optimistic-lock-expected-updated-at'
    setup.ctx.request = new Request('https://example.test', { headers: {
      [versionHeader]: 'child-version', 'x-om-record-lock-token': 'child-lock',
      'x-om-record-lock-resolution': 'accept_mine', 'x-om-record-lock-resource-id': next.id,
    } })
    const { check, afterSuccess } = guard(() => ({ ok: true }))
    await withAtomicFlush(setup.em, [async () => {
      await setup.run('update', { id: next.id, isPrimary: true, entityUpdatedAt: clock.toISOString() },
        { ...setup.ctx, transactionalEm: setup.em })
      expect(afterSuccess).not.toHaveBeenCalled()
    }], { transaction: true })
    const inputs = check.mock.calls.map(([input]) => input)
    expect(inputs).toMatchObject([
      { ...scope, resourceKind: 'customers.company', resourceId: setup.parent.id, mutationPayload: { primaryEmail: next.value } },
      { ...scope, resourceKind: 'customers.contact_point', resourceId: primary.id, mutationPayload: { isPrimary: false } },
    ])
    expect(inputs.map(input => Object.fromEntries(input.requestHeaders))).toEqual([{ [versionHeader]: clock.toISOString() }, {}])
    expect(setup.ctx.request.headers.get(versionHeader)).toBe('child-version')
    expect(afterSuccess.mock.calls.map(([input]) => input.resourceId)).toEqual([setup.parent.id, primary.id])
  })

  it('rejects a guard rewrite that would change the locked projection plan', async () => {
    const setup = fixture()
    const primary = setup.seed('old@example.org', { isPrimary: true })
    const { afterSuccess } = guard(() => ({ ok: true, modifiedPayload: { primaryEmail: 'different@example.org' } }))
    await expect(setup.remove(primary.id)).rejects.toMatchObject({ status: 409, body: { code: 'CONTACT_POINT_TARGET_MISMATCH' } })
    expect(setup.parent.primaryEmail).toBe(primary.value)
    expect(setup.rows.get(primary.id)?.deletedAt).toBeNull()
    expect(afterSuccess).not.toHaveBeenCalled()
  })

  it('runs the create callback with the actual reconciled id, and skips all guards for a no-op repair', async () => {
    const setup = fixture()
    setup.parent.primaryPhone = '+48600123456'
    const { check, afterSuccess } = guard(() => ({ ok: true }))
    const repaired = await setup.reconcile(['phone'])
    await setup.reconcile(['phone'])
    expect(check).toHaveBeenCalledTimes(2)
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ operation: 'create', resourceId: null }))
    expect(afterSuccess.mock.calls.map(([input]) => input.resourceId)).toEqual([setup.parent.id, repaired.changedPoints[0].id])
  })
})
