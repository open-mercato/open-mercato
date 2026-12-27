import { CommandBus, type CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { CustomerCompanyProfile, CustomerEntity } from '../../data/entities'
import { companyTransactionFixture } from './companyTransactionFixture'
import '../companies'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: async () => [],
  findOneWithDecryption: (em: CompanyStore, model: unknown, where: unknown, options: object) =>
    em.findOne(model, where, options),
}))
jest.mock('@open-mercato/shared/lib/commands/customFieldSnapshots', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/customFieldSnapshots'),
  loadCustomFieldSnapshot: async () => ({}),
}))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({
    translate: (key: string, fallback = key, params: Record<string, unknown> = {}) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (_, field: string) => String(params[field])),
  }),
}))

const tenantId = '11111111-1111-4111-8111-111111111111'
const organizationId = '22222222-2222-4222-8222-222222222222'
const companyId = '33333333-3333-4333-8333-333333333333'
const profileId = '44444444-4444-4444-8444-444444444444'
const parentA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const parentB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const missingParent = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const scope = { tenantId, organizationId }
const create = commandRegistry.get('customers.companies.create')!
const update = commandRegistry.get('customers.companies.update')!
const remove = commandRegistry.get('customers.companies.delete')!
const createInput = { ...scope, displayName: 'Company' }
const missingParentError = { status: 404, body: { fieldErrors: { parentCompanyId: expect.any(String) } } }
const restoreConflict = {
  status: 409,
  body: { code: 'company_hierarchy_conflict', fieldErrors: { parentCompanyId: expect.any(String) } },
}

type Row = { id: string; parentCompanyId?: string | null; [key: string]: unknown }

function snapshot(parentCompanyId?: string | null) {
  return {
    entity: { id: companyId, ...scope, displayName: 'Saved name', isActive: true },
    profile: { id: profileId, legalName: 'Saved legal name', ...(parentCompanyId !== undefined && { parentCompanyId }) },
    tagIds: [], members: [], deals: [], interactions: [], activities: [], addresses: [], comments: [], todos: [],
    custom: {},
  }
}

function sourceLog(saved: ReturnType<typeof snapshot>, after = saved) {
  return { id: 'source-log', resourceId: companyId, ...scope, commandPayload: { undo: { before: saved, after } } }
}

class CompanyStore {
  private transaction = companyTransactionFixture()
  getContext = this.transaction.getContext
  entity: Row | null = null
  profile: Row | null = null
  childCount = 0
  locks = 0
  private drafts: Array<{ model: unknown; row: Row }> = []
  private checkpoint?: { entity: Row | null; profile: Row | null }

  seed(parentCompanyId: string | null) {
    this.entity = { id: companyId, ...scope, kind: 'company', displayName: 'Current name', updatedAt: new Date('2026-01-01') }
    this.profile = { id: profileId, ...scope, legalName: 'Current legal name', parentCompanyId }
    return this
  }

  fork = () => this
  isInTransaction = () => this.checkpoint !== undefined
  begin = jest.fn(async () => { this.checkpoint = structuredClone({ entity: this.entity, profile: this.profile }) })
  commit = jest.fn(async () => {
    this.checkpoint = undefined
    await this.transaction.complete('commit')
  })
  rollback = jest.fn(async () => {
    Object.assign(this, this.checkpoint)
    this.checkpoint = undefined
    this.drafts = []
    await this.transaction.complete('rollback')
  })
  transactional = async (run: (em: CompanyStore) => Promise<unknown>) => {
    await this.begin()
    try {
      const result = await run(this)
      await this.flush()
      await this.commit()
      return result
    } catch (error) {
      await this.rollback()
      throw error
    }
  }
  create = (model: unknown, fields: Partial<Row>) => {
    const row = { id: model === CustomerCompanyProfile ? profileId : companyId, ...fields }
    this.drafts.push({ model, row })
    return row
  }
  persist = jest.fn()
  remove = jest.fn(() => { this.entity = null })
  nativeUpdate = jest.fn()
  nativeDelete = jest.fn(async (model: unknown) => {
    if (model === CustomerCompanyProfile) this.profile = null
  })
  getReference = (_model: unknown, id: string) => ({ id })
  find = jest.fn(async () => [])
  count = jest.fn(async (model: unknown, where: { parentCompanyId?: string }) =>
    model === CustomerCompanyProfile && where.parentCompanyId ? this.childCount : 0)
  findOne = jest.fn(async (model: unknown) => {
    if (model === Organization) return { id: organizationId }
    if (model === CustomerEntity) return this.entity
    if (model === CustomerCompanyProfile) return this.profile
    return null
  })
  flush = jest.fn(async () => {
    for (const { model, row } of this.drafts) {
      if (model === CustomerEntity) this.entity = row
      if (model === CustomerCompanyProfile) this.profile = row
    }
    this.drafts = []
  })
  execute = jest.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('pg_advisory_xact_lock')) {
      this.locks += 1
      return []
    }
    if (sql.includes('current_setting')) return [{ previous: '0' }]
    if (sql.includes('set_config')) return []
    if (sql.includes('ancestors as')) return params[2] === missingParent ? [] : [{ id: params[2] }]
    if (sql.includes('descendants as')) return [{ height: 0 }]
    throw new Error(`Unexpected test SQL: ${sql}`)
  })
}

