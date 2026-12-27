import { LockMode } from '@mikro-orm/core'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomFieldDef } from '@open-mercato/core/modules/entities/data/entities'
import { invalidateDefinitionsCache } from '@open-mercato/core/modules/entities/api/definitions.cache'
import { encryptCustomFieldValue, resolveTenantEncryptionService } from '@open-mercato/shared/lib/encryption/customFieldValues'
import { isTenantDataEncryptionEnabled } from '@open-mercato/shared/lib/encryption/toggles'
import { reportTelemetryError } from '@open-mercato/shared/lib/telemetry/runtime'
import {
  encryptLegacyRelationshipHealth,
  prepareLegacyRelationshipHealthRefresh,
  RELATIONSHIP_HEALTH_LEGACY_BATCH_SIZE,
  RELATIONSHIP_HEALTH_LEGACY_RECONCILE_ATTEMPTS,
  RELATIONSHIP_HEALTH_LEGACY_UPSERT_LIMIT,
} from '../relationshipHealthLegacyEncryption'
import {
  readLegacyRelationshipHealthValues,
  replaceLegacyRelationshipHealthValues,
  type LegacyRelationshipHealthValue,
  type LegacyRelationshipHealthValueQuery,
} from '../relationshipHealthLegacyValues'

jest.mock('@open-mercato/shared/lib/encryption/toggles', () => ({ isTenantDataEncryptionEnabled: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/customFieldValues', () => ({
  encryptCustomFieldValue: jest.fn(),
  resolveTenantEncryptionService: jest.fn(),
}))
jest.mock('@open-mercato/core/modules/entities/api/definitions.cache', () => ({ invalidateDefinitionsCache: jest.fn() }))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({ reportTelemetryError: jest.fn() }))
jest.mock('../relationshipHealthLegacyValues', () => ({
  readLegacyRelationshipHealthValues: jest.fn(),
  replaceLegacyRelationshipHealthValues: jest.fn(),
}))

const COMPANY = 'customers:customer_company_profile'
const ENTITY = 'customers:customer_entity'
const SEALED = `${Buffer.alloc(12).toString('base64')}:${Buffer.from('x').toString('base64')}:${Buffer.alloc(16).toString('base64')}:v1`

type Definition = { entityId: string; organizationId: string | null; isActive: boolean; configJson: Record<string, unknown> | null; updatedAt: Date }
type StoredColumns = Omit<LegacyRelationshipHealthValue, 'id' | 'entityId' | 'recordId' | 'organizationId'>

const emptyColumns: StoredColumns = { valueText: null, valueMultiline: null, valueInt: null, valueFloat: null, valueBool: null }

function definition(entityId: string, organizationId: string | null, configJson: Record<string, unknown> | null, isActive = true): Definition {
  return { entityId, organizationId, isActive, configJson, updatedAt: new Date(0) }
}

function value(
  id: string,
  entityId: string,
  recordId: string,
  columns: Partial<StoredColumns>,
  organizationId: string | null = 'org-a',
): LegacyRelationshipHealthValue {
  return { id, entityId, recordId, organizationId, ...emptyColumns, ...columns }
}

function text(id: string, entityId: string, recordId: string, valueText: string, organizationId: string | null = 'org-a') {
  return value(id, entityId, recordId, { valueText }, organizationId)
}

function columnsOf(row: LegacyRelationshipHealthValue): StoredColumns {
  return { valueText: row.valueText, valueMultiline: row.valueMultiline, valueInt: row.valueInt, valueFloat: row.valueFloat, valueBool: row.valueBool }
}

function hasValue(row: LegacyRelationshipHealthValue) {
  return Object.values(columnsOf(row)).some((column) => column !== null)
}

function useStore(rows: LegacyRelationshipHealthValue[]) {
  const queries: LegacyRelationshipHealthValueQuery[] = []
  jest.mocked(readLegacyRelationshipHealthValues).mockImplementation(async (_em, query) => {
    queries.push(query)
    return rows
      .filter((row) => hasValue(row) && (query.ids ? query.ids.includes(row.id) : !query.afterId || row.id > query.afterId))
      .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
      .slice(0, query.limit)
      .map((row) => ({ ...row }))
  })
  jest.mocked(replaceLegacyRelationshipHealthValues).mockImplementation(async (_em, _tenantId, replacements) => {
    const replaced = new Set<string>()
    for (const { value: original, sealed } of replacements) {
      const target = rows.find((row) => row.id === original.id)
      if (!target || JSON.stringify(columnsOf(target)) !== JSON.stringify(columnsOf(original))) continue
      Object.assign(target, emptyColumns, { valueText: sealed })
      replaced.add(target.id)
    }
    return replaced
  })
  return queries
}

