import { asValue, createContainer } from 'awilix'
import type { ActionLogHistoryService, AuditHistoryEntry } from '@open-mercato/core/modules/audit_logs/services/actionLogService'
import type { OrganizationScope } from '@open-mercato/shared/lib/auth/principal-service'
import { runWithRequestScopeContainer } from '@open-mercato/shared/lib/di/request-scope'
import { RecordLockService } from '../lib/recordLockService'
import { createRecordLockCrudMutationGuardService } from '../lib/crudMutationGuardService'
import { DEFAULT_RECORD_LOCK_SETTINGS, type RecordLockSettings } from '../lib/config'
import { emitRecordLocksEvent } from '../events'

jest.mock('../events', () => ({
  emitRecordLocksEvent: jest.fn().mockResolvedValue(undefined),
}))

const DEFAULT_SETTINGS: RecordLockSettings = {
  enabled: true,
  strategy: 'optimistic',
  timeoutSeconds: 300,
  heartbeatSeconds: 30,
  maxActiveLocksPerUser: 50,
  enabledResources: ['sales.quote'],
  allowForceUnlock: true,
  allowIncomingOverride: true,
  notifyOnConflict: true,
}

function createService(
  settings: RecordLockSettings = DEFAULT_SETTINGS,
  auditHistory?: Partial<ActionLogHistoryService> | null,
  options?: { canOverrideIncoming?: boolean },
) {
  const execute = jest.fn().mockResolvedValue([])
  const connection = { execute }
  const em = {
    findOne: jest.fn(),
    find: jest.fn(),
    count: jest.fn().mockResolvedValue(0),
    create: jest.fn(),
    persist: jest.fn(),
    flush: jest.fn(),
    transactional: jest.fn(),
    execute,
    getConnection: jest.fn(() => connection),
  } as any
  em.transactional.mockImplementation(async (cb: (tx: typeof em) => Promise<unknown>) => cb(em))

  const moduleConfigService = {
    getValue: jest.fn().mockResolvedValue(settings),
    setValue: jest.fn(),
  } as any

  const rbacService = {
    userHasAllFeatures: jest.fn().mockResolvedValue(options?.canOverrideIncoming ?? true),
    loadAcl: jest.fn(),
  } as any

  const service = new RecordLockService({
    em,
    moduleConfigService,
    resolveAuditHistory: () => auditHistory ? {
      findLatestResourceHistory: async () => null,
      findLatestActorHistory: async () => null,
      findResourceHistoryById: async () => null,
      ...auditHistory,
    } : undefined,
    rbacService,
  })
  const canReadTarget = jest.spyOn(service, 'canReadTarget').mockResolvedValue(true)
  jest.spyOn(service, 'filterTargetReaders').mockImplementation(async (input, ids) => {
    const allowed = await Promise.all(ids.map(async (userId) => await service.canReadTarget({ ...input, userId }) ? userId : null))
    return allowed.filter((userId): userId is string => userId !== null)
  })
  return {
    service,
    canReadTarget,
    em,
    moduleConfigService,
    rbacService,
  }
}

describe('record-lock settings scope', () => {
  const tenantId = '60000000-0000-4000-8000-000000000001'

  test('uses the tenant scope and supplies the built-in fallback', async () => {
    const { service, moduleConfigService } = createService()
    moduleConfigService.getValue.mockResolvedValueOnce(null)
    await expect(service.getSettings(tenantId)).resolves.toEqual(DEFAULT_RECORD_LOCK_SETTINGS)
    expect(moduleConfigService.getValue).toHaveBeenCalledWith('record_locks', 'settings', {
      defaultValue: DEFAULT_RECORD_LOCK_SETTINGS,
      scope: { tenantId },
    })
  })

  test('persists settings to the tenant scope', async () => {
    const { service, moduleConfigService } = createService()
    const settings = await service.saveSettings(DEFAULT_SETTINGS, tenantId)
    expect(moduleConfigService.setValue).toHaveBeenCalledTimes(1)
    expect(moduleConfigService.setValue).toHaveBeenCalledWith('record_locks', 'settings', settings, { tenantId })
  })

  test('returns the effective settings with their stored version', async () => {
    const { service, moduleConfigService } = createService()
    moduleConfigService.getRecord = jest.fn().mockResolvedValue({
      value: { ...DEFAULT_SETTINGS, heartbeatSeconds: 60 },
      updatedAt: '2026-11-20T10:00:00.000Z',
    })
    const record = await service.getSettingsRecord(tenantId)
    expect(record.updatedAt).toBe('2026-11-20T10:00:00.000Z')
    expect(record.settings.heartbeatSeconds).toBe(60)
    expect(moduleConfigService.getRecord).toHaveBeenCalledWith('record_locks', 'settings', { tenantId })
  })

  test('returns built-in defaults without a version when nothing is stored', async () => {
    const { service, moduleConfigService } = createService()
    moduleConfigService.getRecord = jest.fn().mockResolvedValue(null)
    await expect(service.getSettingsRecord(tenantId)).resolves.toEqual({
      settings: DEFAULT_RECORD_LOCK_SETTINGS,
      updatedAt: null,
    })
  })

  test('returns the saved version after persisting', async () => {
    const { service, moduleConfigService } = createService()
    moduleConfigService.setValue.mockResolvedValueOnce({ updatedAt: '2026-11-20T10:05:00.000Z' })
    const record = await service.saveSettingsRecord(DEFAULT_SETTINGS, tenantId)
    expect(record.updatedAt).toBe('2026-11-20T10:05:00.000Z')
    expect(moduleConfigService.setValue).toHaveBeenCalledWith('record_locks', 'settings', record.settings, { tenantId })
  })

  test('requires a tenant for persistence', async () => {
    const { service, moduleConfigService } = createService()
    await expect(service.saveSettings(DEFAULT_SETTINGS, '')).rejects.toThrow('require a tenant')
    expect(moduleConfigService.setValue).not.toHaveBeenCalled()
  })
})

function buildLock(overrides: Partial<Record<string, unknown>> = {}) {
  const now = new Date('2026-02-17T10:00:00.000Z')
  return {
    id: '10000000-0000-4000-8000-000000000001',
    resourceKind: 'sales.quote',
    resourceId: '20000000-0000-4000-8000-000000000001',
    token: '30000000-0000-4000-8000-000000000001',
    strategy: 'optimistic',
    status: 'active',
    lockedByUserId: '40000000-0000-4000-8000-000000000001',
    baseActionLogId: '50000000-0000-4000-8000-000000000001',
    lockedAt: now,
    lastHeartbeatAt: now,
    expiresAt: new Date(now.getTime() + 300000),
    tenantId: '60000000-0000-4000-8000-000000000001',
    organizationId: '70000000-0000-4000-8000-000000000001',
    ...overrides,
  }
}

