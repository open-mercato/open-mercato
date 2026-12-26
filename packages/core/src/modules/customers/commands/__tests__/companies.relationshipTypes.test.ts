import { randomUUID } from 'node:crypto'
import { createContainer } from 'awilix'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { CustomFieldDef, CustomFieldValue } from '@open-mercato/core/modules/entities/data/entities'
import { DefaultDataEngine, type DataEngine } from '@open-mercato/shared/lib/data/engine'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { CommandBus, type CommandRuntimeContext, type CommandUndoLogEntry } from '@open-mercato/shared/lib/commands'
import { commandRegistry } from '@open-mercato/shared/lib/commands/registry'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import type { EnforceCommandOptimisticLockInput } from '@open-mercato/shared/lib/crud/optimistic-lock-command'
import { CustomerCompanyIdentifier, CustomerCompanyProfile, CustomerCompanyRelationshipType, CustomerDictionaryEntry, CustomerEntity } from '../../data/entities'
import { legacyTaxIdentifier } from '../../lib/companyIdentifierValues'
import { COMPANY_ENTITY_ID, CUSTOMER_ENTITY_ID } from '../../lib/customFieldRouting'
import type { CompanyRelationshipTypeRow } from '../../lib/companyRelationshipTypes'
import { companyTransactionFixture } from './companyTransactionFixture'
import '../companies'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: (em: CompanyStore, model: unknown, where: object) => em.find(model, where),
  findOneWithDecryption: (em: CompanyStore, model: unknown, where: object, options?: { lockMode?: unknown }) =>
    em.findOne(model, where, options),
}))
jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/crud/cache'),
  invalidateCrudCache: jest.fn(),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const companyId = '33333333-3333-4333-8333-333333333333'
const profileId = '44444444-4444-4444-8444-444444444444'
const parentId = '55555555-5555-4555-8555-555555555555'
const scope = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  organizationId: '22222222-2222-4222-8222-222222222222',
}
const originalVersion = new Date('2026-01-02T03:04:05.678Z')
const partner = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', value: 'partner', createdAt: new Date('2025-01-01T04:05:06.789Z') }
const supplier = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', value: 'supplier', createdAt: new Date('2025-02-02T05:06:07.890Z') }
const unknownType = {
  status: 400,
  body: { fieldErrors: { relationshipType: 'customers.companies.relationshipTypes.errors.unknown' } },
}
type RelationshipChange = { before: CompanyRelationshipTypeRow[]; after: CompanyRelationshipTypeRow[]; changed: boolean }
type WriteResult = { entityId: string; updatedAt?: Date; relationshipTypes: RelationshipChange }
const create = commandRegistry.get<unknown, WriteResult>('customers.companies.create')!
const update = commandRegistry.get<unknown, WriteResult>('customers.companies.update')!
const remove = commandRegistry.get<unknown, WriteResult>('customers.companies.delete')!
const createInput = { ...scope, displayName: 'Original' }
const deleteInput = { body: { id: companyId } }

type Row = { id: string; [key: string]: unknown }

function snapshot() {
  return {
    entity: { ...scope, id: companyId, displayName: 'Original', isActive: true },
    profile: { id: profileId, legalName: 'Original Ltd', parentCompanyId: null },
    tagIds: [], deals: [], members: [], custom: {},
  }
}

function history(before = snapshot()): CommandUndoLogEntry {
  return JSON.parse(JSON.stringify({
    resourceId: companyId, snapshotAfter: before, ...scope,
    commandPayload: { undo: { before, after: before } },
  }))
}

class CompanyStore {
  private transaction = companyTransactionFixture()
  getContext = this.transaction.getContext
  dictionaryWheres: object[] = []
  lockWheres: object[] = []
  entity: Row | null = null
  profile: Row | null = null
  rows: CompanyRelationshipTypeRow[] = []
  identifiers: CustomerCompanyIdentifier[] = []
  definitions: CustomFieldDef[] = []
  customValues: CustomFieldValue[] = []
  options = ['Partner', 'Supplier', 'Reseller']
  trace: string[] = []
  flushCount = 0
  vanishAtLock = false
  lockedVersion?: Date
  private inTransaction = false
  private inserts: CompanyRelationshipTypeRow[] = []
  private deletes: string[] = []
  private checkpoint?: { entity: Row | null; profile: Row | null; rows: CompanyRelationshipTypeRow[]; identifiers: CustomerCompanyIdentifier[] }

  seed(...rows: CompanyRelationshipTypeRow[]) {
    const saved = snapshot()
    this.entity = { ...saved.entity, kind: 'company', updatedAt: originalVersion }
    this.profile = saved.profile
    this.rows = rows
    return this
  }

  fork = () => this
  isInTransaction = () => this.inTransaction
  begin = async () => {
    this.checkpoint = {
      entity: this.entity && { ...this.entity }, profile: this.profile && { ...this.profile },
      rows: [...this.rows], identifiers: [...this.identifiers],
    }
    this.inTransaction = true
  }
  commit = async () => {
    this.inTransaction = false
    await this.transaction.complete('commit')
  }
  rollback = async () => {
    Object.assign(this, this.checkpoint)
    this.inserts = []
    this.deletes = []
    this.inTransaction = false
    await this.transaction.complete('rollback')
  }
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