function fakeEm(definitions: Definition[], { inTransaction = true } = {}) {
  const em = {
    isInTransaction: jest.fn(() => inTransaction),
    flush: jest.fn(async () => undefined),
    find: jest.fn(async (entity: unknown) => {
      if (entity !== CustomFieldDef) throw new Error('unexpected entity')
      return definitions
    }),
  }
  return em as unknown as EntityManager & typeof em
}

function forkingEm(transactionEm: EntityManager) {
  const transactional = jest.fn(async (work: (tx: EntityManager) => Promise<unknown>) => work(transactionEm))
  const fork = jest.fn(() => ({ transactional }))
  return { em: { fork } as unknown as EntityManager, fork, transactional }
}

describe('legacy relationship health encryption', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(isTenantDataEncryptionEnabled).mockReturnValue(true)
    jest.mocked(resolveTenantEncryptionService).mockReturnValue({ service: true } as never)
    jest.mocked(encryptCustomFieldValue).mockImplementation(async (plaintext) => `sealed(${String(plaintext)})`)
    useStore([])
  })

  it('refuses to run outside the upgrade transaction', async () => {
    const em = fakeEm([], { inTransaction: false })
    await expect(encryptLegacyRelationshipHealth(em, 'tenant')).rejects.toThrow('[internal]')
    expect(em.find).not.toHaveBeenCalled()
  })

  it('locks and marks every tenant definition encrypted, keeps other config and leaves already encrypted ones alone', async () => {
    const tenantWide = definition(COMPANY, null, { kind: 'select', options: ['healthy'] })
    const inactiveOverride = definition(COMPANY, 'org-a', null, false)
    const done = definition(ENTITY, null, { encrypted: true })
    const em = fakeEm([tenantWide, inactiveOverride, done])
    const result = await encryptLegacyRelationshipHealth(em, 'tenant')
    expect(em.find).toHaveBeenCalledWith(CustomFieldDef, {
      tenantId: 'tenant', key: 'relationship_health', entityId: { $in: [COMPANY, ENTITY] }, deletedAt: null,
    }, { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true })
    expect(tenantWide.configJson).toEqual({ kind: 'select', options: ['healthy'], encrypted: true })
    expect(inactiveOverride.configJson).toEqual({ encrypted: true })
    expect(tenantWide.updatedAt.getTime()).toBeGreaterThan(0)
    expect(done.updatedAt.getTime()).toBe(0)
    expect(result.definitionScopes).toEqual([
      { organizationId: null, entityId: COMPANY },
      { organizationId: 'org-a', entityId: COMPANY },
    ])
  })

  it('seals plaintext values that an active definition covers in one compare-and-set write per page', async () => {
    const rows = [
      text('1', COMPANY, 'profile-1', 'healthy'),
      text('2', COMPANY, 'profile-2', SEALED),
      text('3', ENTITY, 'entity-3', 'monitor', 'org-b'),
      text('4', COMPANY, 'profile-4', 'at_risk', 'org-b'),
      text('5', COMPANY, 'profile-1', 'monitor'),
    ]
    const queries = useStore(rows)
    const result = await encryptLegacyRelationshipHealth(fakeEm([definition(COMPANY, null, { encrypted: false })]), 'tenant')
    expect(rows.map(({ valueText }) => valueText)).toEqual(['sealed(healthy)', SEALED, 'monitor', 'sealed(at_risk)', 'sealed(monitor)'])
    expect(encryptCustomFieldValue).toHaveBeenCalledWith('healthy', 'tenant', { service: true }, expect.any(Map), {
      entityId: COMPANY, fieldKey: 'relationship_health',
    })
    expect(replaceLegacyRelationshipHealthValues).toHaveBeenCalledTimes(1)
    expect(result.records).toEqual([
      { entityType: COMPANY, recordId: 'profile-1', organizationId: 'org-a' },
      { entityType: COMPANY, recordId: 'profile-4', organizationId: 'org-b' },
    ])
    expect(result.reindexScopes).toEqual([])
    expect(queries[0]).toEqual({ tenantId: 'tenant', entityIds: [COMPANY, ENTITY], afterId: null, limit: RELATIONSHIP_HEALTH_LEGACY_BATCH_SIZE })
  })

  it('seals values a definition stored outside the text column, including zero and false', async () => {
    const rows = [
      value('1', COMPANY, 'profile-1', { valueMultiline: 'line one\nline two' }),
      value('2', COMPANY, 'profile-2', { valueInt: 0 }),
      value('3', COMPANY, 'profile-3', { valueFloat: 2.5 }),
      value('4', COMPANY, 'profile-4', { valueBool: false }),
    ]
    useStore(rows)
    const result = await encryptLegacyRelationshipHealth(fakeEm([definition(COMPANY, null, {})]), 'tenant')
    expect(jest.mocked(encryptCustomFieldValue).mock.calls.map(([plaintext]) => plaintext)).toEqual(['line one\nline two', 0, 2.5, false])
    expect(rows.map(columnsOf)).toEqual([
      { ...emptyColumns, valueText: 'sealed(line one\nline two)' },
      { ...emptyColumns, valueText: 'sealed(0)' },
      { ...emptyColumns, valueText: 'sealed(2.5)' },
      { ...emptyColumns, valueText: 'sealed(false)' },
    ])
    expect(result.records).toHaveLength(4)
  })

  it('re-reads and seals the latest value when another writer changed it after it was read', async () => {
    const rows = [text('1', COMPANY, 'profile-1', 'healthy'), text('2', COMPANY, 'profile-2', 'monitor')]
    const queries = useStore(rows)
    jest.mocked(encryptCustomFieldValue).mockImplementation(async (plaintext) => {
      if (plaintext === 'healthy') rows[0].valueText = 'at_risk'
      return `sealed(${String(plaintext)})`
    })
    const result = await encryptLegacyRelationshipHealth(fakeEm([definition(COMPANY, null, {})]), 'tenant')
    expect(rows.map(({ valueText }) => valueText)).toEqual(['sealed(at_risk)', 'sealed(monitor)'])
    expect(queries[1]).toMatchObject({ ids: ['1'], limit: 1 })
    expect(result.records).toEqual([
      { entityType: COMPANY, recordId: 'profile-2', organizationId: 'org-a' },
      { entityType: COMPANY, recordId: 'profile-1', organizationId: 'org-a' },
    ])
  })

  it('stops retrying a value that keeps changing and leaves it to the post-commit pass', async () => {
    const rows = [text('1', COMPANY, 'profile-1', 'v0')]
    const queries = useStore(rows)
    let edits = 0
    jest.mocked(encryptCustomFieldValue).mockImplementation(async (plaintext) => {
      edits += 1
      rows[0].valueText = `v${edits}`
      return `sealed(${String(plaintext)})`
    })
    const result = await encryptLegacyRelationshipHealth(fakeEm([definition(COMPANY, null, {})]), 'tenant')
    expect(replaceLegacyRelationshipHealthValues).toHaveBeenCalledTimes(RELATIONSHIP_HEALTH_LEGACY_RECONCILE_ATTEMPTS)
    expect(queries.filter((query) => query.ids)).toHaveLength(RELATIONSHIP_HEALTH_LEGACY_RECONCILE_ATTEMPTS)
    expect(rows[0].valueText).toBe(`v${RELATIONSHIP_HEALTH_LEGACY_RECONCILE_ATTEMPTS}`)
    expect(result.records).toEqual([])
  })

  it('only seals values in organizations an active organization-scoped definition covers', async () => {
    const rows = [text('1', ENTITY, 'entity-1', 'healthy', 'org-a'), text('2', ENTITY, 'entity-2', 'healthy', 'org-b')]
    useStore(rows)
    const result = await encryptLegacyRelationshipHealth(fakeEm([definition(ENTITY, 'org-a', {}), definition(ENTITY, 'org-b', {}, false)]), 'tenant')
    expect(rows.map(({ valueText }) => valueText)).toEqual(['sealed(healthy)', 'healthy'])
    expect(result.records).toEqual([{ entityType: ENTITY, recordId: 'entity-1', organizationId: 'org-a' }])
  })

  it('pages with a keyset cursor and keeps only entity and organization scopes once the refresh list overflows', async () => {
    const rows = Array.from({ length: RELATIONSHIP_HEALTH_LEGACY_BATCH_SIZE + 3 }, (_, index) => (
      text(String(index).padStart(6, '0'), index % 2 ? ENTITY : COMPANY, `record-${index}`, 'healthy', index % 3 ? 'org-a' : 'org-b')
    ))
    const queries = useStore(rows)
    const result = await encryptLegacyRelationshipHealth(fakeEm([definition(COMPANY, null, {}), definition(ENTITY, null, {})]), 'tenant')
    expect(queries).toHaveLength(2)
    expect(queries[1].afterId).toBe(rows[RELATIONSHIP_HEALTH_LEGACY_BATCH_SIZE - 1].id)
    expect(rows.every(({ valueText }) => valueText === 'sealed(healthy)')).toBe(true)
    expect(result.records).toEqual([])
    expect(result.reindexScopes).toHaveLength(4)
    expect(result.reindexScopes).toEqual(expect.arrayContaining([
      { entityType: COMPANY, organizationId: 'org-a' },
      { entityType: COMPANY, organizationId: 'org-b' },
      { entityType: ENTITY, organizationId: 'org-a' },
      { entityType: ENTITY, organizationId: 'org-b' },
    ]))
  })

  it('updates definitions but leaves values untouched while tenant encryption is off or a value cannot be sealed', async () => {
    jest.mocked(isTenantDataEncryptionEnabled).mockReturnValue(false)
    const rows = [text('1', COMPANY, 'profile-1', 'healthy'), value('2', COMPANY, 'profile-2', { valueInt: 3 })]
    const queries = useStore(rows)
    const offResult = await encryptLegacyRelationshipHealth(fakeEm([definition(COMPANY, null, {})]), 'tenant')
    expect(offResult).toMatchObject({ definitionScopes: [{ entityId: COMPANY }], records: [], reindexScopes: [] })
    expect(queries).toHaveLength(0)

    jest.mocked(isTenantDataEncryptionEnabled).mockReturnValue(true)
    jest.mocked(encryptCustomFieldValue).mockImplementation(async (plaintext) => plaintext)
    expect((await encryptLegacyRelationshipHealth(fakeEm([definition(COMPANY, null, {})]), 'tenant')).records).toEqual([])
    expect(rows.map(columnsOf)).toEqual([{ ...emptyColumns, valueText: 'healthy' }, { ...emptyColumns, valueInt: 3 }])
    expect(replaceLegacyRelationshipHealthValues).not.toHaveBeenCalled()
  })
})