function fixture(store = new CompanyStore()) {
  const markOrmEntityChange = jest.fn()
  const logs = new Map<string, Record<string, unknown>>()
  const services: Record<string, unknown> = {
    em: store,
    rbacService: { userHasAllFeaturesWithEntityManager: jest.fn(async () => true) },
    dataEngine: { markOrmEntityChange, setCustomFields: jest.fn(async () => undefined), flushOrmEntityChanges: jest.fn(async () => undefined) },
    eventBus: { emitEvent: jest.fn(async () => undefined) },
    actionLogService: {
      log: async (metadata: Record<string, unknown> & { undoToken: string }) => {
        const log = { ...metadata, id: String(logs.size + 1) }
        logs.set(metadata.undoToken, log)
        return log
      },
      findByUndoToken: async (token: string) => logs.get(token),
      claimForUndo: async () => true, claimForRedo: async () => true,
      releaseRedoClaim: async () => true, releaseUndoClaim: async () => undefined, markUndone: async () => undefined,
    },
  }
  const ctx = {
    container: { hasRegistration: (key: string) => Object.hasOwn(services, key), resolve: (key: string) => services[key] },
    auth: { sub: 'actor', tenantId, orgId: organizationId },
    selectedOrganizationId: organizationId, organizationScope: null, organizationIds: null,
  } as unknown as CommandRuntimeContext
  return { store, ctx, markOrmEntityChange, bus: new CommandBus() }
}

afterEach(() => {
  jest.clearAllMocks()
})

describe('company snapshot profile reads', () => {
  it('captures a populated company profile without a second profile query', async () => {
    const store = new CompanyStore().seed(null)
    store.entity!.companyProfile = store.profile
    const { ctx } = fixture(store)

    const after = await create.captureAfter!(createInput, { entityId: companyId, companyId: profileId }, ctx)

    expect(after).toMatchObject({
      entity: { id: companyId, tenantId, organizationId, displayName: 'Current name' },
      profile: { id: profileId, legalName: 'Current legal name' },
    })
    expect(store.findOne.mock.calls.filter(([model]) => model === CustomerCompanyProfile)).toHaveLength(0)
  })

  it.each([
    { tenantId: '55555555-5555-4555-8555-555555555555' },
    { organizationId: '66666666-6666-4666-8666-666666666666' },
  ])('refuses a populated profile outside its company scope: %j', async (foreignScope) => {
    const store = new CompanyStore().seed(null)
    store.entity!.companyProfile = { ...store.profile, ...foreignScope }
    const { ctx } = fixture(store)

    await expect(create.captureAfter!(createInput, { entityId: companyId, companyId: profileId }, ctx)).resolves.toBeNull()
    expect(store.findOne.mock.calls.filter(([model]) => model === CustomerCompanyProfile)).toHaveLength(0)
  })
})