  findOne = async (model: unknown, where: object, options?: { lockMode?: unknown }) => {
    if (model === Organization) return { id: scope.organizationId }
    if (model === CustomerCompanyIdentifier) {
      expect(this.inTransaction).toBe(true)
      if ('id' in where) {
        expect(where).toMatchObject({ ...scope, companyEntityId: companyId })
        return this.identifiers.find((row) => row.id === where.id) ?? null
      }
      expect(where).toMatchObject({ ...scope, companyEntityId: companyId, isPrimary: true, deletedAt: null })
      return this.identifiers.find((row) => row.isPrimary && !row.deletedAt) ?? null
    }
    if (model === CustomerEntity) {
      if (options?.lockMode) {
        expect(this.inTransaction).toBe(true)
        this.trace.push('company lock')
        this.lockWheres.push(where)
        expect(where).toMatchObject({ id: companyId, ...scope, kind: 'company' })
        if (this.vanishAtLock) return null
        if (this.lockedVersion) return { ...this.entity, updatedAt: this.lockedVersion }
      }
      return this.entity
    }
    return model === CustomerCompanyProfile ? this.profile : null
  }
  find = async (model: unknown, where: object) => {
    if (model === CustomFieldDef) {
      this.trace.push('read definitions')
      return this.definitions.filter((definition) =>
        !('entityId' in where) || typeof where.entityId !== 'string' || where.entityId === definition.entityId)
    }
    if (model === CustomFieldValue) {
      const { entityId, recordId } = where as { entityId: string; recordId: { $in: string[] } }
      return this.customValues.filter((row) => row.entityId === entityId && recordId.$in.includes(row.recordId))
    }
    if (model === CustomerCompanyIdentifier) {
      expect(this.inTransaction).toBe(true)
      expect(where).toMatchObject({ ...scope, companyEntityId: companyId })
      this.trace.push('read identifiers')
      return this.identifiers
    }
    if (model === CustomerDictionaryEntry) {
      this.trace.push('dictionary')
      this.dictionaryWheres.push(where)
      return this.options.map(value => ({ value, label: value, organizationId: scope.organizationId }))
    }
    if (model === CustomerCompanyRelationshipType) {
      expect(this.inTransaction).toBe(true)
      expect(where).toMatchObject({ ...scope, company: companyId })
      this.trace.push('read assignments')
      return this.rows.map(({ id, value, createdAt }) => ({ id, relationshipType: value, createdAt }))
    }
    return []
  }
  execute = jest.fn(async (query: string, params: unknown[] = []) => {
    const sql = query.toLowerCase().replace(/\s+/g, ' ')
    if (sql.includes('pg_advisory_xact_lock')) {
      this.trace.push('hierarchy lock')
      return []
    }
    if (sql.includes('set_config')) return []
    if (sql.includes('current_setting')) return [{ previous: '0' }]
    if (sql.includes('ancestors as')) return [{ id: params[2] }]
    if (sql.includes('descendants as')) return [{ height: 0 }]
    throw new Error('[internal] Unexpected test query ' + query)
  })
  create = (model: unknown, fields: Partial<Row>) => model === CustomerCompanyIdentifier
    ? Object.assign(new CustomerCompanyIdentifier(), { id: randomUUID(), ...fields })
    : { model, id: model === CustomerCompanyProfile ? profileId : companyId, ...fields }
  persist = (row: Row) => {
    if (row instanceof CustomerCompanyIdentifier) this.identifiers.push(row)
    if (row.model === CustomerEntity) this.entity = row
    if (row.model === CustomerCompanyProfile) this.profile = row
    if (row.model === CustomerCompanyRelationshipType) {
      expect(this.inTransaction).toBe(true)
      expect(row).toMatchObject({ ...scope, company: { id: companyId }, createdAt: expect.any(Date) })
      const assignment = { id: row.id, value: String(row.relationshipType), createdAt: row.createdAt as Date }
      this.inserts.push(assignment)
    }
  }
  getReference = (model: unknown, id: string) => ({ model, id })
  remove = (row: Row) => {
    if (row.model === CustomerCompanyRelationshipType) this.deletes.push(row.id)
    if (row === this.entity) {
      this.trace.push('remove company')
      this.entity = null
    }
  }
  nativeUpdate = jest.fn()
  count = async () => 0
  nativeDelete = async (model: unknown, where: object) => {
    if (model === CustomerCompanyIdentifier) {
      expect(this.inTransaction).toBe(true)
      expect(where).toMatchObject({ ...scope, companyEntityId: companyId })
      this.trace.push('delete identifiers')
      this.identifiers = []
    }
    if (model === CustomerCompanyProfile) this.profile = null
    if (model === CustomerCompanyRelationshipType) {
      expect(this.inTransaction).toBe(true)
      expect(where).toMatchObject({ ...scope, company: companyId })
      for (const row of this.rows) this.trace.push('delete ' + row.id)
      this.rows = []
    }
  }
  flush = async () => {
    this.flushCount += 1
    for (const row of this.inserts) {
      if (this.rows.some(existing => existing.value === row.value || existing.id === row.id)) {
        throw new Error('[internal] Duplicate relationship type assignment')
      }
      this.trace.push('insert ' + row.id)
      this.rows.push(row)
    }
    for (const id of this.deletes) {
      this.trace.push('delete ' + id)
      this.rows = this.rows.filter(row => row.id !== id)
    }
    this.inserts = []
    this.deletes = []
  }
}

function recordIdentifierUndo(store: CompanyStore, logEntry: CommandUndoLogEntry) {
  const [row] = store.identifiers
  row.updatedAt = new Date(row.updatedAt.getTime() + 1)
  logEntry.updatedAt = row.updatedAt
}

function fixture(store = new CompanyStore(), expected?: Date) {
  const guard = jest.fn(async (_input: EnforceCommandOptimisticLockInput) => {
    store.trace.push('guard')
  })
  const markOrmEntityChange = jest.fn()
  const identifierActions = () => markOrmEntityChange.mock.calls
    .filter(([entry]) => entry.events?.entity === 'company_identifier')
    .map(([entry]) => [entry.action, entry.identifiers.id])
  const markUndone = jest.fn(async () => undefined)
  const logs = new Map<string, CommandUndoLogEntry>()
  const services: Record<string, unknown> = {
    em: store,
    rbacService: { userHasAllFeaturesWithEntityManager: async () => true },
    organizationHierarchyService: { resolveAncestorIds: async () => [] },
    commandOptimisticLockGuardService: { enforce: guard },
    dataEngine: { markOrmEntityChange, flushOrmEntityChanges: jest.fn(), setCustomFields: jest.fn() },
    eventBus: { emitEvent: jest.fn(async () => undefined) },
    actionLogService: {
      log: async (metadata: CommandUndoLogEntry & { undoToken: string }) => {
        const log: CommandUndoLogEntry = JSON.parse(JSON.stringify({ ...metadata, id: String(logs.size + 1) }))
        logs.set(metadata.undoToken, log)
        return log
      },
      findByUndoToken: async (token: string) => logs.get(token),
      claimForUndo: async () => true, claimForRedo: async () => true,
      markUndone, releaseUndoClaim: async () => undefined, releaseRedoClaim: async () => true,
    },
  }
  const ctx = {
    container: { hasRegistration: (key: string) => Object.hasOwn(services, key), resolve: (key: string) => services[key], createScope: () => createContainer() },
    auth: { sub: '66666666-6666-4666-8666-666666666666', tenantId: scope.tenantId, orgId: scope.organizationId },
    selectedOrganizationId: scope.organizationId, organizationIds: null, organizationScope: null,
    request: expected && new Request('http://localhost', { headers: { [OPTIMISTIC_LOCK_HEADER_NAME]: expected.toISOString() } }),
  } as unknown as CommandRuntimeContext
  return { ctx, store, services, guard, markUndone, markOrmEntityChange, identifierActions, bus: new CommandBus() }
}