describe('legacy relationship health refresh after commit', () => {
  const record = (recordId: string, organizationId = 'org-a') => ({ entityType: COMPANY, recordId, organizationId })

  beforeEach(() => {
    jest.resetAllMocks()
    jest.mocked(isTenantDataEncryptionEnabled).mockReturnValue(true)
    jest.mocked(resolveTenantEncryptionService).mockReturnValue({ service: true } as never)
    jest.mocked(encryptCustomFieldValue).mockImplementation(async (plaintext) => `sealed(${String(plaintext)})`)
    useStore([])
  })

  it('invalidates changed definitions, seals stragglers in a new transaction and refreshes each record inline', async () => {
    const cache = { deleteByTags: jest.fn() }
    const eventBus = { emitEvent: jest.fn(async () => undefined) }
    const straggler = text('9', COMPANY, 'profile-9', 'monitor')
    useStore([straggler])
    const { em, fork, transactional } = forkingEm(fakeEm([definition(COMPANY, null, { encrypted: true })]))
    await prepareLegacyRelationshipHealthRefresh({
      tenantId: 'tenant',
      definitionScopes: [{ organizationId: null, entityId: COMPANY }],
      records: [record('profile-1')],
      reindexScopes: [],
    }, { cache: cache as never, eventBus, em })()
    expect(invalidateDefinitionsCache).toHaveBeenCalledWith(cache, { tenantId: 'tenant', organizationId: null, entityIds: [COMPANY] })
    expect(fork).toHaveBeenCalledTimes(1)
    expect(transactional).toHaveBeenCalledTimes(1)
    expect(straggler.valueText).toBe('sealed(monitor)')
    expect(jest.mocked(invalidateDefinitionsCache).mock.invocationCallOrder[0])
      .toBeLessThan(jest.mocked(readLegacyRelationshipHealthValues).mock.invocationCallOrder[0])
    expect(eventBus.emitEvent.mock.calls).toEqual([
      ['query_index.upsert_one', { ...record('profile-1'), tenantId: 'tenant', crudAction: 'updated' }, { tenantId: 'tenant', organizationId: 'org-a', rethrowHandlerErrors: true }],
      ['query_index.upsert_one', { ...record('profile-9'), tenantId: 'tenant', crudAction: 'updated' }, { tenantId: 'tenant', organizationId: 'org-a', rethrowHandlerErrors: true }],
    ])
  })

  it('queues one persistent reindex per entity and organization for an overflowing refresh', async () => {
    const eventBus = { emitEvent: jest.fn(async () => undefined) }
    await prepareLegacyRelationshipHealthRefresh({
      tenantId: 'tenant',
      definitionScopes: [],
      records: [],
      reindexScopes: [{ entityType: COMPANY, organizationId: 'org-a' }, { entityType: ENTITY, organizationId: null }],
    }, { eventBus })()
    expect(invalidateDefinitionsCache).not.toHaveBeenCalled()
    expect(eventBus.emitEvent.mock.calls).toEqual([
      ['query_index.reindex', { entityType: COMPANY, tenantId: 'tenant', organizationId: 'org-a' }, {
        persistent: true, deliverInline: false, tenantId: 'tenant', organizationId: 'org-a',
      }],
      ['query_index.reindex', { entityType: ENTITY, tenantId: 'tenant', organizationId: null }, {
        persistent: true, deliverInline: false, tenantId: 'tenant', organizationId: null,
      }],
    ])
  })

  it('falls back to a queued reindex for the scope of a record whose inline refresh failed', async () => {
    const eventBus = { emitEvent: jest.fn().mockRejectedValueOnce(new Error('index down')).mockResolvedValue(undefined) }
    await prepareLegacyRelationshipHealthRefresh({
      tenantId: 'tenant',
      definitionScopes: [],
      records: [record('profile-1'), record('profile-2', 'org-b')],
      reindexScopes: [],
    }, { eventBus })()
    expect(eventBus.emitEvent.mock.calls.map(([event, payload]) => [event, payload.recordId ?? payload.organizationId])).toEqual([
      ['query_index.upsert_one', 'profile-1'],
      ['query_index.upsert_one', 'profile-2'],
      ['query_index.reindex', 'org-a'],
    ])
    expect(reportTelemetryError).toHaveBeenCalledTimes(1)
    expect(reportTelemetryError).toHaveBeenCalledWith(expect.objectContaining({ message: 'index down' }), {
      module: 'customers',
      code: 'customers.relationship_health_index_refresh_failed',
      attributes: { entityType: COMPANY },
    })
  })

  it('attempts every remaining step after a failure, then reports and rethrows the failures', async () => {
    const cache = { deleteByTags: jest.fn() }
    jest.mocked(invalidateDefinitionsCache).mockRejectedValueOnce(new Error('cache down'))
    const eventBus = { emitEvent: jest.fn().mockRejectedValueOnce(new Error('queue down')).mockResolvedValue(undefined) }
    const refresh = prepareLegacyRelationshipHealthRefresh({
      tenantId: 'tenant',
      definitionScopes: [{ organizationId: null, entityId: COMPANY }, { organizationId: 'org-a', entityId: ENTITY }],
      records: [],
      reindexScopes: [{ entityType: COMPANY, organizationId: 'org-a' }, { entityType: COMPANY, organizationId: 'org-b' }],
    }, { cache: cache as never, eventBus })
    const failure = await refresh().catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors).toHaveLength(2)
    expect(invalidateDefinitionsCache).toHaveBeenCalledTimes(2)
    expect(eventBus.emitEvent).toHaveBeenCalledTimes(2)
    expect(reportTelemetryError).toHaveBeenCalledWith(expect.any(Error), {
      module: 'customers',
      code: 'customers.relationship_health_encryption_refresh_failed',
      attributes: { failures: 2 },
    })
  })

  it('still refreshes the committed records when the straggler pass fails', async () => {
    const eventBus = { emitEvent: jest.fn(async () => undefined) }
    const em = { fork: () => ({ transactional: jest.fn().mockRejectedValue(new Error('db down')) }) } as unknown as EntityManager
    const failure = await prepareLegacyRelationshipHealthRefresh({
      tenantId: 'tenant', definitionScopes: [], records: [record('profile-1')], reindexScopes: [],
    }, { eventBus, em })().catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(AggregateError)
    expect(eventBus.emitEvent).toHaveBeenCalledWith('query_index.upsert_one', expect.objectContaining({ recordId: 'profile-1' }), expect.anything())
  })

  it('keeps the refresh bounded when stragglers push it past the per-record limit', async () => {
    const eventBus = { emitEvent: jest.fn(async () => undefined) }
    const committed = Array.from({ length: RELATIONSHIP_HEALTH_LEGACY_UPSERT_LIMIT }, (_, index) => record(`profile-${index}`))
    useStore([text('z', COMPANY, 'profile-z', 'monitor', 'org-b')])
    const { em } = forkingEm(fakeEm([definition(COMPANY, null, { encrypted: true })]))
    await prepareLegacyRelationshipHealthRefresh({ tenantId: 'tenant', definitionScopes: [], records: committed, reindexScopes: [] }, { eventBus, em })()
    expect(eventBus.emitEvent.mock.calls.map(([event, payload]) => [event, payload.organizationId])).toEqual([
      ['query_index.reindex', 'org-a'],
      ['query_index.reindex', 'org-b'],
    ])
  })
})