describe('RecordLockService.validateMutation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('returns resourceEnabled=false when locking is disabled for resource', async () => {
    const { service } = createService({
      ...DEFAULT_SETTINGS,
      enabled: false,
      enabledResources: [],
    })

    const result = await service.validateMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
      headers: {},
    })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('Expected successful validation')
    expect(result.resourceEnabled).toBe(false)
    expect(result.lock).toBeNull()
  })

  test('returns 409 conflict when optimistic base log is stale', async () => {
    const auditHistory = {
      findResourceHistoryById: jest.fn(async (_scope: unknown, id: string) => {
        if (id === '50000000-0000-4000-8000-000000000001') {
          return {
            id,
            actorUserId: null,
            createdAt: new Date('2026-02-17T10:02:00.000Z'),
            tenantId: '60000000-0000-4000-8000-000000000001',
            organizationId: '70000000-0000-4000-8000-000000000001',
            resourceKind: 'sales.quote',
            resourceId: '20000000-0000-4000-8000-000000000001',
            snapshotAfter: { entity: { displayName: 'Acme Before' } },
            snapshotBefore: null,
            changesJson: null,
            deletedAt: null,
          }
        }

        if (id === '80000000-0000-4000-8000-000000000001') {
          return {
            id,
            actorUserId: null,
            createdAt: new Date('2026-02-17T10:02:00.000Z'),
            tenantId: '60000000-0000-4000-8000-000000000001',
            organizationId: '70000000-0000-4000-8000-000000000001',
            resourceKind: 'sales.quote',
            resourceId: '20000000-0000-4000-8000-000000000001',
            snapshotAfter: { entity: { displayName: 'Acme Incoming' } },
            snapshotBefore: { entity: { displayName: 'Acme Before' } },
            changesJson: {
              'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
            },
            deletedAt: null,
          }
        }

        return null
      }),
    }

    const { service } = createService(DEFAULT_SETTINGS, auditHistory)
    const serviceAny = service as any

    serviceAny.findActiveLock = jest.fn().mockResolvedValue(
      buildLock({ lockedByUserId: '40000000-0000-4000-8000-000000000001' }),
    )
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000001',
      actorUserId: '90000000-0000-4000-8000-000000000001',
    })
    serviceAny.createConflict = jest.fn().mockResolvedValue({
      id: 'a0000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      baseActionLogId: '50000000-0000-4000-8000-000000000001',
      incomingActionLogId: '80000000-0000-4000-8000-000000000001',
      conflictActorUserId: '40000000-0000-4000-8000-000000000001',
      incomingActorUserId: '90000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
    })

    const result = await service.validateMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
      headers: {
        token: '30000000-0000-4000-8000-000000000001',
        baseLogId: '50000000-0000-4000-8000-000000000001',
        resolution: 'normal',
      },
      mutationPayload: {
        id: '20000000-0000-4000-8000-000000000001',
        displayName: 'Acme Mine',
      },
    })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('Expected conflict result')
    expect(result.status).toBe(409)
    expect(result.code).toBe('record_lock_conflict')
    expect(result.conflict?.resolutionOptions).toEqual(['accept_mine'])
    expect(result.conflict?.changes).toEqual([
      {
        field: 'entity.displayName',
        displayValue: 'Acme Before',
        baseValue: 'Acme Before',
        incomingValue: 'Acme Incoming',
        mineValue: 'Acme Mine',
      },
    ])
    expect(serviceAny.createConflict).toHaveBeenCalledTimes(1)
  })

  test.each([
    {
      changesJson: null,
      resourceKind: 'customers.company',
      baseSnapshot: { profile: null },
      incomingSnapshot: { profile: { legalName: 'Incoming Ltd' } },
      mutationPayload: { legalName: 'My Company Ltd' },
      changes: [{ field: 'profile.legalName', baseValue: null, incomingValue: 'Incoming Ltd', mineValue: 'My Company Ltd' }],
    },
    {
      changesJson: null,
      resourceKind: 'customers.person',
      baseSnapshot: null,
      incomingSnapshot: {
        profile: { firstName: 'Incoming', alias: 'Public' },
        contacts: { alias: 'Private' },
      },
      mutationPayload: { firstName: 'My Name', alias: 'Ambiguous' },
      changes: [{ field: 'profile.firstName', baseValue: null, incomingValue: 'Incoming', mineValue: 'My Name' }],
    },
    {
      changesJson: null,
      resourceKind: 'customers.deal',
      baseSnapshot: { deal: { expectedCloseAt: new Date('2026-11-05T00:00:00Z') } },
      incomingSnapshot: { deal: { expectedCloseAt: new Date('2026-11-09T00:00:00Z') } },
      mutationPayload: { expectedCloseAt: '2026-11-12' },
      changes: [{
        field: 'deal.expectedCloseAt',
        baseValue: new Date('2026-11-05T00:00:00Z'),
        incomingValue: new Date('2026-11-09T00:00:00Z'),
        mineValue: '2026-11-12',
      }],
    },
    {
      changesJson: null,
      resourceKind: 'customers.company',
      baseSnapshot: null,
      incomingSnapshot: { profile: { legalName: 'Incoming Ltd' } },
      mutationPayload: { profile: null },
      changes: [{ field: 'profile', baseValue: null, incomingValue: { legalName: 'Incoming Ltd' }, mineValue: null }],
    },
    {
      changesJson: null,
      resourceKind: 'customers.company',
      baseSnapshot: { profile: { legalName: 'Original Ltd' } },
      incomingSnapshot: { profile: null },
      mutationPayload: { profile: null },
      changes: [{ field: 'profile.legalName', baseValue: 'Original Ltd', incomingValue: null, mineValue: null }],
    },
    {
      changesJson: null,
      resourceKind: 'customers.person',
      baseSnapshot: { entity: { name: 'Original entity' }, profile: { name: 'Original profile' } },
      incomingSnapshot: { entity: { name: 'Incoming entity' }, profile: { name: 'Incoming profile' } },
      mutationPayload: { name: 'Ambiguous' },
      changes: [
        { field: 'entity.name', baseValue: 'Original entity', incomingValue: 'Incoming entity', mineValue: 'Original entity' },
        { field: 'profile.name', baseValue: 'Original profile', incomingValue: 'Incoming profile', mineValue: 'Original profile' },
      ],
    },
    {
      changesJson: { title: { from: 'Intermediate title', to: 'Incoming title' } },
      resourceKind: 'catalog.product',
      baseSnapshot: { title: 'Original title' },
      incomingSnapshot: { title: 'Incoming title', sku: 'New SKU' },
      mutationPayload: { title: 'My title' },
      changes: [{ field: 'title', baseValue: 'Original title', incomingValue: 'Incoming title', mineValue: 'My title' }],
    },
  ])('builds accurate field-level conflicts for scoped $resourceKind writes', async ({
    resourceKind, baseSnapshot, incomingSnapshot, mutationPayload, changesJson, changes,
  }) => {
    const lock = buildLock({ resourceKind })
    const scope = {
      tenantId: lock.tenantId,
      organizationId: lock.organizationId,
      userId: lock.lockedByUserId,
      resourceKind,
      resourceId: lock.resourceId,
    }
    const baseEntry: AuditHistoryEntry = {
      id: lock.baseActionLogId,
      actorUserId: lock.lockedByUserId,
      createdAt: lock.lockedAt,
      changesJson: null,
      snapshotBefore: null,
      snapshotAfter: baseSnapshot,
    }
    const incomingEntry: AuditHistoryEntry = {
      id: '80000000-0000-4000-8000-000000000001',
      actorUserId: '90000000-0000-4000-8000-000000000001',
      createdAt: new Date('2026-11-27T10:00:00Z'),
      changesJson,
      snapshotBefore: baseSnapshot,
      snapshotAfter: incomingSnapshot,
    }
    const historyById = new Map([baseEntry, incomingEntry].map((entry) => [entry.id, entry]))
    const auditHistory = {
      findLatestResourceHistory: jest.fn().mockResolvedValue(incomingEntry),
      findResourceHistoryById: jest.fn(async (_scope: unknown, id: string) => historyById.get(id) ?? null),
    }
    const { service, em } = createService({ ...DEFAULT_SETTINGS, enabledResources: [resourceKind] }, auditHistory)
    em.find.mockResolvedValue([lock])
    em.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({
      ...data, id: 'a0000000-0000-4000-8000-000000000001',
    }))

    const result = await service.validateMutation({
      ...scope,
      method: 'PUT',
      headers: { token: lock.token, baseLogId: lock.baseActionLogId },
      mutationPayload,
    })

    expect(result).toMatchObject({
      ok: false,
      status: 409,
      code: 'record_lock_conflict',
      conflict: {
        changes: changes.map((change) => ({ ...change, displayValue: change.baseValue })),
      },
    })
  })

  test('returns 409 conflict when optimistic base log is stale from another session of same user', async () => {
    const auditHistory = {
      findResourceHistoryById: jest.fn(async (_scope: unknown, id: string) => {
        if (id === '50000000-0000-4000-8000-000000000001') {
          return {
            id,
            actorUserId: null,
            createdAt: new Date('2026-02-17T10:02:00.000Z'),
            tenantId: '60000000-0000-4000-8000-000000000001',
            organizationId: '70000000-0000-4000-8000-000000000001',
            resourceKind: 'sales.quote',
            resourceId: '20000000-0000-4000-8000-000000000001',
            snapshotAfter: { entity: { displayName: 'Acme Before' } },
            snapshotBefore: null,
            changesJson: null,
            deletedAt: null,
          }
        }

        if (id === '80000000-0000-4000-8000-000000000001') {
          return {
            id,
            actorUserId: null,
            createdAt: new Date('2026-02-17T10:02:00.000Z'),
            tenantId: '60000000-0000-4000-8000-000000000001',
            organizationId: '70000000-0000-4000-8000-000000000001',
            resourceKind: 'sales.quote',
            resourceId: '20000000-0000-4000-8000-000000000001',
            snapshotAfter: { entity: { displayName: 'Acme Incoming' } },
            snapshotBefore: { entity: { displayName: 'Acme Before' } },
            changesJson: {
              'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
            },
            deletedAt: null,
          }
        }

        return null
      }),
    }

    const { service } = createService(DEFAULT_SETTINGS, auditHistory)
    const serviceAny = service as any

    serviceAny.findActiveLock = jest.fn().mockResolvedValue(
      buildLock({ lockedByUserId: '40000000-0000-4000-8000-000000000001' }),
    )
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000001',
      actorUserId: '40000000-0000-4000-8000-000000000001',
    })
    serviceAny.createConflict = jest.fn().mockResolvedValue({
      id: 'a0000000-0000-4000-8000-000000000111',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      baseActionLogId: '50000000-0000-4000-8000-000000000001',
      incomingActionLogId: '80000000-0000-4000-8000-000000000001',
      conflictActorUserId: '40000000-0000-4000-8000-000000000001',
      incomingActorUserId: '40000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
    })

    const result = await service.validateMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
      headers: {
        token: '30000000-0000-4000-8000-000000000001',
        baseLogId: '50000000-0000-4000-8000-000000000001',
        resolution: 'normal',
      },
      mutationPayload: {
        id: '20000000-0000-4000-8000-000000000001',
        displayName: 'Acme Mine',
      },
    })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('Expected conflict result')
    expect(result.status).toBe(409)
    expect(result.code).toBe('record_lock_conflict')
    expect(serviceAny.createConflict).toHaveBeenCalledTimes(1)
  })

  test('returns 409 conflict when base log is missing but newer incoming log exists after lock start', async () => {
    const { service } = createService()
    const serviceAny = service as any

    serviceAny.findActiveLock = jest.fn().mockResolvedValue(
      buildLock({
        baseActionLogId: null,
        lockedAt: new Date('2026-02-17T10:00:00.000Z'),
        lockedByUserId: '40000000-0000-4000-8000-000000000001',
      }),
    )
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '81000000-0000-4000-8000-000000000001',
      actorUserId: '90000000-0000-4000-8000-000000000001',
      createdAt: new Date('2026-02-17T10:05:00.000Z'),
    })
    serviceAny.createConflict = jest.fn().mockResolvedValue({
      id: 'a0000000-0000-4000-8000-000000000010',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      baseActionLogId: null,
      incomingActionLogId: '81000000-0000-4000-8000-000000000001',
      conflictActorUserId: '40000000-0000-4000-8000-000000000001',
      incomingActorUserId: '90000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
    })

    const result = await service.validateMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
      headers: {
        token: '30000000-0000-4000-8000-000000000001',
        resolution: 'normal',
      },
      mutationPayload: {
        id: '20000000-0000-4000-8000-000000000001',
        dimensions: { width: 10, height: 20 },
      },
    })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('Expected conflict result')
    expect(result.status).toBe(409)
    expect(result.code).toBe('record_lock_conflict')
    expect(serviceAny.createConflict).toHaveBeenCalledTimes(1)
  })

  test('resolves existing conflict when resolution header is accept_mine', async () => {
    const { service } = createService()
    const serviceAny = service as any

    serviceAny.findActiveLock = jest.fn().mockResolvedValue(null)
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000001',
      actorUserId: '90000000-0000-4000-8000-000000000001',
    })
    serviceAny.findConflictById = jest.fn().mockResolvedValue({
      id: 'a0000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      status: 'pending',
      resolution: null,
      baseActionLogId: '50000000-0000-4000-8000-000000000001',
      incomingActionLogId: '80000000-0000-4000-8000-000000000001',
      conflictActorUserId: '40000000-0000-4000-8000-000000000001',
      incomingActorUserId: '90000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
    })
    serviceAny.resolveConflict = jest.fn().mockResolvedValue(undefined)

    const result = await service.validateMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
      headers: {
        conflictId: 'a0000000-0000-4000-8000-000000000001',
        resolution: 'accept_mine',
      },
    })

    expect(result.ok).toBe(true)
    expect(serviceAny.resolveConflict).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a0000000-0000-4000-8000-000000000001' }),
      'accept_mine',
      '40000000-0000-4000-8000-000000000001',
    )
  })

  test('auto-resolves detected conflict when keep-mine intent is provided without conflict id', async () => {
    const { service } = createService()
    const serviceAny = service as any

    serviceAny.findActiveLock = jest.fn().mockResolvedValue(
      buildLock({ lockedByUserId: '40000000-0000-4000-8000-000000000001' }),
    )
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '81000000-0000-4000-8000-000000000001',
      actorUserId: '90000000-0000-4000-8000-000000000001',
      createdAt: new Date('2026-02-17T10:05:00.000Z'),
    })
    serviceAny.findConflictById = jest.fn().mockResolvedValue(null)
    serviceAny.createConflict = jest.fn().mockResolvedValue({
      id: 'a0000000-0000-4000-8000-000000000011',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      status: 'pending',
      resolution: null,
      baseActionLogId: '50000000-0000-4000-8000-000000000001',
      incomingActionLogId: '81000000-0000-4000-8000-000000000001',
      conflictActorUserId: '40000000-0000-4000-8000-000000000001',
      incomingActorUserId: '90000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
    })
    serviceAny.resolveConflict = jest.fn().mockResolvedValue(undefined)

    const result = await service.validateMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
      headers: {
        token: '30000000-0000-4000-8000-000000000001',
        baseLogId: '50000000-0000-4000-8000-000000000001',
        resolution: 'accept_mine',
      },
      mutationPayload: {
        id: '20000000-0000-4000-8000-000000000001',
        displayName: 'Acme Mine',
      },
    })

    expect(result.ok).toBe(true)
    expect(serviceAny.createConflict).toHaveBeenCalledTimes(1)
    expect(serviceAny.resolveConflict).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a0000000-0000-4000-8000-000000000011' }),
      'accept_mine',
      '40000000-0000-4000-8000-000000000001',
    )
  })

  test('returns 409 when conflict resolution is attempted by a different user', async () => {
    const { service } = createService()
    const serviceAny = service as any

    serviceAny.findActiveLock = jest.fn().mockResolvedValue(null)
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000001',
      actorUserId: '90000000-0000-4000-8000-000000000001',
    })
    serviceAny.findConflictById = jest.fn().mockResolvedValue({
      id: 'a0000000-0000-4000-8000-000000000002',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      status: 'pending',
      resolution: null,
      baseActionLogId: '50000000-0000-4000-8000-000000000001',
      incomingActionLogId: '80000000-0000-4000-8000-000000000001',
      conflictActorUserId: '40000000-0000-4000-8000-000000000099',
      incomingActorUserId: '90000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
    })
    serviceAny.toConflictPayload = jest.fn().mockResolvedValue({
      id: 'a0000000-0000-4000-8000-000000000002',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      baseActionLogId: '50000000-0000-4000-8000-000000000001',
      incomingActionLogId: '80000000-0000-4000-8000-000000000001',
      resolutionOptions: ['accept_mine'],
      changes: [],
    })
    serviceAny.resolveConflict = jest.fn().mockResolvedValue(undefined)

    const result = await service.validateMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
      headers: {
        conflictId: 'a0000000-0000-4000-8000-000000000002',
        resolution: 'accept_mine',
      },
      mutationPayload: {
        id: '20000000-0000-4000-8000-000000000001',
        displayName: 'Acme Mine',
      },
    })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('Expected conflict failure')
    expect(result.status).toBe(409)
    expect(result.code).toBe('record_lock_conflict')
    expect(serviceAny.resolveConflict).not.toHaveBeenCalled()
    expect(serviceAny.toConflictPayload).toHaveBeenCalledTimes(1)
  })
})

