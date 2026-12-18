import { RecordLockService } from '../lib/recordLockService'
import type { RecordLockSettings } from '../lib/config'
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
  actionLogService?: { findById: (id: string) => Promise<unknown> } | null,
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
    getConnection: jest.fn(() => connection),
  } as any
  em.transactional.mockImplementation(async (cb: (tx: typeof em) => Promise<unknown>) => cb(em))

  const moduleConfigService = {
    getValue: jest.fn().mockResolvedValue(settings),
    setValue: jest.fn(),
  } as any

  const rbacService = {
    userHasAllFeatures: jest.fn().mockResolvedValue(options?.canOverrideIncoming ?? true),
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
<<<<<<< HEAD
    service: new RecordLockService({
      em,
      moduleConfigService,
      actionLogService: (actionLogService as any) ?? null,
      rbacService,
    }),
=======
    service,
    canReadTarget,
>>>>>>> e705e64393 (fix(security): enforce record-lock target read access and sales widget document permissions (#12984))
    em,
    moduleConfigService,
    actionLogService,
    rbacService,
  }
}

function buildLock(overrides: Partial<Record<string, unknown>> = {}) {
  const now = new Date('2026-02-17T10:00:00.000Z')
  return {
    id: '10000000-0000-4000-8000-000000000001',
    resourceKind: 'sales.quote',
    resourceId: '20000000-0000-4000-8000-000000000001',
    token: '30000000-0000-4000-8000-000000000001',
    strategy: 'optimistic',
    status: 'active',
    releaseReason: null,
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
    const actionLogService = {
      findById: jest.fn(async (id: string) => {
        if (id === '50000000-0000-4000-8000-000000000001') {
          return {
            id,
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

    const { service } = createService(DEFAULT_SETTINGS, actionLogService)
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

  test('returns 409 conflict when optimistic base log is stale from another session of same user', async () => {
    const actionLogService = {
      findById: jest.fn(async (id: string) => {
        if (id === '50000000-0000-4000-8000-000000000001') {
          return {
            id,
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

    const { service } = createService(DEFAULT_SETTINGS, actionLogService)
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
    )
  })

  test('rejects new lock acquisition when the user active-lock quota is reached', async () => {
    const cappedSettings = {
      ...DEFAULT_SETTINGS,
      strategy: 'pessimistic',
      maxActiveLocksPerUser: 2,
    } as RecordLockSettings & { maxActiveLocksPerUser: number }
    const { service, em } = createService(cappedSettings)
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
    expect(em.getConnection().execute).toHaveBeenCalledWith(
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
    )
  })

  test('emits incoming-changes event from decrypted stringified action log changes', async () => {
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
      changesJson: JSON.stringify({
        'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
      }),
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
    )
  })

  test('emits incoming-changes event when org-scoped lock is found only via null-scope fallback', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any

<<<<<<< HEAD
    em.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        buildLock({
          lockedByUserId: '40000000-0000-4000-8000-000000000001',
          organizationId: '70000000-0000-4000-8000-000000000099',
          expiresAt: new Date(Date.now() + 86_400_000),
        }),
      ])

    serviceAny.findLatestActionLog = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: '80000000-0000-4000-8000-000000000555',
        actorUserId: '90000000-0000-4000-8000-000000000001',
        changesJson: {
          'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
        },
        createdAt: new Date('2026-02-17T10:04:00.000Z'),
      })
    serviceAny.findLatestActionLogByActor = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: '80000000-0000-4000-8000-000000000555',
        actorUserId: '90000000-0000-4000-8000-000000000001',
        changesJson: {
          'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
        },
        createdAt: new Date('2026-02-17T10:04:00.000Z'),
      })
=======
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
>>>>>>> e705e64393 (fix(security): enforce record-lock target read access and sales widget document permissions (#12984))

    await service.emitIncomingChangesNotificationAfterMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: null,
      userId: '90000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
    })

<<<<<<< HEAD
    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.incoming_changes.available',
      expect.objectContaining({
        recipientUserIds: ['40000000-0000-4000-8000-000000000001'],
        incomingActionLogId: '80000000-0000-4000-8000-000000000555',
=======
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
>>>>>>> e705e64393 (fix(security): enforce record-lock target read access and sales widget document permissions (#12984))
      }),
    )
  })

<<<<<<< HEAD
  test('emits incoming-changes event when scoped query misses lock but tenant-scope fallback finds it', async () => {
    const { service, em } = createService(DEFAULT_SETTINGS)
    const serviceAny = service as any
=======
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
>>>>>>> e705e64393 (fix(security): enforce record-lock target read access and sales widget document permissions (#12984))

    em.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        buildLock({
          lockedByUserId: '40000000-0000-4000-8000-000000000001',
          organizationId: '70000000-0000-4000-8000-000000000001',
          expiresAt: new Date(Date.now() + 86_400_000),
        }),
      ])

    serviceAny.findLatestActionLog = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: '80000000-0000-4000-8000-000000000556',
        actorUserId: '90000000-0000-4000-8000-000000000001',
        changesJson: {
          'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
        },
        createdAt: new Date('2026-02-17T10:04:00.000Z'),
      })
    serviceAny.findLatestActionLogByActor = jest
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        id: '80000000-0000-4000-8000-000000000556',
        actorUserId: '90000000-0000-4000-8000-000000000001',
        changesJson: {
          'entity.displayName': { from: 'Acme Before', to: 'Acme Incoming' },
        },
        createdAt: new Date('2026-02-17T10:04:00.000Z'),
      })

    await service.emitIncomingChangesNotificationAfterMutation({
      tenantId: '60000000-0000-4000-8000-000000000001',
      organizationId: '70000000-0000-4000-8000-000000000777',
      userId: '90000000-0000-4000-8000-000000000001',
      resourceKind: 'sales.quote',
      resourceId: '20000000-0000-4000-8000-000000000001',
      method: 'PUT',
    })

    expect(emitRecordLocksEvent).toHaveBeenCalledWith(
      'record_locks.incoming_changes.available',
      expect.objectContaining({
        recipientUserIds: ['40000000-0000-4000-8000-000000000001'],
        incomingActionLogId: '80000000-0000-4000-8000-000000000556',
      }),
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
    const justSavedLog = {
      id: 'log-2',
      actorUserId: activeLock.lockedByUserId,
      createdAt: new Date(),
      changesJson: { title: { from: 'First', to: 'Second' } },
      snapshotBefore: null,
      snapshotAfter: null,
    }
    const { service, em } = createService({ ...DEFAULT_SETTINGS, enabledResources: ['*'] })
    em.find.mockResolvedValue([activeLock])
    em.findOne.mockResolvedValueOnce(justSavedLog)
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
    expect(em.findOne).toHaveBeenCalledTimes(2)
    expect(em.findOne).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: activeLock.organizationId, releaseReason: 'saved' }),
      expect.anything(),
    )
  })
})
