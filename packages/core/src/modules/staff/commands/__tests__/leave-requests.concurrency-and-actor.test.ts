import { LockMode } from '@mikro-orm/core'
import type { CommandRuntimeContext } from '@open-mercato/shared/lib/commands'
import {
  OPTIMISTIC_LOCK_CONFLICT_CODE,
  OPTIMISTIC_LOCK_CONFLICT_ERROR,
  OPTIMISTIC_LOCK_HEADER_NAME,
} from '@open-mercato/shared/lib/crud/optimistic-lock-headers'

const mockFindOneWithDecryption = jest.fn()
const mockEmitCrudSideEffects = jest.fn()

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  hasEnabledModulesRegistry: () => false,
  isModuleEnabled: () => true,
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: jest.fn().mockResolvedValue([]),
}))

jest.mock('@open-mercato/shared/lib/commands/helpers', () => ({
  ...jest.requireActual('@open-mercato/shared/lib/commands/helpers'),
  emitCrudSideEffects: (...args: unknown[]) => mockEmitCrudSideEffects(...args),
  emitCrudUndoSideEffects: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/crud/cache', () => ({
  invalidateCrudCache: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const REQUEST_ID = '33333333-3333-4333-8333-333333333333'
const MEMBER_ID = '44444444-4444-4444-8444-444444444444'
const SESSION_USER_ID = '55555555-5555-4555-8555-555555555555'
const SPOOFED_USER_ID = '66666666-6666-4666-8666-666666666666'

type LiveLeaveRequest = {
  id: string
  tenantId: string
  organizationId: string
  member: { id: string }
  startDate: Date
  endDate: Date
  timezone: string
  status: 'pending' | 'approved' | 'rejected'
  unavailabilityReasonEntryId: string | null
  unavailabilityReasonValue: string | null
  note: string | null
  decisionComment: string | null
  submittedByUserId: string | null
  decidedByUserId: string | null
  decidedAt: Date | null
  deletedAt: Date | null
  createdAt: Date
  updatedAt: Date
}

function makeLeaveRequest(overrides: Partial<LiveLeaveRequest> = {}): LiveLeaveRequest {
  return {
    id: REQUEST_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    member: { id: MEMBER_ID },
    startDate: new Date('2027-06-01T00:00:00.000Z'),
    endDate: new Date('2027-06-02T00:00:00.000Z'),
    timezone: 'UTC',
    status: 'pending',
    unavailabilityReasonEntryId: null,
    unavailabilityReasonValue: null,
    note: 'Two-day leave',
    decisionComment: null,
    submittedByUserId: SESSION_USER_ID,
    decidedByUserId: null,
    decidedAt: null,
    deletedAt: null,
    createdAt: new Date('2027-05-01T00:00:00.000Z'),
    updatedAt: new Date('2027-05-01T00:00:00.000Z'),
    ...overrides,
  }
}

function createTransactionalEm() {
  const createdEntities: Array<Record<string, unknown>> = []
  const trx = {
    findOne: jest.fn(),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      createdEntities.push(data)
      return data
    }),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
  }
  const em = {
    fork: jest.fn(),
    findOne: jest.fn(),
    find: jest.fn().mockResolvedValue([]),
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      createdEntities.push(data)
      return { id: REQUEST_ID, ...data }
    }),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    transactional: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(trx)),
  }
  em.fork.mockReturnValue(em)
  return { em, trx, createdEntities }
}

/**
 * Simulates PostgreSQL row-level `FOR UPDATE` serialization where the first
 * caller enters the transaction and pauses until `releaseFirst()` is called,
 * allowing subsequent callers to queue on the lock deterministically.
 */
function installSerializedLockQueue(em: ReturnType<typeof createTransactionalEm>['em'], trx: unknown) {
  let lockChain = Promise.resolve()
  let firstEntered!: () => void
  const firstEnteredPromise = new Promise<void>((resolve) => {
    firstEntered = resolve
  })
  let releaseFirst!: () => void
  const firstHoldPromise = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let callCount = 0

  em.transactional.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => {
    const seq = callCount
    callCount += 1
    const waitPrev = lockChain
    let releaseCurrent!: () => void
    lockChain = new Promise<void>((resolve) => {
      releaseCurrent = resolve
    })
    await waitPrev
    try {
      if (seq === 0) {
        firstEntered()
        await firstHoldPromise
      }
      return await cb(trx)
    } finally {
      releaseCurrent()
    }
  })

  return { firstEnteredPromise, releaseFirst }
}