describe('RecordLockService.acquire', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test.each(['optimistic', 'pessimistic'] as const)('denies unreadable targets before accessing %s lock state', async (strategy) => {
    const { service, em, moduleConfigService, canReadTarget } = createService({ ...DEFAULT_SETTINGS, strategy })
    canReadTarget.mockResolvedValue(false)
    const { tenantId, organizationId, resourceKind, resourceId, lockedByUserId } = buildLock()

    await expect(service.acquire({ tenantId, organizationId, resourceKind, resourceId, userId: lockedByUserId }))
      .resolves.toMatchObject({ ok: false, status: 404, code: 'record_not_found', lock: null })

    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
    expect(em.find).not.toHaveBeenCalled()
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.transactional).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(emitRecordLocksEvent).not.toHaveBeenCalled()
  })

  test('allows optimistic participant join when another user is already active', async () => {
    const { service, em } = createService({
      ...DEFAULT_SETTINGS,
      strategy: 'optimistic',
    })
    const serviceAny = service as any

    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue(null)
    const competingLock = buildLock({
      strategy: 'optimistic',
      id: '10000000-0000-4000-8000-000000000099',
      lockedByUserId: '40000000-0000-4000-8000-000000000099',
    })
    const joinedLock = buildLock({
      strategy: 'optimistic',
      id: '10000000-0000-4000-8000-000000000088',
      lockedByUserId: '40000000-0000-4000-8000-000000000001',
      token: '30000000-0000-4000-8000-000000000088',
    })
    em.find
      .mockResolvedValueOnce([competingLock])
      .mockResolvedValueOnce([competingLock])
      .mockResolvedValueOnce([competingLock, joinedLock])
    em.create.mockReturnValue(joinedLock)
    em.flush.mockResolvedValue(undefined)

    const result = await service.acquire({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
    })

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('Expected successful result')
    expect(result.acquired).toBe(true)
    expect(result.lock).toBeTruthy()
    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.participant.joined',
      expect.objectContaining({
        joinedUserId: '40000000-0000-4000-8000-000000000001',
      }),
      { tenantId: '60000000-0000-4000-8000-000000000001', organizationId: '70000000-0000-4000-8000-000000000001' },
    )
  })

  test('returns competing lock when create races on active-scope unique index', async () => {
    const { service, em } = createService({
      ...DEFAULT_SETTINGS,
      strategy: 'pessimistic',
    })
    const serviceAny = service as any

    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue(null)
    serviceAny.findActiveLock = jest.fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(buildLock({
        strategy: 'pessimistic',
        lockedByUserId: '40000000-0000-4000-8000-000000000099',
        token: '30000000-0000-4000-8000-000000000099',
      }))

    em.create.mockReturnValue(buildLock({
      strategy: 'pessimistic',
      lockedByUserId: '40000000-0000-4000-8000-000000000001',
    }))
    em.flush.mockRejectedValueOnce(Object.assign(
      new Error('duplicate key value violates unique constraint "record_locks_active_scope_org_unique"'),
      {
        code: '23505',
        constraint: 'record_locks_active_scope_org_unique',
      },
    ))

    const result = await service.acquire({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
    })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('Expected lock collision result')
    expect(result.status).toBe(423)
    expect(result.code).toBe('record_locked')
    expect(result.lock?.lockedByUserId).toBe('40000000-0000-4000-8000-000000000099')
    expect(serviceAny.findActiveLock).toHaveBeenCalledTimes(3)
    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.lock.contended',
      expect.objectContaining({
        lockedByUserId: '40000000-0000-4000-8000-000000000099',
        attemptedByUserId: '40000000-0000-4000-8000-000000000001',
      }),
      { tenantId: '60000000-0000-4000-8000-000000000001', organizationId: '70000000-0000-4000-8000-000000000001' },
    )
  })

  test('locks quota through the transaction manager before rejecting a reached quota', async () => {
    const cappedSettings = {
      ...DEFAULT_SETTINGS,
      strategy: 'pessimistic',
      maxActiveLocksPerUser: 2,
    } as RecordLockSettings & { maxActiveLocksPerUser: number }
    const { service, em } = createService(cappedSettings)
    const transactionExecute = jest.fn().mockResolvedValue([])
    em.transactional.mockImplementation(async (callback: (transaction: typeof em) => Promise<unknown>) => callback({
      ...em,
      execute: transactionExecute,
      getConnection: () => { throw new Error('[internal] Transaction must retain its existing connection') },
    }))
    const serviceAny = service as any

    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue(null)
    em.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
    em.count.mockResolvedValueOnce(2)
    em.create.mockReturnValue(buildLock({
      strategy: 'pessimistic',
      lockedByUserId: '40000000-0000-4000-8000-000000000001',
    }))
    em.flush.mockResolvedValue(undefined)

    const result = await service.acquire({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000099',
    })

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('Expected quota failure')
    expect(result.status).toBe(429)
    expect(result.code).toBe('record_lock_quota_exceeded')
    expect(result.error).toBe('Active record lock limit reached')
    expect(result.lock).toBeNull()
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(transactionExecute).toHaveBeenCalledWith(
      'select pg_advisory_xact_lock(hashtext(?))',
      ['record_locks:quota:60000000-0000-4000-8000-000000000001:70000000-0000-4000-8000-000000000001:40000000-0000-4000-8000-000000000001'],
    )
    expect(em.count).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({
        tenantId: '60000000-0000-4000-8000-000000000001',
        organizationId: '70000000-0000-4000-8000-000000000001',
        lockedByUserId: '40000000-0000-4000-8000-000000000001',
        status: 'active',
        deletedAt: null,
        expiresAt: { $gt: expect.any(Date) },
      }),
    )
    expect(em.persist).not.toHaveBeenCalled()
  })
})