describe('company parent writes', () => {
  it.each([{}, { parentCompanyId: null }])('creates a root without taking the hierarchy lock for %j', async (input) => {
    const { store, ctx } = fixture()
    await create.execute({ ...createInput, ...input }, ctx)
    expect(store.locks).toBe(0)
    expect(store.profile?.parentCompanyId ?? null).toBeNull()
  })

  it('creates a child under a validated parent', async () => {
    const { store, ctx } = fixture()
    await create.execute({ ...createInput, parentCompanyId: parentA }, ctx)
    expect(store.locks).toBe(1)
    expect(store.profile?.parentCompanyId).toBe(parentA)
  })

  it('returns 404 for an unknown parent before anything is written', async () => {
    const { store, ctx, markOrmEntityChange } = fixture()
    await expect(create.execute({ ...createInput, parentCompanyId: missingParent }, ctx)).rejects.toMatchObject(missingParentError)
    expect(store.entity).toBeNull()
    expect(store.profile).toBeNull()
    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('reparents under the lock and advances the company version', async () => {
    const { store, ctx } = fixture(new CompanyStore().seed(parentA))
    await update.execute({ id: companyId, parentCompanyId: parentB }, ctx)
    expect(store.locks).toBe(1)
    expect(store.profile?.parentCompanyId).toBe(parentB)
    expect(store.entity?.updatedAt).not.toEqual(new Date('2026-01-01'))
  })

  it.each([
    ['an unchanged parent', parentA, false],
    ['a cleared parent', null, true],
  ] as const)('does not validate %s', async (_case, parentCompanyId, bumpsVersion) => {
    const { store, ctx } = fixture(new CompanyStore().seed(parentA))
    await update.execute({ id: companyId, parentCompanyId }, ctx)
    expect(store.locks).toBe(0)
    expect(store.execute).not.toHaveBeenCalled()
    expect(store.profile?.parentCompanyId).toBe(parentCompanyId)
    expect((store.entity?.updatedAt as Date).getTime() !== new Date('2026-01-01').getTime()).toBe(bumpsVersion)
  })

  it('leaves the parent alone when an update omits it', async () => {
    const { store, ctx } = fixture(new CompanyStore().seed(parentA))
    await update.execute({ id: companyId, legalName: 'Renamed' }, ctx)
    expect(store.profile).toMatchObject({ parentCompanyId: parentA, legalName: 'Renamed' })
  })

  it('records the parent in the audit snapshots', async () => {
    const { ctx, bus } = fixture(new CompanyStore().seed(parentA))
    const { logEntry } = await bus.execute(update.id, { ctx, input: { id: companyId, parentCompanyId: parentB } })
    expect(logEntry.snapshotBefore.profile.parentCompanyId).toBe(parentA)
    expect(logEntry.snapshotAfter.profile.parentCompanyId).toBe(parentB)
  })
})

describe('company parent removal and replay', () => {
  it.each(['delete', 'create undo'] as const)('blocks %s while child companies reference the company', async (path) => {
    const { store, ctx } = fixture(new CompanyStore().seed(parentA))
    store.childCount = 2
    const operation = path === 'delete'
      ? remove.execute({ body: { id: companyId } }, ctx)
      : create.undo!({ ctx, input: {}, logEntry: sourceLog(snapshot(parentA)) })
    await expect(operation).rejects.toMatchObject({
      status: 422, body: { code: 'COMPANY_HAS_DEPENDENTS', error: expect.stringContaining('child companies (2)') },
    })
    expect(store.locks).toBe(1)
    expect(store.entity?.id).toBe(companyId)
    expect(store.nativeDelete).not.toHaveBeenCalled()
  })

  it('restores the parent when update undo recreates the profile', async () => {
    const { store, ctx } = fixture(new CompanyStore().seed(parentB))
    store.profile = null
    await update.undo!({ ctx, input: {}, logEntry: sourceLog(snapshot(parentA)) })
    expect(store.profile?.parentCompanyId).toBe(parentA)
    expect(store.locks).toBe(1)
  })

  it('rolls back the parent and company version if update undo fails after restoring the parent', async () => {
    const { store, ctx } = fixture(new CompanyStore().seed(parentB))
    store.flush.mockRejectedValueOnce(new Error('Parent flush failed'))
    await expect(update.undo!({ ctx, input: {}, logEntry: sourceLog(snapshot(parentA), snapshot(parentB)) }))
      .rejects.toThrow('Parent flush failed')
    expect(store.profile?.parentCompanyId).toBe(parentB)
    expect(store.entity?.updatedAt).toEqual(new Date('2026-01-01'))
  })

  it('takes the hierarchy lock before locking the company row for delete', async () => {
    const { store, ctx } = fixture(new CompanyStore().seed(null))
    await remove.execute({ body: { id: companyId } }, ctx)
    const lockOrder = store.execute.mock.invocationCallOrder[
      store.execute.mock.calls.findIndex(([sql]) => sql.includes('pg_advisory_xact_lock'))
    ]
    const rowLockIndex = store.findOne.mock.calls.findIndex((call) => {
      const options = (call as unknown[])[2] as { lockMode?: unknown } | undefined
      return call[0] === CustomerEntity && options?.lockMode !== undefined
    })
    expect(rowLockIndex).toBeGreaterThanOrEqual(0)
    expect(lockOrder).toBeLessThan(store.findOne.mock.invocationCallOrder[rowLockIndex])
    expect(store.entity).toBeNull()
  })

  it('restores the previous parent through update undo and redoes the change', async () => {
    const { store, ctx, bus } = fixture(new CompanyStore().seed(parentA))
    const input = { id: companyId, parentCompanyId: parentB }
    const first = await bus.execute(update.id, { ctx, input })
    expect(store.profile?.parentCompanyId).toBe(parentB)
    await bus.undo(first.logEntry.undoToken, ctx)
    expect(store.profile?.parentCompanyId).toBe(parentA)
    await bus.execute(update.id, { ctx, input, redoLogEntry: first.logEntry })
    expect(store.profile?.parentCompanyId).toBe(parentB)
  })

  it('keeps the current parent when a legacy update snapshot has no parent', async () => {
    const { store, ctx } = fixture(new CompanyStore().seed(parentB))
    const after = snapshot()
    after.profile.legalName = 'Current legal name'
    await update.undo!({ ctx, input: {}, logEntry: sourceLog(snapshot(), after) })
    expect(store.locks).toBe(0)
    expect(store.profile).toMatchObject({ parentCompanyId: parentB, legalName: 'Saved legal name' })
  })

  it('rejects an update undo whose previous parent no longer exists without changing the company', async () => {
    const { store, ctx } = fixture(new CompanyStore().seed(parentB))
    await expect(update.undo!({ ctx, input: {}, logEntry: sourceLog(snapshot(missingParent), snapshot(parentB)) })).rejects.toMatchObject(restoreConflict)
    expect(store.profile).toMatchObject({ parentCompanyId: parentB, legalName: 'Current legal name' })
  })

  it('leaves a later parent change alone when the original edit kept the parent', async () => {
    const { store, ctx } = fixture(new CompanyStore().seed(parentB))
    await update.undo!({ ctx, input: {}, logEntry: sourceLog(snapshot(parentA)) })
    expect(store.profile?.parentCompanyId).toBe(parentB)
  })

  it.each(['displayName', 'legalName', 'custom'])('refuses undo after another actor changes %s', async (field) => {
    const { store, ctx } = fixture(new CompanyStore().seed(parentB))
    const after = snapshot(parentB)
    if (field === 'displayName') after.entity.displayName = 'Intermediate name'
    if (field === 'legalName') after.profile.legalName = 'Intermediate legal name'
    if (field === 'custom') after.custom = { region: 'Previous region' }
    await expect(update.undo!({ ctx, input: {}, logEntry: sourceLog(snapshot(parentB), after) }))
      .rejects.toMatchObject({ status: 409 })
    expect(store.entity?.displayName).toBe('Current name')
    expect(store.profile?.legalName).toBe('Current legal name')
  })

  it('refuses to undo a parent change after another transfer', async () => {
    const { store, ctx } = fixture(new CompanyStore().seed(null))
    await expect(update.undo!({ ctx, input: {}, logEntry: sourceLog(snapshot(parentA), snapshot(parentB)) }))
      .rejects.toMatchObject({ status: 409 })
    expect(store.profile?.parentCompanyId).toBeNull()
  })

  it('restores the parent when undoing a delete', async () => {
    const { store, ctx } = fixture()
    await remove.undo!({ ctx, input: {}, logEntry: sourceLog(snapshot(parentA)) })
    expect(store.locks).toBe(1)
    expect(store.profile?.parentCompanyId).toBe(parentA)
  })

  it('restores the parent under the lock when redoing a create', async () => {
    const { store, ctx } = fixture()
    const saved = snapshot(parentA)
    await create.redo!({ ctx, input: {}, logEntry: { ...sourceLog(saved), snapshotAfter: saved } })
    expect(store.locks).toBe(1)
    expect(store.profile?.parentCompanyId).toBe(parentA)
  })

  it('rejects a create redo whose parent no longer exists without recreating the company', async () => {
    const { store, ctx } = fixture()
    const saved = snapshot(missingParent)
    await expect(create.redo!({ ctx, input: {}, logEntry: { ...sourceLog(saved), snapshotAfter: saved } }))
      .rejects.toMatchObject(restoreConflict)
    expect(store.entity).toBeNull()
    expect(store.profile).toBeNull()
  })
})