function healthFixture(entityId = COMPANY_ENTITY_ID, store = new CompanyStore().seed()) {
  const state = fixture(store)
  const recordId = entityId === CUSTOMER_ENTITY_ID ? companyId : profileId
  const definition = Object.assign(new CustomFieldDef(), {
    ...scope, entityId, key: 'relationship_health', kind: 'select',
    configJson: { options: ['healthy', { value: 'Monitor', label: 'Monitor closely' }, 'at_risk'] },
  })
  store.definitions.push(definition)
  const mirror = Object.assign(new CustomFieldValue(), {
    ...scope, entityId, recordId, fieldKey: definition.key, valueText: null as string | null,
  })
  store.customValues.push(mirror)
  const engine = state.ctx.container.resolve<DataEngine>('dataEngine')
  const setCustomFields = jest.mocked(engine.setCustomFields).mockImplementation(async (write) => {
    expect(store.isInTransaction()).toBe(true)
    expect(write.transactionalEm).toBe(store)
    expect(write).toMatchObject({ ...scope, entityId, recordId })
    const value = write.values.relationship_health
    if (typeof value === 'string' || value === null) mirror.valueText = value
  })
  return { ...state, mirror, setCustomFields }
}

describe('company relationship health commands', () => {
  it.each([COMPANY_ENTITY_ID, CUSTOMER_ENTITY_ID])('creates and replays a company with the routed %s option', async (entityId) => {
    const { ctx, store, bus, mirror } = healthFixture(entityId, new CompanyStore())
    const input = { ...createInput, relationshipHealth: ' MONITOR ', cf_relationship_health: 'unknown' }
    const first = await bus.execute(create.id, { ctx, input })
    expect(store.entity).toMatchObject({ relationshipHealth: 'MONITOR', relationshipHealthHash: hashForLookup('MONITOR') })
    expect(mirror.valueText).toBe('Monitor')
    await bus.undo(first.logEntry.undoToken, ctx)
    expect(store.entity).toBeNull()
    expect(mirror.valueText).toBeNull()
    const replay = await bus.execute(create.id, { ctx, input, redoLogEntry: first.logEntry })
    expect(store.entity).toMatchObject({ relationshipHealth: 'MONITOR', relationshipHealthHash: hashForLookup('MONITOR') })
    expect(mirror.valueText).toBe('Monitor')
    expect(replay.logEntry).toMatchObject({ snapshotAfter: { custom: { relationship_health: 'Monitor' } } })
  })

  it.each([
    { cf_relationship_health: 'at_risk' },
    { 'cf:relationship_health': 'at_risk' },
    { customValues: { relationship_health: 'at_risk' } },
    { customFields: { relationship_health: 'at_risk' } },
    { customFields: [{ key: 'relationship_health', value: 'at_risk' }] },
    {
      cf_relationship_health: 'healthy', 'cf:relationship_health': 'healthy', customValues: { relationship_health: 'healthy' },
      customFields: [{ key: 'relationship_health', value: 'Monitor' }, { key: 'relationship_health', value: 'at_risk' }],
    },
    { customFields: { relationship_health: 'healthy' }, cf_relationship_health: 'at_risk' },
  ])('promotes only the final merged custom-field value from %j', async (fields) => {
    const { ctx, store, mirror } = healthFixture()
    await update.execute({ id: companyId, ...fields }, ctx)
    expect(store.trace.slice(0, 3)).toEqual(['company lock', 'guard', 'read definitions'])
    expect(store.entity).toMatchObject({ relationshipHealth: 'at_risk', relationshipHealthHash: hashForLookup('at_risk') })
    expect(mirror.valueText).toBe('at_risk')
  })

  it.each([COMPANY_ENTITY_ID, CUSTOMER_ENTITY_ID])('restores both representations on undo and redo for %s', async (entityId) => {
    const { ctx, store, bus, mirror } = healthFixture(entityId)
    const input = { id: companyId, relationshipHealth: 'monitor' }
    mirror.valueText = 'healthy'
    const first = await bus.execute(update.id, { ctx, input })
    expect(mirror.valueText).toBe('Monitor')
    expect(store.entity).toMatchObject({ relationshipHealth: 'monitor', relationshipHealthHash: hashForLookup('monitor') })
    expect(JSON.stringify(first.logEntry)).not.toContain('relationshipHealthHash')
    await bus.undo(first.logEntry.undoToken, ctx)
    expect(store.entity).toMatchObject({ relationshipHealth: null, relationshipHealthHash: null })
    expect(mirror.valueText).toBe('healthy')
    await bus.execute(update.id, { ctx, input, redoLogEntry: first.logEntry })
    expect(store.entity).toMatchObject({ relationshipHealth: 'monitor', relationshipHealthHash: hashForLookup('monitor') })
    expect(mirror.valueText).toBe('Monitor')
    await update.execute({ id: companyId, relationshipHealth: null, cf_relationship_health: 'healthy' }, ctx)
    expect(store.entity).toMatchObject({ relationshipHealth: null, relationshipHealthHash: null })
    expect(mirror.valueText).toBeNull()
  })

  it('uses the locked mirror and preserves a tenant token across legacy resubmission until a deliberate clear', async () => {
    const { ctx, store, mirror, setCustomFields } = healthFixture(CUSTOMER_ENTITY_ID)
    mirror.valueText = 'healthy'
    await update.execute({ id: companyId, relationshipHealth: 'VIP', cf_relationship_health: 'at_risk' }, ctx)
    expect(setCustomFields).not.toHaveBeenCalled()
    await update.execute({ id: companyId, cf_relationship_health: 'healthy' }, ctx)
    expect(store.entity).toMatchObject({ relationshipHealth: 'VIP', relationshipHealthHash: hashForLookup('VIP') })
    await update.execute({ id: companyId, cf_relationship_health: null }, ctx)
    expect(store.entity).toMatchObject({ relationshipHealth: null, relationshipHealthHash: null })
    expect(mirror.valueText).toBeNull()
  })

  it('avoids extra reads for unrelated changes and drops the mirror when the definition is missing', async () => {
    const { ctx, store, setCustomFields } = healthFixture()
    store.definitions = []
    await update.execute({ id: companyId, legalName: 'Renamed' }, ctx)
    expect(store.trace).not.toContain('read definitions')
    await update.execute({ id: companyId, relationshipHealth: 'healthy', cf_relationship_health: 'Monitor' }, ctx)
    expect(store.entity).toMatchObject({ relationshipHealth: 'healthy', relationshipHealthHash: hashForLookup('healthy') })
    expect(setCustomFields).not.toHaveBeenCalled()
  })

  it('treats a case-only legacy resend as a no-op that skips select validation', async () => {
    const { ctx, store, services, mirror } = healthFixture()
    await update.execute({ id: companyId, relationshipHealth: 'VIP' }, ctx)
    const engine = new DefaultDataEngine(ctx.container.resolve('em'), ctx.container)
    const setCustomFields = jest.spyOn(engine, 'setCustomFields')
    services.dataEngine = engine
    mirror.valueText = 'healthy'
    await update.execute({ id: companyId, cf_relationship_health: 'HeAlThY' }, ctx)
    expect(setCustomFields).not.toHaveBeenCalled()
    expect(store.entity).toMatchObject({ relationshipHealth: 'VIP', relationshipHealthHash: hashForLookup('VIP') })
    expect(mirror.valueText).toBe('healthy')
  })

  it.each([42, 'x'.repeat(151)])('validates a changed legacy value %j that cannot become a native token and leaves native unchanged', async (legacyValue) => {
    const { ctx, store, services, mirror } = healthFixture()
    await update.execute({ id: companyId, relationshipHealth: 'VIP' }, ctx)
    const engine = new DefaultDataEngine(ctx.container.resolve('em'), ctx.container)
    const setCustomFields = jest.spyOn(engine, 'setCustomFields')
    services.dataEngine = engine
    mirror.valueText = 'healthy'
    await expect(update.execute({ id: companyId, cf_relationship_health: legacyValue }, ctx)).rejects.toMatchObject({
      status: 400, body: { fields: { cf_relationship_health: 'entities.customFields.validation.invalidOption' } },
    })
    expect(setCustomFields).toHaveBeenCalled()
    expect(store.entity).toMatchObject({ relationshipHealth: 'VIP', relationshipHealthHash: hashForLookup('VIP') })
    expect(mirror.valueText).toBe('healthy')
  })

  it('writes a changed legacy array as today without touching native', async () => {
    const { ctx, store, setCustomFields } = healthFixture()
    await update.execute({ id: companyId, relationshipHealth: 'VIP' }, ctx)
    setCustomFields.mockClear()
    await update.execute({ id: companyId, cf_relationship_health: ['at_risk'] }, ctx)
    expect(setCustomFields).toHaveBeenCalledWith(expect.objectContaining({ values: expect.objectContaining({ relationship_health: ['at_risk'] }) }))
    expect(store.entity).toMatchObject({ relationshipHealth: 'VIP', relationshipHealthHash: hashForLookup('VIP') })
  })

  it('ignores a customFields array entry that carries no value instead of clearing native health', async () => {
    const { ctx, store, mirror, setCustomFields } = healthFixture()
    await update.execute({ id: companyId, relationshipHealth: 'VIP' }, ctx)
    mirror.valueText = 'healthy'
    setCustomFields.mockClear()
    await update.execute({ id: companyId, customFields: [{ key: 'relationship_health' }] }, ctx)
    expect(store.entity).toMatchObject({ relationshipHealth: 'VIP', relationshipHealthHash: hashForLookup('VIP') })
    expect(mirror.valueText).toBe('healthy')
    for (const [write] of setCustomFields.mock.calls) expect(write.values.relationship_health).toBeUndefined()
  })

  it.each([[[' ']], [['healthy', ' ']]])('sends a legacy array with blank entries %j through select validation', async (legacyValue) => {
    const { ctx, store, mirror, setCustomFields } = healthFixture()
    await update.execute({ id: companyId, relationshipHealth: 'VIP' }, ctx)
    mirror.valueText = legacyValue.length > 1 ? 'healthy' : null
    setCustomFields.mockClear()
    await update.execute({ id: companyId, cf_relationship_health: legacyValue }, ctx)
    expect(setCustomFields).toHaveBeenCalledWith(expect.objectContaining({ values: expect.objectContaining({ relationship_health: legacyValue }) }))
    expect(store.entity).toMatchObject({ relationshipHealth: 'VIP', relationshipHealthHash: hashForLookup('VIP') })
  })

  it.each(['create', 'update'] as const)('audits the health written by the %s transaction, not a change committed after it', async (mode) => {
    const { ctx, store, bus, mirror, markOrmEntityChange } = healthFixture(COMPANY_ENTITY_ID, mode === 'create' ? new CompanyStore() : undefined)
    markOrmEntityChange.mockImplementation(() => {
      if (store.entity) store.entity.relationshipHealth = 'concurrent'
      mirror.valueText = 'at_risk'
    })
    const { logEntry } = mode === 'create'
      ? await bus.execute(create.id, { ctx, input: { ...createInput, relationshipHealth: 'monitor' } })
      : await bus.execute(update.id, { ctx, input: { id: companyId, relationshipHealth: 'monitor' } })
    expect(store.entity?.relationshipHealth).toBe('concurrent')
    expect(logEntry).toMatchObject({
      snapshotAfter: { entity: { relationshipHealth: 'monitor' }, custom: { relationship_health: 'Monitor' } },
    })
  })

  it('propagates select validation and rolls back an invalid legacy write', async () => {
    const { ctx, store, services, mirror } = healthFixture()
    await update.execute({ id: companyId, relationshipHealth: 'VIP' }, ctx)
    const engine = new DefaultDataEngine(ctx.container.resolve('em'), ctx.container)
    const markOrmEntityChange = jest.spyOn(engine, 'markOrmEntityChange')
    services.dataEngine = engine
    mirror.valueText = 'healthy'
    await expect(update.execute({ id: companyId, cf_relationship_health: 'unknown' }, ctx)).rejects.toMatchObject({
      status: 400, body: { fields: { cf_relationship_health: 'entities.customFields.validation.invalidOption' } },
    })
    expect(store.entity).toMatchObject({ relationshipHealth: 'VIP', relationshipHealthHash: hashForLookup('VIP') })
    expect(mirror.valueText).toBe('healthy')
    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })
})