describe('RecordLockService.release', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('resolves pending conflict as accept_incoming and returns conflictResolved=true', async () => {
    const { service } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any

    const lock = buildLock({
      lockedByUserId: '40000000-0000-4000-8000-000000000001',
      token: '30000000-0000-4000-8000-000000000001',
      status: 'active',
    })

    const conflict = {
      id: 'a0000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      status: 'pending',
      resolution: null,
      baseActionLogId: '50000000-0000-4000-8000-000000000001',
      incomingActionLogId: '80000000-0000-4000-8000-000000000001',
      conflictActorUserId: '40000000-0000-4000-8000-000000000001',
      incomingActorUserId: '90000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
    }

    serviceAny.findOwnedLockByToken = jest.fn().mockResolvedValue(lock)
    serviceAny.findConflictById = jest.fn().mockResolvedValue(conflict)
    serviceAny.resolveConflict = jest.fn().mockResolvedValue(undefined)

    const result = await service.release({
      token: '30000000-0000-4000-8000-000000000001',
      reason: 'conflict_resolved',
      conflictId: 'a0000000-0000-4000-8000-000000000001',
      resolution: 'accept_incoming',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
    })

    expect(result).toEqual({
      ok: true,
      released: true,
      conflictResolved: true,
    })
    expect(serviceAny.resolveConflict).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a0000000-0000-4000-8000-000000000001' }),
      'accept_incoming',
      '40000000-0000-4000-8000-000000000001',
    )
  })

  test('resolves pending conflict as accept_incoming without lock token', async () => {
    const { service } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any

    const conflict = {
      id: 'a0000000-0000-4000-8000-000000000002',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      status: 'pending',
      resolution: null,
      baseActionLogId: '50000000-0000-4000-8000-000000000001',
      incomingActionLogId: '80000000-0000-4000-8000-000000000001',
      conflictActorUserId: '40000000-0000-4000-8000-000000000001',
      incomingActorUserId: '90000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
    }

    serviceAny.findConflictById = jest.fn().mockResolvedValue(conflict)
    serviceAny.resolveConflict = jest.fn().mockResolvedValue(undefined)
    serviceAny.findOwnedLockByToken = jest.fn()

    const result = await service.release({
      reason: 'conflict_resolved',
      conflictId: 'a0000000-0000-4000-8000-000000000002',
      resolution: 'accept_incoming',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
    })

    expect(result).toEqual({
      ok: true,
      released: false,
      conflictResolved: true,
    })
    expect(serviceAny.resolveConflict).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'a0000000-0000-4000-8000-000000000002' }),
      'accept_incoming',
      '40000000-0000-4000-8000-000000000001',
    )
    expect(serviceAny.findOwnedLockByToken).not.toHaveBeenCalled()
  })
})