function createCtx(
  em: unknown,
  options: {
    auth?: CommandRuntimeContext['auth']
    expectedUpdatedAt?: string
  } = {},
): CommandRuntimeContext {
  const headers = new Headers()
  if (options.expectedUpdatedAt) {
    headers.set(OPTIMISTIC_LOCK_HEADER_NAME, options.expectedUpdatedAt)
  }
  return {
    auth: options.auth !== undefined
      ? options.auth
      : { sub: SESSION_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID },
    container: {
      resolve: (token: string) => {
        if (token === 'em') return em
        if (token === 'dataEngine') return { indexSync: jest.fn() }
        if (token === 'rbacService') return { userHasAllFeatures: jest.fn().mockResolvedValue(true) }
        if (token === 'notificationService') {
          return { create: jest.fn().mockResolvedValue(undefined), createForFeature: jest.fn().mockResolvedValue(undefined) }
        }
        return null
      },
    } as unknown as CommandRuntimeContext['container'],
    organizationScope: null,
    selectedOrganizationId: ORG_ID,
    organizationIds: [ORG_ID],
    request: options.expectedUpdatedAt
      ? new Request('http://localhost/api/staff/leave-requests', { headers })
      : undefined,
  }
}

async function loadCommand(id: string) {
  const { commandRegistry } = await import('@open-mercato/shared/lib/commands')
  await import('../leave-requests')
  const handler = commandRegistry.get(id)
  if (!handler) throw new Error(`[internal] command ${id} not registered`)
  return handler
}