describe('company relationship type commands', () => {
  it('creates, removes and restores each active identifier exactly once when replaying company creation', async () => {
    const { ctx, store, bus, identifierActions } = fixture()
    const input = {
      ...createInput, taxId: 'DE 004',
      identifiers: [{ category: 'registration', type: 'de_hrb', country: 'DE', value: 'HRB 407' }],
    }
    const first = await bus.execute(create.id, { ctx, input })
    const ids = store.identifiers.map((row) => row.id)
    expect(ids).toHaveLength(2)
    await bus.undo(first.logEntry.undoToken, ctx)
    await bus.execute(create.id, { ctx, input, redoLogEntry: first.logEntry })
    expect(identifierActions()).toEqual(['created', 'deleted', 'created'].flatMap(action => ids.map(id => [action, id])))
  })

  it('publishes the VAT identifier lifecycle only on active changes, including undo of a clear', async () => {
    const { ctx, store, bus, identifierActions } = fixture(new CompanyStore().seed())
    const input = { id: companyId, taxId: 'DE 007' }
    await update.execute(input, ctx)
    const [{ id }] = store.identifiers
    await update.execute(input, ctx)
    await update.execute({ id: companyId, legalName: 'Renamed' }, ctx)
    await update.execute({ id: companyId, taxId: 'DE 008' }, ctx)
    const cleared = await bus.execute(update.id, { ctx, input: { id: companyId, taxId: null } })
    await bus.undo(cleared.logEntry.undoToken, ctx)
    recordIdentifierUndo(store, cleared.logEntry)
    await bus.execute(update.id, { ctx, input: { id: companyId, taxId: null }, redoLogEntry: cleared.logEntry })
    expect(identifierActions()).toEqual([['created', id], ['updated', id], ['deleted', id], ['created', id], ['deleted', id]])
  })

  it('uses the original identifier id when undoing and redoing a first VAT assignment', async () => {
    const { ctx, store, bus, identifierActions } = fixture(new CompanyStore().seed())
    const input = { id: companyId, taxId: 'DE 007' }
    const first = await bus.execute(update.id, { ctx, input })
    const [{ id }] = store.identifiers
    await bus.undo(first.logEntry.undoToken, ctx)
    recordIdentifierUndo(store, first.logEntry)
    await bus.execute(update.id, { ctx, input, redoLogEntry: first.logEntry })
    expect(identifierActions()).toEqual([['created', id], ['deleted', id], ['created', id]])
  })

  it.each(['DE 008', null])('counts only active rows when a legacy VAT ID changes to %s before backfill', async (taxId) => {
    const { ctx, store, identifierActions } = fixture(new CompanyStore().seed())
    store.profile!.taxId = 'DE 007'
    await update.execute({ id: companyId, taxId }, ctx)
    expect(identifierActions()).toEqual(taxId ? [['created', store.identifiers[0].id]] : [])
  })

  it('writes VAT in an explicitly targeted permitted organization without changing the current selection', async () => {
    const { ctx, store } = fixture()
    const selected = '77777777-7777-4777-8777-777777777777'
    ctx.auth = { sub: '66666666-6666-4666-8666-666666666666', tenantId: scope.tenantId, orgId: selected }
    ctx.selectedOrganizationId = selected
    ctx.organizationIds = [selected]
    ctx.organizationScope = {
      tenantId: scope.tenantId, selectedId: selected, allowedIds: [selected, scope.organizationId], filterIds: [selected],
    }
    const input = { ...createInput, taxId: 'DE123456789' }
    await create.execute(input, ctx)
    expect(store.identifiers).toMatchObject([{ ...scope, isPrimary: true, value: input.taxId }])
    expect(ctx.organizationScope.selectedId).toBe(selected)
    expect(ctx.organizationIds).toEqual([selected])
    Object.assign(store.entity!, { updatedAt: originalVersion })
    await update.execute({ id: companyId, taxId: 'DE987654321' }, ctx)
    expect(store.identifiers).toMatchObject([{ ...scope, isPrimary: true, value: 'DE987654321' }])
  })

  it('creates normalized assignments, logs the inserted rows, undoes the create and redoes it after dictionary retirement', async () => {
    const { ctx, store, bus } = fixture()
    const input = { ...createInput, relationshipType: [' Supplier ', 'PARTNER', 'partner'] }
    const first = await bus.execute<unknown, WriteResult>(create.id, { ctx, input })
    const rows = [...store.rows]
    expect(rows.map(row => row.value)).toEqual(['partner', 'supplier'])
    const serialized = JSON.parse(JSON.stringify(rows))
    expect(first.logEntry).toMatchObject({ snapshotAfter: { relationshipTypes: serialized } })
    const change = { before: [], after: rows, changed: true }
    expect(first.result.relationshipTypes).toEqual(change)
    const stale = { ...snapshot(), relationshipTypes: [supplier] }
    const log = await create.buildLog!({ ctx, input, result: first.result, snapshots: { after: stale } })
    expect(log).toMatchObject({
      snapshotAfter: { relationshipTypes: rows },
      payload: { undo: { relationshipTypes: change, after: { relationshipTypes: rows } } },
    })
    await bus.undo(first.logEntry.undoToken, ctx)
    expect(store.entity).toBeNull()
    expect(store.rows).toEqual([])
    for (const row of rows) {
      expect(store.trace.indexOf('delete ' + row.id)).toBeGreaterThanOrEqual(0)
      expect(store.trace.indexOf('delete ' + row.id)).toBeLessThan(store.trace.indexOf('remove company'))
    }

    store.options = []
    store.trace = []
    await bus.execute(create.id, { ctx, input, redoLogEntry: first.logEntry })
    expect(store.entity?.id).toBe(companyId)
    expect(store.trace).not.toContain('dictionary')
    expect(store.rows).toEqual(rows)
    expect(store.rows.every(row => row.createdAt instanceof Date)).toBe(true)
  })

  it.each([{}, { relationshipType: [] }])('creates an unclassified company with %j', async (input) => {
    const { ctx, store } = fixture()
    const result = await create.execute({ ...createInput, ...input }, ctx)
    expect(store.entity?.id).toBe(companyId)
    expect(store.rows).toEqual([])
    expect(result.relationshipTypes).toEqual({ before: [], after: [], changed: false })
  })

  it('rejects unknown tokens atomically when creating or updating', async () => {
    const { ctx, store, markOrmEntityChange } = fixture()
    await expect(create.execute({ ...createInput, relationshipType: ['Partner', 'unknown'] }, ctx)).rejects.toMatchObject(unknownType)
    expect(store.entity).toBeNull()
    expect(store.rows).toEqual([])
    store.seed(partner)
    await expect(update.execute({ id: companyId, legalName: 'Changed', relationshipType: ['unknown'] }, ctx)).rejects.toMatchObject(unknownType)
    expect(store.profile?.legalName).toBe('Original Ltd')
    expect(store.entity?.updatedAt).toEqual(originalVersion)
    expect(store.rows).toEqual([partner])
    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('takes the hierarchy and company locks and checks the pre-mutation version before a combined edit', async () => {
    const { ctx, store, guard } = fixture(new CompanyStore().seed(partner), originalVersion)
    let observed: unknown
    guard.mockImplementationOnce(async input => {
      observed = {
        input, flushCount: store.flushCount, inTransaction: store.isInTransaction(),
        entity: { ...store.entity }, profile: { ...store.profile },
      }
      store.trace.push('guard')
    })
    await update.execute({ id: companyId, parentCompanyId: parentId, legalName: 'Changed', relationshipType: ['supplier'] }, ctx)
    expect(store.trace.slice(0, 3)).toEqual(['hierarchy lock', 'company lock', 'guard'])
    expect(store.lockWheres).toEqual([{ id: companyId, ...scope, kind: 'company', deletedAt: null }])
    expect(observed).toMatchObject({
      input: { resourceKind: 'customers.company', resourceId: companyId, current: originalVersion, request: ctx.request },
      inTransaction: true, flushCount: 0,
      entity: { updatedAt: originalVersion }, profile: { legalName: 'Original Ltd', parentCompanyId: null },
    })
    expect(store.trace.indexOf('read assignments')).toBeGreaterThan(store.trace.indexOf('guard'))
    expect(store.profile).toMatchObject({ legalName: 'Changed', parentCompanyId: parentId })
    expect(store.rows.map(row => row.value)).toEqual(['supplier'])
  })

  it('shares the refreshed company lock when a profile submits primary fields, health and relationship types together', async () => {
    const { ctx, store, guard } = fixture(new CompanyStore().seed(partner), originalVersion)
    const result = await update.execute({
      id: companyId, primaryEmail: null, relationshipType: ['supplier'], relationshipHealth: ' Monitor ',
    }, ctx)
    expect(store.entity).toMatchObject({ relationshipHealth: 'Monitor', relationshipHealthHash: hashForLookup('Monitor') })
    expect(store.trace.filter(step => step === 'company lock')).toHaveLength(1)
    expect(guard).toHaveBeenCalledTimes(1)
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ current: originalVersion }))
    expect(result.relationshipTypes).toMatchObject({ before: [partner], after: [{ value: 'supplier' }], changed: true })
  })

  it.each(['accept_mine', 'merged'])('rechecks the reviewed company version under lock for %s and rejects a later write', async (resolution) => {
    const { ctx, store, guard, services } = fixture(new CompanyStore().seed(), originalVersion)
    const reviewed = new Date('2026-02-01T00:00:00.000Z')
    store.lockedVersion = reviewed
    const conflictId = 'c0e0b327-ffb2-4c1b-83c4-8e5901320151'
    const verify = jest.fn(async (_input: unknown, version: string) => version === reviewed.toISOString())
    services.recordLockService = { canKeepMineOverrideStaleVersion: verify }
    ctx.request = new Request('http://localhost/api/customers/companies', { method: 'PUT', headers: {
      [OPTIMISTIC_LOCK_HEADER_NAME]: originalVersion.toISOString(),
      'x-om-record-lock-resolution': resolution,
      'x-om-record-lock-conflict-id': conflictId,
      'x-om-record-lock-kind': 'customers.company',
      'x-om-record-lock-resource-id': companyId,
    } })
    await update.execute({ id: companyId, legalName: 'Reviewed' }, ctx)
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({
      ...scope, method: 'PUT', resourceKind: 'customers.company', resourceId: companyId,
      userId: ctx.auth?.sub, headers: expect.objectContaining({ resolution, conflictId }),
    }), reviewed.toISOString())
    expect(guard).toHaveBeenCalledWith(expect.objectContaining({ current: reviewed, expected: reviewed }))
    store.lockedVersion = new Date(reviewed.getTime() + 1)
    await expect(update.execute({ id: companyId, legalName: 'Stale' }, ctx)).rejects.toMatchObject({
      status: 409, body: { currentUpdatedAt: store.lockedVersion.toISOString() },
    })
    expect(guard).toHaveBeenCalledTimes(1)
    expect(store.profile?.legalName).toBe('Reviewed')
  })

  it.each(['vanished', 'stale header', 'guard conflict'] as const)('rejects %s before reading assignments or mutating the aggregate', async failure => {
    const { ctx, store, guard, markOrmEntityChange } = fixture(new CompanyStore().seed(partner), originalVersion)
    if (failure === 'vanished') store.vanishAtLock = true
    if (failure === 'stale header') store.lockedVersion = new Date('2026-02-01T00:00:00.000Z')
    if (failure === 'guard conflict') guard.mockRejectedValueOnce(new CrudHttpError(409, { code: 'record_lock_conflict' }))
    const error = failure === 'vanished' ? { status: 404 } : failure === 'guard conflict'
      ? { status: 409, body: { code: 'record_lock_conflict' } }
      : { status: 409, body: { currentUpdatedAt: store.lockedVersion?.toISOString() } }
    await expect(update.execute({ id: companyId, legalName: 'Changed', relationshipType: [] }, ctx)).rejects.toMatchObject(error)
    expect(store.trace).toEqual(['company lock'])
    expect(store.profile?.legalName).toBe('Original Ltd')
    expect(store.entity?.updatedAt).toEqual(originalVersion)
    expect(store.rows).toEqual([partner])
    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('preserves retained IDs and dates, bumps the version for types alone, and logs lock-captured rows over stale snapshots', async () => {
    const { ctx, store } = fixture(new CompanyStore().seed(partner, supplier))
    const input = { id: companyId, relationshipType: ['Reseller', 'Partner'] }
    const result = await update.execute(input, ctx)
    const added = store.rows.find(row => row.value === 'reseller')
    expect(added).toMatchObject({ id: expect.any(String), createdAt: expect.any(Date) })
    const change = { before: [partner, supplier], after: [partner, added], changed: true }
    expect(store.rows).toEqual(change.after)
    expect(result.relationshipTypes).toEqual(change)
    expect(result.updatedAt).toEqual(store.entity?.updatedAt)
    expect(result.updatedAt!.getTime()).toBeGreaterThan(originalVersion.getTime())
    const stale = { ...snapshot(), relationshipTypes: [supplier] }
    const log = await update.buildLog!({ ctx, input, result, snapshots: { before: stale, after: stale } })
    const before = { relationshipTypes: change.before }
    const after = { relationshipTypes: change.after }
    expect(log).toMatchObject({
      snapshotBefore: before, snapshotAfter: after,
      payload: { undo: { relationshipTypes: change, before, after } },
    })
  })

  it('skips an unchanged set, locks a profile edit without reading omitted types, and clears an explicit empty array', async () => {
    const { ctx, store } = fixture(new CompanyStore().seed(partner))
    const input = { id: companyId, relationshipType: [' PARTNER ', 'partner'] }
    const result = await update.execute(input, ctx)
    expect(result.relationshipTypes).toEqual({ before: [partner], after: [partner], changed: false })
    expect(result.updatedAt).toEqual(originalVersion)
    const saved = snapshot()
    expect(await update.buildLog!({ ctx, input, result, snapshots: { before: saved, after: saved } })).toMatchObject({ skipLog: true })
    store.trace = []
    await update.execute({ id: companyId, legalName: 'Other name' }, ctx)
    expect(store.trace).toEqual(['company lock', 'guard'])
    expect(store.rows).toEqual([partner])
    const clear = await update.execute({ id: companyId, relationshipType: [] }, ctx)
    expect(clear.relationshipTypes).toEqual({ before: [partner], after: [], changed: true })
    expect(store.rows).toEqual([])
  })

  it('queries the dictionary only for requested tokens that are not already assigned', async () => {
    const { ctx, store } = fixture(new CompanyStore().seed(partner))
    await update.execute({ id: companyId, relationshipType: [] }, ctx)
    await update.execute({ id: companyId, relationshipType: [] }, ctx)
    store.rows = [partner]
    await update.execute({ id: companyId, relationshipType: ['Partner'] }, ctx)
    expect(store.trace).not.toContain('dictionary')
    await update.execute({ id: companyId, relationshipType: ['partner', ' Supplier '] }, ctx)
    expect(store.dictionaryWheres).toEqual([expect.objectContaining({ normalizedValue: { $in: ['supplier'] } })])
  })

  it('does not claim an empty type list in the audit log of a real edit that does not send relationshipType', async () => {
    const { ctx, store, bus } = fixture(new CompanyStore().seed(partner))
    const input = { id: companyId, legalName: 'Other name' }
    const first = await bus.execute<unknown, WriteResult>(update.id, { ctx, input })
    expect(first.result).not.toHaveProperty('relationshipTypes')
    const logEntry = first.logEntry as CommandUndoLogEntry & {
      snapshotBefore?: Record<string, unknown>
      snapshotAfter?: Record<string, unknown>
      commandPayload?: { undo?: Record<string, unknown> }
    }
    expect(logEntry.snapshotBefore).toMatchObject({ profile: { legalName: 'Original Ltd' } })
    expect(logEntry.snapshotAfter).toMatchObject({ profile: { legalName: 'Other name' } })
    expect(logEntry.snapshotBefore).not.toHaveProperty('relationshipTypes')
    expect(logEntry.snapshotAfter).not.toHaveProperty('relationshipTypes')
    expect(JSON.stringify(logEntry)).not.toContain('"relationshipTypes"')
    await bus.undo(first.logEntry!.undoToken!, ctx)
    expect(store.profile?.legalName).toBe('Original Ltd')
    expect(store.rows).toEqual([partner])
  })

  it('restores the original ID and timestamp only after deleting a re-assignment of the same token', async () => {
    const { ctx, store, bus } = fixture(new CompanyStore().seed(partner, supplier))
    const input = { id: companyId, relationshipType: ['supplier'] }
    const first = await bus.execute(update.id, { ctx, input })
    await update.execute({ id: companyId, relationshipType: ['partner', 'supplier'] }, ctx)
    const reassigned = store.rows.find(row => row.value === 'partner')!
    expect(reassigned.id).not.toBe(partner.id)
    store.entity!.updatedAt = originalVersion
    store.trace = []
    await bus.undo(first.logEntry.undoToken, ctx)
    expect(store.rows).toEqual([supplier, partner])
    expect(store.entity?.updatedAt).not.toEqual(originalVersion)
    expect(store.trace.filter(action => action.startsWith('delete ') || action.startsWith('insert ')))
      .toEqual(['delete ' + reassigned.id, 'insert ' + partner.id])
    expect(store.rows[1].createdAt).toBeInstanceOf(Date)
    await bus.execute(update.id, { ctx, input, redoLogEntry: first.logEntry })
    expect(store.rows).toEqual([supplier])
  })

  it('rolls back the version, profile and assignment removal when update undo cannot reinsert the previous rows', async () => {
    const { ctx, store, bus, markOrmEntityChange } = fixture(new CompanyStore().seed(partner))
    const input = { id: companyId, legalName: 'Updated', relationshipType: ['supplier'] }
    const first = await bus.execute(update.id, { ctx, input })
    const assignments = [...store.rows]
    const version = store.entity?.updatedAt
    const failure = new Error('[internal] Assignment insert failed')
    jest.spyOn(store, 'persist').mockImplementationOnce(() => { throw failure })
    markOrmEntityChange.mockClear()
    await expect(bus.undo(first.logEntry.undoToken, ctx)).rejects.toThrow(failure)
    expect(store.rows).toEqual(assignments)
    expect(store.profile?.legalName).toBe('Updated')
    expect(store.entity?.updatedAt).toEqual(version)
    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })

  it.each(['company', 'profile'])('refuses update undo after another actor removed the %s', async (removed) => {
    const { ctx, store, bus } = fixture(new CompanyStore().seed(partner))
    const first = await bus.execute(update.id, { ctx, input: { id: companyId, legalName: 'Updated' } })
    if (removed === 'company') store.entity = null
    store.profile = null
    await expect(bus.undo(first.logEntry.undoToken, ctx)).rejects.toMatchObject({ status: 409 })
    expect(store.profile).toBeNull()
    if (removed === 'company') expect(store.entity).toBeNull()
  })

  it('advances the company version on a profile-only save even at the same clock tick', async () => {
    const { ctx, store } = fixture(new CompanyStore().seed(partner))
    const clock = jest.spyOn(Date, 'now').mockReturnValue(originalVersion.getTime())
    try {
      await update.execute({ id: companyId, legalName: 'Changed' }, ctx)
      expect(store.entity?.updatedAt).toEqual(new Date(originalVersion.getTime() + 1))
    } finally {
      clock.mockRestore()
    }
  })

  it('rolls back company replay and defers effects until the audit entry is marked undone', async () => {
    const { ctx, store, bus, markUndone, markOrmEntityChange } = fixture(new CompanyStore().seed(partner))
    const input = { id: companyId, legalName: 'Updated', relationshipType: ['supplier'] }
    const first = await bus.execute(update.id, { ctx, input })
    const assignments = [...store.rows]
    const version = store.entity?.updatedAt
    const failure = new Error('[internal] Audit write failed')
    markUndone.mockRejectedValueOnce(failure)
    markOrmEntityChange.mockClear()
    await expect(bus.undo(first.logEntry.undoToken, ctx)).rejects.toThrow(failure)
    expect(store.rows).toEqual(assignments)
    expect(store.profile?.legalName).toBe('Updated')
    expect(store.entity?.updatedAt).toEqual(version)
    expect(markOrmEntityChange).not.toHaveBeenCalled()
    await bus.undo(first.logEntry.undoToken, ctx)
    expect(store.rows).toEqual([partner])
    expect(store.profile?.legalName).toBe('Original Ltd')
    expect(markOrmEntityChange).toHaveBeenCalled()
  })

  it.each(['unchanged set', 'legacy', 'name only'])('leaves later assignments intact when undoing %s', async mode => {
    const { ctx, store } = fixture(new CompanyStore().seed(partner))
    const saved = snapshot()
    let logEntry = history(saved)
    if (mode !== 'legacy') {
      const input = { id: companyId, displayName: 'Renamed', ...(mode === 'unchanged set' && { relationshipType: ['Partner'] }) }
      const result = await update.execute(input, ctx)
      const metadata = await update.buildLog!({ ctx, input, result, snapshots: {
        before: saved, after: { ...saved, entity: { ...saved.entity, displayName: 'Renamed' } },
      } })
      logEntry = { ...logEntry, commandPayload: metadata?.payload }
    }
    store.rows = [supplier]
    store.trace = []
    await update.undo!({ ctx, input: {}, logEntry })
    expect(store.entity?.displayName).toBe('Original')
    expect(store.trace).not.toContain('read assignments')
    expect(store.rows).toEqual([supplier])
  })

  it('allows redo to retain a retired token, and rejects it if it is no longer assigned', async () => {
    const { ctx, store } = fixture(new CompanyStore().seed(partner))
    store.options = ['Supplier']
    const input = { id: companyId, legalName: 'Redone', relationshipType: ['partner', 'supplier'] }
    await update.redo!({ ctx, input, logEntry: history() })
    expect(store.rows[0]).toEqual(partner)
    expect(store.rows.map(row => row.value)).toEqual(['partner', 'supplier'])
    store.seed(supplier)
    await expect(update.redo!({ ctx, input, logEntry: history() })).rejects.toMatchObject(unknownType)
    expect(store.rows).toEqual([supplier])
    expect(store.profile?.legalName).toBe('Original Ltd')
  })

  it('deletes under the company lock, restores serialized rows on undo and records them again on redo', async () => {
    const { ctx, store, bus } = fixture(new CompanyStore().seed(partner, supplier))
    const first = await bus.execute<unknown, WriteResult>(remove.id, { ctx, input: deleteInput })
    const change = { before: [partner, supplier], after: [], changed: true }
    expect(first.result.relationshipTypes).toEqual(change)
    const stale = { ...snapshot(), relationshipTypes: [] }
    const log = await remove.buildLog!({ ctx, input: deleteInput, result: first.result, snapshots: { before: stale } })
    expect(log).toMatchObject({
      snapshotBefore: { relationshipTypes: change.before },
      payload: { undo: { relationshipTypes: change, before: { relationshipTypes: change.before } } },
    })
    expect(store.trace.indexOf('company lock')).toBeGreaterThanOrEqual(0)
    expect(store.trace.indexOf('read assignments')).toBeGreaterThan(store.trace.indexOf('company lock'))
    expect(store.rows).toEqual([])
    expect(store.entity).toBeNull()
    store.options = []
    await bus.undo(first.logEntry.undoToken, ctx)
    expect(store.entity?.id).toBe(companyId)
    expect(store.rows).toEqual([partner, supplier])
    expect(store.rows.every(row => row.createdAt instanceof Date)).toBe(true)
    const replay = await bus.execute(remove.id, { ctx, input: deleteInput, redoLogEntry: first.logEntry })
    expect(replay.result).toMatchObject({ relationshipTypes: change })
    expect(store.rows).toEqual([])
    expect(store.trace).not.toContain('dictionary')
  })

  it('checks the restored identifier versions under the company lock on every delete redo', async () => {
    const { ctx, store, bus, markOrmEntityChange, identifierActions } = fixture(new CompanyStore().seed())
    const taxId = 'DE 004'
    store.profile!.taxId = taxId
    const primary = Object.assign(new CustomerCompanyIdentifier(), {
      ...scope, companyEntityId: companyId, id: randomUUID(), ...legacyTaxIdentifier(taxId, scope.organizationId),
    })
    const deleted = Object.assign(new CustomerCompanyIdentifier(), primary, { id: randomUUID(), deletedAt: new Date() })
    store.identifiers = [primary, deleted]
    const first = await bus.execute(remove.id, { ctx, input: deleteInput })
    await bus.undo(first.logEntry.undoToken, ctx)
    const replay = await bus.execute(remove.id, { ctx, input: deleteInput, redoLogEntry: first.logEntry })
    expect(store.identifiers).toHaveLength(0)
    await bus.undo(replay.logEntry.undoToken, ctx)
    expect(store.identifiers).toEqual([primary, deleted])
    expect(identifierActions()).toEqual(['deleted', 'created', 'deleted', 'created'].map(action => [action, primary.id]))

    const [edited] = store.identifiers
    edited.updatedAt = new Date(edited.updatedAt.getTime() + 1)
    store.trace = []
    markOrmEntityChange.mockClear()
    await expect(bus.execute(remove.id, { ctx, input: deleteInput, redoLogEntry: replay.logEntry }))
      .rejects.toMatchObject({ status: 409 })
    expect(store.trace.indexOf('company lock')).toBeGreaterThanOrEqual(0)
    expect(store.trace.indexOf('read identifiers')).toBeGreaterThan(store.trace.indexOf('company lock'))
    expect(store.trace).not.toContain('delete identifiers')
    expect(store.entity?.id).toBe(companyId)
    expect(store.identifiers).toEqual([edited, deleted])
    expect(markOrmEntityChange).not.toHaveBeenCalled()
  })

  it('recognizes the primary synthesized by a legacy company delete undo but rejects later edits', async () => {
    const { ctx, store, bus } = fixture()
    const before = snapshot()
    const taxId = 'DE 004'
    const legacy = { ...before, profile: { ...before.profile, taxId } }
    const logEntry: CommandUndoLogEntry = { ...history(legacy), id: randomUUID(), commandId: remove.id }
    await remove.undo!({ ctx, input: deleteInput, logEntry })
    logEntry.updatedAt = new Date()
    expect(store.identifiers).toMatchObject([{ isPrimary: true, type: 'generic_tax', value: taxId }])
    const [primary] = store.identifiers
    const restoredAt = primary.updatedAt
    primary.updatedAt = new Date(logEntry.updatedAt.getTime() + 1)
    const redo = () => bus.execute(remove.id, { ctx, input: deleteInput, redoLogEntry: logEntry })
    await expect(redo()).rejects.toMatchObject({ status: 409 })
    expect(store.entity?.id).toBe(companyId)
    expect(store.identifiers).toEqual([primary])
    primary.updatedAt = restoredAt
    await redo()
    expect(store.entity).toBeNull()
    expect(store.identifiers).toHaveLength(0)
  })

  it('restores rows and dates from a snapshot-only delete log', async () => {
    const { ctx, store } = fixture()
    const before = { ...snapshot(), relationshipTypes: [partner] }
    const logEntry = { snapshotBefore: JSON.parse(JSON.stringify(before)) }
    await remove.undo!({ ctx, input: {}, logEntry })
    expect(store.entity?.id).toBe(companyId)
    expect(store.rows).toEqual([partner])
    expect(store.rows[0].createdAt).toBeInstanceOf(Date)
  })

  it('removes assignments added after a legacy create when undoing that create', async () => {
    const { ctx, store } = fixture(new CompanyStore().seed(partner))
    await create.undo!({ ctx, input: {}, logEntry: history() })
    expect(store.entity).toBeNull()
    expect(store.rows).toEqual([])
  })

  it.each(['create redo', 'delete undo'])('reconciles stale assignments to an explicitly empty %s set and leaves a legacy one alone', async mode => {
    const cases: Array<[CompanyRelationshipTypeRow[] | undefined, CompanyRelationshipTypeRow[]]> = [[[], []], [undefined, [partner]]]
    for (const [relationshipTypes, expected] of cases) {
      const { ctx, store } = fixture(new CompanyStore().seed(partner))
      const saved = relationshipTypes ? { ...snapshot(), relationshipTypes } : snapshot()
      const args = { ctx, input: {}, logEntry: history(saved) }
      if (mode === 'create redo') await create.redo!(args)
      else await remove.undo!(args)
      expect(store.rows).toEqual(expected)
    }
  })

  it.each(['create redo', 'delete undo'])('restores a legacy %s without inventing assignments', async mode => {
    const { ctx, store } = fixture()
    const args = { ctx, input: {}, logEntry: history() }
    if (mode === 'create redo') await create.redo!(args)
    else await remove.undo!(args)
    expect(store.entity?.id).toBe(companyId)
    expect(store.rows).toEqual([])
    expect(store.trace).not.toContain('dictionary')
  })
})