describe('RecordLockService.emitIncomingChangesNotificationAfterMutation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('emits incoming-changes event using actor fallback log when latest log belongs to another actor', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any
    em.find.mockResolvedValue([
      buildLock({
        lockedByUserId: '40000000-0000-4000-8000-000000000001',
        lockedAt: new Date('2026-02-17T10:00:00.000Z'),
        baseActionLogId: '50000000-0000-4000-8000-000000000001',
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ])
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000099',
      actorUserId: '90000000-0000-4000-8000-000000000099',
      changesJson: null,
      createdAt: new Date('2026-02-17T10:02:00.000Z'),
    })
    serviceAny.findLatestActionLogByActor = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000001',
      actorUserId: '90000000-0000-4000-8000-000000000001',
      changesJson: null,
      snapshotBefore: { entity: { displayName: 'Acme Before' } },
      snapshotAfter: { entity: { displayName: 'Acme Incoming' } },
      createdAt: new Date('2026-02-17T10:01:00.000Z'),
    })

    await service.emitIncomingChangesNotificationAfterMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '90000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
    })

    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.incoming_changes.available',
      expect.objectContaining({
        incomingActorUserId: '90000000-0000-4000-8000-000000000001',
        incomingActionLogId: '80000000-0000-4000-8000-000000000001',
        recipientUserIds: ['40000000-0000-4000-8000-000000000001'],
        changedFields: expect.stringContaining('Display Name'),
      }),
      { tenantId: '60000000-0000-4000-8000-000000000001', organizationId: '70000000-0000-4000-8000-000000000001' },
    )
  })

  test('emits incoming-changes event from normalized action log changes', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any
    em.find.mockResolvedValue([
      buildLock({
        lockedByUserId: '40000000-0000-4000-8000-000000000001',
        lockedAt: new Date('2026-02-17T10:00:00.000Z'),
        baseActionLogId: '50000000-0000-4000-8000-000000000001',
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ])
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000099',
      actorUserId: '90000000-0000-4000-8000-000000000099',
      changesJson: null,
      createdAt: new Date('2026-02-17T10:02:00.000Z'),
    })
    serviceAny.findLatestActionLogByActor = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000001',
      actorUserId: '90000000-0000-4000-8000-000000000001',
      changesJson: {
        'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
      },
      createdAt: new Date('2026-02-17T10:01:00.000Z'),
    })

    await service.emitIncomingChangesNotificationAfterMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '90000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
    })

    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.incoming_changes.available',
      expect.objectContaining({
        incomingActorUserId: '90000000-0000-4000-8000-000000000001',
        incomingActionLogId: '80000000-0000-4000-8000-000000000001',
        recipientUserIds: ['40000000-0000-4000-8000-000000000001'],
        changedFields: expect.stringContaining('Display Name'),
        changedRowsJson: expect.stringContaining('Acme Incoming'),
      }),
      { tenantId: '60000000-0000-4000-8000-000000000001', organizationId: '70000000-0000-4000-8000-000000000001' },
    )
  })

  test('emits incoming-changes event using latest log when actor lookup is unavailable', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any
    em.find.mockResolvedValue([
      buildLock({
        lockedByUserId: '40000000-0000-4000-8000-000000000001',
        lockedAt: new Date('2026-02-17T10:00:00.000Z'),
        baseActionLogId: '50000000-0000-4000-8000-000000000001',
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ])
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000777',
      actorUserId: '90000000-0000-4000-8000-000000000777',
      changesJson: {
        'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
      },
      createdAt: new Date('2026-02-17T10:03:00.000Z'),
    })
    serviceAny.findLatestActionLogByActor = jest.fn().mockResolvedValue(null)

    await service.emitIncomingChangesNotificationAfterMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '90000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
    })

    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.incoming_changes.available',
      expect.objectContaining({
        incomingActorUserId: '90000000-0000-4000-8000-000000000001',
        incomingActionLogId: '80000000-0000-4000-8000-000000000777',
        recipientUserIds: ['40000000-0000-4000-8000-000000000001'],
      }),
      { tenantId: '60000000-0000-4000-8000-000000000001', organizationId: '70000000-0000-4000-8000-000000000001' },
    )
  })

  test('emits incoming-changes event even when action log cannot be resolved', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any

    em.find.mockResolvedValue([
      buildLock({
        lockedByUserId: '40000000-0000-4000-8000-000000000001',
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ])
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue(null)
    serviceAny.findLatestActionLogByActor = jest.fn().mockResolvedValue(null)

    await service.emitIncomingChangesNotificationAfterMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '90000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
    })

    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.incoming_changes.available',
      expect.objectContaining({
        incomingActorUserId: '90000000-0000-4000-8000-000000000001',
        incomingActionLogId: null,
        recipientUserIds: ['40000000-0000-4000-8000-000000000001'],
        changedFields: '-',
      }),
      { tenantId: '60000000-0000-4000-8000-000000000001', organizationId: '70000000-0000-4000-8000-000000000001' },
    )
  })

  const authorizedOrganizationId = '70000000-0000-4000-8000-000000000001'
  const recipient = '40000000-0000-4000-8000-000000000001'
  const mutation = {
    tenantId: '60000000-0000-4000-8000-000000000001',
    userId: '90000000-0000-4000-8000-000000000001',
    resourceKind: 'sales.quote',
    resourceId: '20000000-0000-4000-8000-000000000001',
    method: 'PUT' as const,
  }
  const authorizedTenantScope: OrganizationScope = {
    tenantId: mutation.tenantId,
    selectedId: null,
    allowedIds: [authorizedOrganizationId],
    filterIds: [authorizedOrganizationId],
  }

  test.each([
    ['readable target', true, true],
    ['unreadable target', true, false],
    ['unknown audit organization', false, false],
  ])('checks recipient access in the exact audit organization after fallback (%s)', async (_scenario, scopeFound, canRead) => {
    const log: AuditHistoryEntry = {
      id: '80000000-0000-4000-8000-000000000555',
      actorUserId: mutation.userId,
      changesJson: { 'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' } },
      snapshotBefore: null,
      snapshotAfter: null,
      createdAt: new Date('2026-02-17T10:04:00.000Z'),
    }
    const history = {
      findLatestResourceHistory: jest.fn().mockResolvedValue(null),
      findLatestActorHistory: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(log),
      findResourceHistoryById: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(scopeFound ? log : null),
    }
    const { service, em, canReadTarget } = createService(DEFAULT_SETTINGS, history)
    em.find.mockResolvedValueOnce([]).mockResolvedValueOnce([buildLock({ lockedByUserId: recipient })])
    canReadTarget.mockResolvedValue(canRead)

    await service.emitIncomingChangesNotificationAfterMutation({
      ...mutation, organizationId: null, organizationScope: authorizedTenantScope,
    })

    const exact = expect.objectContaining({ organization: { mode: 'exact', organizationId: null } })
    const fallback = expect.objectContaining({
      organization: { mode: 'tenant-level-fallback', organizationIds: [authorizedOrganizationId] },
    })
    expect(history.findLatestResourceHistory).toHaveBeenNthCalledWith(1, exact)
    expect(history.findLatestResourceHistory).toHaveBeenNthCalledWith(2, fallback)
    expect(history.findLatestActorHistory).toHaveBeenNthCalledWith(1, exact, mutation.userId)
    expect(history.findLatestActorHistory).toHaveBeenNthCalledWith(2, fallback, mutation.userId)
    expect(history.findResourceHistoryById).toHaveBeenNthCalledWith(1, exact, log.id)
    expect(history.findResourceHistoryById).toHaveBeenNthCalledWith(2, expect.objectContaining({
      organization: { mode: 'exact', organizationId: authorizedOrganizationId },
    }), log.id)
    if (!scopeFound) {
      expect(canReadTarget).not.toHaveBeenCalled()
      expect(emitRecordLocksEvent).not.toHaveBeenCalled()
      return
    }
    expect(canReadTarget).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: authorizedOrganizationId,
      userId: recipient,
    }))
    if (!canRead) {
      expect(emitRecordLocksEvent).not.toHaveBeenCalled()
      return
    }
    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.incoming_changes.available',
      expect.objectContaining({
        organizationId: authorizedOrganizationId,
        recipientUserIds: [recipient],
        incomingActionLogId: log.id,
        changedFields: 'Display Name',
        changedRowsJson: expect.stringContaining('Acme Incoming'),
      }),
      { tenantId: null, organizationId: null },
    )
  })

  test('suppresses incoming changes for an unreadable target discovered by lock fallback', async () => {
    const { service, em, canReadTarget } = createService()
    const lock = buildLock({ expiresAt: new Date(Date.now() + 60_000) })
    em.find.mockResolvedValueOnce([]).mockResolvedValueOnce([lock])
    canReadTarget.mockResolvedValue(false)

    await service.emitIncomingChangesNotificationAfterMutation({
      tenantId: lock.tenantId,
      organizationId: '70000000-0000-4000-8000-000000000777',
      userId: '90000000-0000-4000-8000-000000000001',
      resourceKind: lock.resourceKind,
      resourceId: lock.resourceId,
      method: 'PUT',
    })

    expect(canReadTarget).toHaveBeenCalledWith(expect.objectContaining({
      organizationId: '70000000-0000-4000-8000-000000000777',
      userId: lock.lockedByUserId,
    }))
    expect(emitRecordLocksEvent).not.toHaveBeenCalled()
  })

  test.each<[string, string | null, OrganizationScope | undefined]>([
    ['exact organization', authorizedOrganizationId, { ...authorizedTenantScope, selectedId: authorizedOrganizationId }],
    ['null without authorization', null, undefined],
    ['empty scope', null, { ...authorizedTenantScope, allowedIds: [], filterIds: [] }],
    ['unauthorized selection', null, { ...authorizedTenantScope, selectionRejected: true }],
    ['another tenant', null, { ...authorizedTenantScope, tenantId: 'other-tenant' }],
  ])('leaves enrichment empty after a scoped miss (%s)', async (_name, organizationId, organizationScope) => {
    const history = {
      findLatestResourceHistory: jest.fn().mockResolvedValue(null),
      findLatestActorHistory: jest.fn().mockResolvedValue(null),
    }
    const { service, em } = createService(DEFAULT_SETTINGS, history)
    em.find.mockResolvedValueOnce([]).mockResolvedValueOnce([buildLock({ lockedByUserId: recipient })])

    await service.emitIncomingChangesNotificationAfterMutation({ ...mutation, organizationId, organizationScope })

    const exact = { mode: 'exact', organizationId }
    for (const [query] of [...history.findLatestResourceHistory.mock.calls, ...history.findLatestActorHistory.mock.calls]) {
      expect(query.organization).toEqual(exact)
    }
    expect(history.findLatestResourceHistory.mock.calls.length).toBeLessThanOrEqual(1)
    expect(history.findLatestActorHistory.mock.calls.length).toBeLessThanOrEqual(1)
    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.incoming_changes.available',
      expect.objectContaining({
        recipientUserIds: [recipient],
        incomingActionLogId: null,
        changedFields: '-',
        changedRowsJson: '',
      }),
      { tenantId: organizationId ? mutation.tenantId : null, organizationId },
    )
  })

  test('emits incoming-changes event for recent lock owner when active lock list is empty', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any

    em.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        buildLock({
          status: 'released',
          lockedByUserId: '40000000-0000-4000-8000-000000000001',
          updatedAt: new Date('2026-02-17T10:04:30.000Z'),
          expiresAt: new Date(Date.now() + 86_400_000),
        }),
      ])

    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000557',
      actorUserId: '90000000-0000-4000-8000-000000000001',
      changesJson: {
        'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
      },
      createdAt: new Date('2026-02-17T10:05:00.000Z'),
    })
    serviceAny.findLatestActionLogByActor = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000557',
      actorUserId: '90000000-0000-4000-8000-000000000001',
      changesJson: {
        'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
      },
      createdAt: new Date('2026-02-17T10:05:00.000Z'),
    })

    await service.emitIncomingChangesNotificationAfterMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '90000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
    })

    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.incoming_changes.available',
      expect.objectContaining({
        recipientUserIds: ['40000000-0000-4000-8000-000000000001'],
        incomingActionLogId: '80000000-0000-4000-8000-000000000557',
      }),
      { tenantId: '60000000-0000-4000-8000-000000000001', organizationId: '70000000-0000-4000-8000-000000000001' },
    )
  })

  test('emits incoming-changes event for previous owner when active lock belongs to mutation actor', async () => {
    const { service, em } = createService({
      ...DEFAULT_SETTINGS,
      strategy: 'pessimistic',
    })
    const serviceAny = service as any

    serviceAny.findActiveLocks = jest.fn().mockResolvedValue([
      buildLock({
        lockedByUserId: '90000000-0000-4000-8000-000000000001',
        status: 'active',
      }),
    ])
    em.find.mockResolvedValue([
      buildLock({
        status: 'force_released',
        lockedByUserId: '40000000-0000-4000-8000-000000000001',
        updatedAt: new Date('2026-02-17T10:04:30.000Z'),
        expiresAt: new Date(Date.now() + 86_400_000),
      }),
    ])
    serviceAny.findLatestActionLog = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000558',
      actorUserId: '90000000-0000-4000-8000-000000000001',
      changesJson: {
        'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
      },
      createdAt: new Date('2026-02-17T10:05:00.000Z'),
    })
    serviceAny.findLatestActionLogByActor = jest.fn().mockResolvedValue({
      id: '80000000-0000-4000-8000-000000000558',
      actorUserId: '90000000-0000-4000-8000-000000000001',
      changesJson: {
        'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
      },
      createdAt: new Date('2026-02-17T10:05:00.000Z'),
    })

    await service.emitIncomingChangesNotificationAfterMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '90000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
    })

    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.incoming_changes.available',
      expect.objectContaining({
        recipientUserIds: ['40000000-0000-4000-8000-000000000001'],
        incomingActorUserId: '90000000-0000-4000-8000-000000000001',
        incomingActionLogId: '80000000-0000-4000-8000-000000000558',
      }),
      { tenantId: '60000000-0000-4000-8000-000000000001', organizationId: '70000000-0000-4000-8000-000000000001' },
    )
  })
})