describe('leave-requests concurrency locking and actor attribution (#13960)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEmitCrudSideEffects.mockResolvedValue(undefined)
  })

  it.each([
    ['staff.leave-requests.update', { id: REQUEST_ID, note: 'Updated' }],
    ['staff.leave-requests.delete', { id: REQUEST_ID }],
    ['staff.leave-requests.accept', { id: REQUEST_ID }],
    ['staff.leave-requests.reject', { id: REQUEST_ID }],
  ] as const)('%s locks the leave request row with PESSIMISTIC_WRITE and refresh inside em.transactional', async (commandId, input) => {
    const live = makeLeaveRequest()
    mockFindOneWithDecryption.mockResolvedValue(live)
    const { em, trx } = createTransactionalEm()
    const command = await loadCommand(commandId)

    await command.execute(input, createCtx(em))

    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(mockFindOneWithDecryption).toHaveBeenCalledWith(
      trx,
      expect.anything(),
      { id: REQUEST_ID, tenantId: TENANT_ID, organizationId: ORG_ID, deletedAt: null },
      { lockMode: LockMode.PESSIMISTIC_WRITE, refresh: true },
      { tenantId: TENANT_ID, organizationId: ORG_ID },
    )
    expect(trx.flush).toHaveBeenCalledTimes(1)
    expect(em.flush).not.toHaveBeenCalled()
  })

  it('refuses a concurrent update once accept commits under the row lock', async () => {
    const row = makeLeaveRequest()
    const { em, trx, createdEntities } = createTransactionalEm()
    const { firstEnteredPromise, releaseFirst } = installSerializedLockQueue(em, trx)
    mockFindOneWithDecryption.mockImplementation(async () => row)

    const accept = await loadCommand('staff.leave-requests.accept')
    const update = await loadCommand('staff.leave-requests.update')

    const acceptPromise = accept.execute({ id: REQUEST_ID }, createCtx(em))
    await firstEnteredPromise
    const updatePromise = update.execute({ id: REQUEST_ID, endDate: '2027-06-10' }, createCtx(em))
    releaseFirst()

    const [acceptResult, updateResult] = await Promise.allSettled([acceptPromise, updatePromise])

    expect(acceptResult.status).toBe('fulfilled')
    expect(updateResult.status).toBe('rejected')
    expect((updateResult as PromiseRejectedResult).reason).toMatchObject({
      status: 400,
      body: { error: 'staff.leaveRequests.errors.alreadyFinalized' },
    })
    expect(row.status).toBe('approved')
    expect(row.endDate.toISOString()).toBe('2027-06-02T00:00:00.000Z')
    expect(createdEntities).toHaveLength(2)
  })

  it('computes planner unavailability dates from the locked row inside the transaction when update commits first', async () => {
    const row = makeLeaveRequest()
    const { em, trx, createdEntities } = createTransactionalEm()
    const { firstEnteredPromise, releaseFirst } = installSerializedLockQueue(em, trx)
    mockFindOneWithDecryption.mockImplementation(async () => row)

    const update = await loadCommand('staff.leave-requests.update')
    const accept = await loadCommand('staff.leave-requests.accept')

    // Update acquires the row lock first (2 days -> 10 days); accept waits and reads the locked 10-day row.
    const updatePromise = update.execute({ id: REQUEST_ID, endDate: '2027-06-10' }, createCtx(em))
    await firstEnteredPromise
    const acceptPromise = accept.execute({ id: REQUEST_ID }, createCtx(em))
    releaseFirst()

    const [updateResult, acceptResult] = await Promise.allSettled([updatePromise, acceptPromise])

    expect(updateResult.status).toBe('fulfilled')
    expect(acceptResult.status).toBe('fulfilled')
    expect(row.status).toBe('approved')
    expect(row.endDate.toISOString()).toBe('2027-06-10T00:00:00.000Z')
    expect(createdEntities).toHaveLength(10)
  })

  it('rejects a concurrent accept with 409 when an update advances updatedAt inside the same millisecond', async () => {
    const initialUpdatedAt = new Date('2027-05-01T10:00:00.000Z')
    const row = makeLeaveRequest({ updatedAt: initialUpdatedAt })
    const { em, trx, createdEntities } = createTransactionalEm()
    const { firstEnteredPromise, releaseFirst } = installSerializedLockQueue(em, trx)
    mockFindOneWithDecryption.mockImplementation(async () => row)

    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] })
    jest.setSystemTime(initialUpdatedAt)
    try {
      const update = await loadCommand('staff.leave-requests.update')
      const accept = await loadCommand('staff.leave-requests.accept')

      const expectedHeader = initialUpdatedAt.toISOString()
      const updatePromise = update.execute(
        { id: REQUEST_ID, endDate: '2027-06-10' },
        createCtx(em, { expectedUpdatedAt: expectedHeader }),
      )
      await firstEnteredPromise
      const acceptPromise = accept.execute(
        { id: REQUEST_ID },
        createCtx(em, { expectedUpdatedAt: expectedHeader }),
      )
      releaseFirst()

      const [updateResult, acceptResult] = await Promise.allSettled([updatePromise, acceptPromise])

      expect(updateResult.status).toBe('fulfilled')
      expect(acceptResult.status).toBe('rejected')
      expect((acceptResult as PromiseRejectedResult).reason).toMatchObject({
        status: 409,
        body: expect.objectContaining({
          code: OPTIMISTIC_LOCK_CONFLICT_CODE,
          error: OPTIMISTIC_LOCK_CONFLICT_ERROR,
        }),
      })
      expect(row.status).toBe('pending')
      expect(row.updatedAt.getTime()).toBeGreaterThan(initialUpdatedAt.getTime())
      expect(createdEntities).toHaveLength(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it('refuses a concurrent reject and delete once accept commits under the row lock', async () => {
    const row = makeLeaveRequest()
    const { em, trx } = createTransactionalEm()
    const { firstEnteredPromise, releaseFirst } = installSerializedLockQueue(em, trx)
    mockFindOneWithDecryption.mockImplementation(async () => row)

    const accept = await loadCommand('staff.leave-requests.accept')
    const reject = await loadCommand('staff.leave-requests.reject')
    const remove = await loadCommand('staff.leave-requests.delete')

    const acceptPromise = accept.execute({ id: REQUEST_ID }, createCtx(em))
    await firstEnteredPromise
    const rejectPromise = reject.execute({ id: REQUEST_ID }, createCtx(em))
    const deletePromise = remove.execute({ id: REQUEST_ID }, createCtx(em))
    releaseFirst()

    const [acceptResult, rejectResult, deleteResult] = await Promise.allSettled([
      acceptPromise,
      rejectPromise,
      deletePromise,
    ])

    expect(acceptResult.status).toBe('fulfilled')
    expect(rejectResult.status).toBe('rejected')
    expect((rejectResult as PromiseRejectedResult).reason).toMatchObject({ status: 400 })
    expect(deleteResult.status).toBe('rejected')
    expect((deleteResult as PromiseRejectedResult).reason).toMatchObject({ status: 400 })
    expect(row.status).toBe('approved')
    expect(row.deletedAt).toBeNull()
  })

  it.each(['accept', 'reject'] as const)('ignores caller-supplied decidedByUserId on %s and records the signed-in session user', async (decision) => {
    const row = makeLeaveRequest()
    mockFindOneWithDecryption.mockResolvedValue(row)
    const { em } = createTransactionalEm()
    const command = await loadCommand(`staff.leave-requests.${decision}`)

    await command.execute(
      { id: REQUEST_ID, decidedByUserId: SPOOFED_USER_ID, decisionComment: 'Reviewed' },
      createCtx(em),
    )

    expect(row.decidedByUserId).toBe(SESSION_USER_ID)
    expect(row.decidedByUserId).not.toBe(SPOOFED_USER_ID)
  })

  it.each(['accept', 'reject'] as const)('ignores caller-supplied decidedByUserId on %s when invoked by an API key', async (decision) => {
    const row = makeLeaveRequest()
    mockFindOneWithDecryption.mockResolvedValue(row)
    const { em } = createTransactionalEm()
    const command = await loadCommand(`staff.leave-requests.${decision}`)

    await command.execute(
      { id: REQUEST_ID, decidedByUserId: SPOOFED_USER_ID },
      createCtx(em, {
        auth: { sub: `api_key:${SESSION_USER_ID}`, tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true },
      }),
    )

    expect(row.decidedByUserId).toBeNull()
  })

  it('ignores caller-supplied submittedByUserId on create and records the signed-in session user', async () => {
    const { em, createdEntities } = createTransactionalEm()
    em.findOne.mockResolvedValue({ id: MEMBER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, displayName: 'Alice' })
    const create = await loadCommand('staff.leave-requests.create')

    await create.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        memberId: MEMBER_ID,
        timezone: 'UTC',
        startDate: '2027-06-01',
        endDate: '2027-06-02',
        submittedByUserId: SPOOFED_USER_ID,
      },
      createCtx(em),
    )

    expect(createdEntities).toHaveLength(1)
    expect(createdEntities[0].submittedByUserId).toBe(SESSION_USER_ID)
    expect(createdEntities[0].submittedByUserId).not.toBe(SPOOFED_USER_ID)
  })

  it('ignores caller-supplied submittedByUserId on create when invoked by an API key', async () => {
    const { em, createdEntities } = createTransactionalEm()
    em.findOne.mockResolvedValue({ id: MEMBER_ID, tenantId: TENANT_ID, organizationId: ORG_ID, displayName: 'Alice' })
    const create = await loadCommand('staff.leave-requests.create')

    await create.execute(
      {
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
        memberId: MEMBER_ID,
        timezone: 'UTC',
        startDate: '2027-06-01',
        endDate: '2027-06-02',
        submittedByUserId: SPOOFED_USER_ID,
      },
      createCtx(em, {
        auth: { sub: `api_key:${SESSION_USER_ID}`, tenantId: TENANT_ID, orgId: ORG_ID, isApiKey: true },
      }),
    )

    expect(createdEntities).toHaveLength(1)
    expect(createdEntities[0].submittedByUserId).toBeNull()
  })
})