describe('RecordLockService.heartbeat', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('does not renew an existing session after target access is revoked', async () => {
    const { service, em, canReadTarget } = createService()
    canReadTarget.mockResolvedValue(false)
    const { token, tenantId, organizationId, resourceKind, resourceId, lockedByUserId } = buildLock()

    await expect(service.heartbeat({ token, tenantId, organizationId, resourceKind, resourceId, userId: lockedByUserId }))
      .resolves.toEqual({ ok: true, expiresAt: null })

    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  test('refreshes heartbeat and expiration for active owned lock', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any
    const lock = buildLock({
      expiresAt: new Date(Date.now() + 60_000),
      lastHeartbeatAt: new Date(Date.now() - 60_000),
    })
    serviceAny.findOwnedLockByToken = jest.fn().mockResolvedValue(lock)

    const result = await service.heartbeat({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      token: '30000000-0000-4000-8000-000000000001',
    })

    expect(result.ok).toBe(true)
    expect(result.expiresAt).toEqual(expect.any(String))
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  test('expires and releases stale lock on heartbeat', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any
    const lock = buildLock({
      expiresAt: new Date(Date.now() - 60_000),
      releaseReason: null,
      releasedAt: null,
      releasedByUserId: null,
      status: 'active',
    })
    serviceAny.findOwnedLockByToken = jest.fn().mockResolvedValue(lock)

    const result = await service.heartbeat({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      token: '30000000-0000-4000-8000-000000000001',
    })

    expect(result.ok).toBe(true)
    expect(result.expiresAt).toBeNull()
    expect(lock.status).toBe('expired')
    expect(lock.releaseReason).toBe('expired')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })
})

describe('RecordLockService.forceRelease', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('returns record_not_found without reading locks when target is unreadable', async () => {
    const { service, canReadTarget, moduleConfigService } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any
    canReadTarget.mockResolvedValue(false)
    serviceAny.findActiveLocks = jest.fn()

    const result = await service.forceRelease({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      reason: 'manual',
    })

    expect(result).toEqual({ ok: true, released: false, lock: null, code: 'record_not_found' })
    expect(moduleConfigService.getValue).not.toHaveBeenCalled()
    expect(serviceAny.findActiveLocks).not.toHaveBeenCalled()
  })

  test('returns unreleased when user does not have force release feature', async () => {
    const { service, rbacService } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any
    rbacService.userHasAllFeatures.mockResolvedValue(false)
    serviceAny.findActiveLocks = jest.fn()

    const result = await service.forceRelease({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      reason: 'manual',
    })

    expect(result).toEqual({ ok: true, released: false, lock: null })
    expect(serviceAny.findActiveLocks).not.toHaveBeenCalled()
  })

  test('force releases oldest active lock when user has permission', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any
    const oldest = buildLock({
      id: '10000000-0000-4000-8000-000000000001',
      lockedByUserId: '50000000-0000-4000-8000-000000000001',
      lockedAt: new Date('2026-02-17T09:50:00.000Z'),
      createdAt: new Date('2026-02-17T09:50:00.000Z'),
      expiresAt: new Date(Date.now() + 300_000),
      status: 'active',
      releaseReason: null,
      releasedAt: null,
      releasedByUserId: null,
    })
    const newer = buildLock({
      id: '10000000-0000-4000-8000-000000000002',
      token: '30000000-0000-4000-8000-000000000002',
      lockedByUserId: '60000000-0000-4000-8000-000000000001',
      lockedAt: new Date('2026-02-17T09:55:00.000Z'),
      createdAt: new Date('2026-02-17T09:55:00.000Z'),
      expiresAt: new Date(Date.now() + 300_000),
      status: 'active',
    })
    serviceAny.findActiveLocks = jest.fn().mockResolvedValue([newer, oldest])

    const result = await service.forceRelease({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      reason: 'manual',
    })

    expect(result.ok).toBe(true)
    expect(result.released).toBe(true)
    expect(oldest.status).toBe('force_released')
    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.lock.force_released',
      expect.objectContaining({
        lockId: oldest.id,
        releasedByUserId: '40000000-0000-4000-8000-000000000001',
      }),
      { tenantId: '60000000-0000-4000-8000-000000000001', organizationId: '70000000-0000-4000-8000-000000000001' },
    )
  })
})

describe('RecordLockService.resolveConflictById', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('does not resolve keep-mine conflict without override feature', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS, null, { canOverrideIncoming: false })
    const serviceAny = service as any
    em.findOne.mockResolvedValue({
      id: 'a0000000-0000-4000-8000-000000000001',
      status: 'pending',
      conflictActorUserId: '40000000-0000-4000-8000-000000000001',
    })
    serviceAny.resolveConflict = jest.fn()

    const resolved = await service.resolveConflictById({
      conflictId: 'a0000000-0000-4000-8000-000000000001',
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resolution: 'accept_mine',
    })

    expect(resolved).toBe(false)
    expect(serviceAny.resolveConflict).not.toHaveBeenCalled()
  })

  test('resolves accept_incoming conflict for actor', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS, null, { canOverrideIncoming: false })
    const serviceAny = service as any
    const conflict = {
      id: 'a0000000-0000-4000-8000-000000000002',
      status: 'pending',
      conflictActorUserId: '40000000-0000-4000-8000-000000000001',
    }
    em.findOne.mockResolvedValue(conflict)
    serviceAny.resolveConflict = jest.fn().mockResolvedValue(undefined)

    const resolved = await service.resolveConflictById({
      conflictId: conflict.id,
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000001',
      userId: '40000000-0000-4000-8000-000000000001',
      resolution: 'accept_incoming',
    })

    expect(resolved).toBe(true)
    expect(serviceAny.resolveConflict).toHaveBeenCalledWith(
      conflict,
      'accept_incoming',
      '40000000-0000-4000-8000-000000000001',
    )
  })
})

describe('RecordLockService without the audit history provider', () => {
  test('validates a live scope without querying audit persistence', async () => {
    const { service, em } = createService()
    const lock = buildLock({ expiresAt: new Date(Date.now() + 60_000) })
    em.find.mockResolvedValue([lock])

    await expect(service.validateMutation({
      tenantId: lock.tenantId,
      organizationId: lock.organizationId,
      userId: lock.lockedByUserId,
      resourceKind: lock.resourceKind,
      resourceId: lock.resourceId,
      method: 'PUT',
      headers: { token: lock.token },
    })).resolves.toMatchObject({
      ok: true,
      latestActionLogId: null,
      lock: { id: lock.id },
    })
  })
})

describe('RecordLockService when audit history fails', () => {
  function guardFor(service: RecordLockService) {
    return createRecordLockCrudMutationGuardService(service, {
      validateMutation: jest.fn().mockResolvedValue({ ok: true, shouldRunAfterSuccess: false }),
      afterMutationSuccess: jest.fn(),
    }, { envValue: 'on' })
  }

  function lockMutationScope(lock: ReturnType<typeof buildLock>) {
    return {
      tenantId: lock.tenantId,
      organizationId: lock.organizationId,
      userId: lock.lockedByUserId,
      resourceKind: lock.resourceKind,
      resourceId: lock.resourceId,
    }
  }

  test('refuses acquisition and mutation against a competing pessimistic lock without reading history', async () => {
    const findLatestResourceHistory = jest.fn().mockRejectedValue(new Error('raw database error'))
    const { service, em } = createService({ ...DEFAULT_SETTINGS, strategy: 'pessimistic' }, { findLatestResourceHistory })
    const active = buildLock({ strategy: 'pessimistic', expiresAt: new Date(Date.now() + 60_000) })
    em.find.mockResolvedValue([active])
    const scope = { ...lockMutationScope(active), userId: '90000000-0000-4000-8000-000000000001' }

    await expect(service.acquire(scope)).resolves.toMatchObject({ ok: false, status: 423, code: 'record_locked' })
    await expect(guardFor(service).validateMutation({
      ...scope,
      operation: 'update',
      requestMethod: 'PUT',
      requestHeaders: new Headers(),
    })).resolves.toMatchObject({ ok: false, status: 423, body: { code: 'record_locked' } })
    expect(findLatestResourceHistory).not.toHaveBeenCalled()
  })

  test.each(['base log header', 'active lock'])(
    'returns a sanitized failure when it cannot check a legacy %s after the OSS floor passes',
    async (evidence) => {
      const findLatestResourceHistory = jest.fn().mockRejectedValue(new Error('raw database error'))
      const { service, em } = createService(DEFAULT_SETTINGS, { findLatestResourceHistory })
      const lock = buildLock({ expiresAt: new Date(Date.now() + 60_000) })
      const headers = new Headers()
      if (evidence === 'base log header') headers.set('x-om-record-lock-base-log-id', lock.baseActionLogId)
      else em.find.mockResolvedValue([lock])

      await expect(guardFor(service).validateMutation({
        ...lockMutationScope(lock),
        operation: 'update',
        requestMethod: 'PUT',
        requestHeaders: headers,
      })).resolves.toEqual({
        ok: false,
        status: 503,
        body: { error: 'Internal server error' },
      })
      expect(findLatestResourceHistory).toHaveBeenCalledTimes(1)
    },
  )

  test('keeps the stale-base refusal when conflict detail reads fail', async () => {
    const lock = buildLock()
    const incomingId = '80000000-0000-4000-8000-000000000001'
    const findResourceHistoryById = jest.fn().mockRejectedValue(new Error('raw database error'))
    const { service, em } = createService(DEFAULT_SETTINGS, {
      findLatestResourceHistory: jest.fn().mockResolvedValue({
        id: incomingId,
        actorUserId: '90000000-0000-4000-8000-000000000001',
        createdAt: new Date(),
        changesJson: null,
        snapshotBefore: null,
        snapshotAfter: null,
      }),
      findResourceHistoryById,
    })
    em.create.mockImplementation((_entity: unknown, value: Record<string, unknown>) => ({
      ...value, id: 'a0000000-0000-4000-8000-000000000001',
    }))

    await expect(guardFor(service).validateMutation({
      ...lockMutationScope(lock),
      operation: 'update',
      requestMethod: 'PUT',
      requestHeaders: new Headers({ 'x-om-record-lock-base-log-id': lock.baseActionLogId }),
    })).resolves.toMatchObject({
      ok: false,
      status: 409,
      body: { code: 'record_lock_conflict', conflict: { incomingActionLogId: incomingId, changes: [] } },
    })
    expect(findResourceHistoryById).toHaveBeenCalledTimes(2)
  })
})

describe('legacy Record Locks construction with a bound Audit Logs owner', () => {
  test.each(['omitted', 'null', 'explicitly unavailable'] as const)('honors %s legacy provider input', async (mode) => {
    const lock = buildLock()
    const entry: AuditHistoryEntry = {
      id: '80000000-0000-4000-8000-000000000001',
      actorUserId: lock.lockedByUserId,
      createdAt: lock.lockedAt,
      changesJson: null,
      snapshotBefore: null,
      snapshotAfter: null,
    }
    const findLatestResourceHistory = jest.fn(async () => entry)
    const scope = createContainer().register({
      actionLogHistoryService: asValue({
        findLatestResourceHistory,
        findLatestActorHistory: jest.fn(),
        findResourceHistoryById: jest.fn(),
      }),
    })
    const { em, moduleConfigService, rbacService } = createService()
    em.find.mockResolvedValue([])
    em.create.mockImplementation((_entity: unknown, value: Record<string, unknown>) => ({
      ...value, id: 'a0000000-0000-4000-8000-000000000001',
    }))
    const service = new RecordLockService({
      em, moduleConfigService, rbacService,
      ...(mode === 'null' ? { actionLogService: null } : {}),
      ...(mode === 'explicitly unavailable' ? { resolveAuditHistory: () => undefined } : {}),
    })

    const result = await runWithRequestScopeContainer(scope, () => service.validateMutation({
      tenantId: lock.tenantId,
      organizationId: lock.organizationId,
      resourceKind: lock.resourceKind,
      resourceId: lock.resourceId,
      userId: lock.lockedByUserId,
      headers: { baseLogId: lock.baseActionLogId },
      method: 'PUT',
    }))
    const registered = mode !== 'explicitly unavailable'
    expect(result).toMatchObject(registered
      ? { ok: false, status: 409, conflict: { incomingActionLogId: entry.id } }
      : { ok: true, latestActionLogId: null })
    expect(findLatestResourceHistory).toHaveBeenCalledTimes(registered ? 1 : 0)
    await scope.dispose()
  })
})

describe('post-mutation lock ownership for API keys (#8884)', () => {
  it('does not query user-owned locks using an API-key subject', async () => {
    const { service, em } = createService()
    await service.releaseAfterMutation({
      tenantId: '11111111-1111-4111-8111-111111111111',
      organizationId: '22222222-2222-4222-8222-222222222222',
      userId: 'api_key:33333333-3333-4333-8333-333333333333',
      resourceKind: 'sales.quote',
      resourceId: '44444444-4444-4444-8444-444444444444',
    })
    expect(em.findOne).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })
})

describe('consecutive catalog product saves with Enterprise Record Locks (#8070)', () => {
  it('releases the user active lock on save even when the mutation header carried a rotated token', async () => {
    const activeLock = buildLock({
      resourceKind: 'catalog.product',
      token: 'rotated-token',
      baseActionLogId: 'log-1',
    })
    const { service, em } = createService({ ...DEFAULT_SETTINGS, enabledResources: ['*'] })
    em.findOne
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(activeLock)

    await service.releaseAfterMutation({
      tenantId: activeLock.tenantId,
      organizationId: activeLock.organizationId,
      userId: activeLock.lockedByUserId,
      resourceKind: activeLock.resourceKind,
      resourceId: activeLock.resourceId,
      token: 'stale-token',
      reason: 'saved',
    })

    expect(activeLock.status).toBe('released')
    expect(activeLock.releaseReason).toBe('saved')
    expect(em.flush).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('advances the baseline only after an exact-organization save release (found=%s)', async (found) => {
    const now = new Date()
    const activeLock = buildLock({
      resourceKind: 'catalog.product',
      token: 'active-token',
      baseActionLogId: 'log-1',
      lockedAt: now,
      lastHeartbeatAt: now,
      expiresAt: new Date(now.getTime() + 300_000),
    })
    const justSavedLog: AuditHistoryEntry = {
      id: 'log-2',
      actorUserId: activeLock.lockedByUserId,
      createdAt: new Date(),
      changesJson: { title: { from: 'First', to: 'Second' } },
      snapshotBefore: null,
      snapshotAfter: null,
    }
    const { service, em } = createService({ ...DEFAULT_SETTINGS, enabledResources: ['*'] }, {
      findLatestResourceHistory: jest.fn(async () => justSavedLog),
    })
    em.find.mockResolvedValue([activeLock])
    em.findOne.mockResolvedValueOnce(found ? { id: 'recent-saved-release', releaseReason: 'saved' } : null)
    em.findOne.mockResolvedValueOnce({ id: 'other-organization-release', releaseReason: 'saved' })

    const acquired = await service.acquire({
      tenantId: activeLock.tenantId,
      organizationId: activeLock.organizationId,
      userId: activeLock.lockedByUserId,
      resourceKind: activeLock.resourceKind,
      resourceId: activeLock.resourceId,
    })

    expect(acquired.ok).toBe(true)
    if (!acquired.ok) throw new Error('Expected acquire to succeed')
    expect(acquired.latestActionLogId).toBe('log-2')
    expect(acquired.lock?.baseActionLogId).toBe(found ? 'log-2' : 'log-1')
    expect(activeLock.baseActionLogId).toBe(found ? 'log-2' : 'log-1')
    expect(em.findOne).toHaveBeenCalledTimes(1)
    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: activeLock.organizationId, releaseReason: 'saved' }),
      expect.anything(),
    )
  })
})
