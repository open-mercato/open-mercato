import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { getAllOptimisticLockReaders } from '@open-mercato/shared/lib/crud/optimistic-lock-store'
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { resolveRecordLocksApiContext } from '../utils'
import { POST } from '../validate/route'

jest.mock('@open-mercato/shared/lib/crud/optimistic-lock-store', () => ({ getAllOptimisticLockReaders: jest.fn() }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findWithDecryption: jest.fn() }))
jest.mock('../utils', () => ({
  ...jest.requireActual('../utils'),
  resolveRecordLocksApiContext: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: async () => ({ translate: (key: string) => key }),
}))

const tenantId = '20000000-0000-4000-8000-000000000001'
const organizationId = '30000000-0000-4000-8000-000000000001'
const userId = '40000000-0000-4000-8000-000000000001'
const resourceId = '50000000-0000-4000-8000-000000000001'
const conflictId = '60000000-0000-4000-8000-000000000001'
const version = '2026-12-02T10:00:00.000Z'
const canReadTarget = jest.fn()
const readVersion = jest.fn()
const canKeepMineOverrideStaleVersion = jest.fn()
const userHasAllFeatures = jest.fn()
const validateMutation = jest.fn()
const em = {}
const context = {
  auth: { sub: userId, tenantId },
  organizationId,
  hasReadScope: true,
  recordLockService: { canReadTarget, canKeepMineOverrideStaleVersion, validateMutation },
  container: {
    resolve(key: string) {
      if (key === 'em') return { fork: () => em }
      if (key === 'rbacService') return { userHasAllFeatures }
      throw new Error(`[internal] Unexpected service ${key}`)
    },
  },
}
const conflict = {
  id: conflictId,
  resourceKind: 'sales.order',
  resourceId,
  canOverrideIncoming: true,
}
const failure = { ok: false, code: 'record_lock_conflict', status: 409, conflict, lock: null }

function makeRequest() {
  return new Request('http://localhost/api/record_locks/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ resourceKind: 'sales.order', resourceId }),
  })
}

beforeEach(() => {
  jest.resetAllMocks()
  jest.mocked(resolveRecordLocksApiContext).mockImplementation(async () => (
    context as unknown as Awaited<ReturnType<typeof resolveRecordLocksApiContext>>
  ))
  jest.mocked(getAllOptimisticLockReaders).mockReturnValue({ 'sales.order': readVersion })
  canReadTarget.mockResolvedValue(true)
  readVersion.mockResolvedValue(version)
  canKeepMineOverrideStaleVersion.mockResolvedValue(true)
  userHasAllFeatures.mockResolvedValue(true)
  validateMutation.mockResolvedValue(failure)
})

test('returns only the authorized parent version for the recorded incoming change', async () => {
  const response = await POST(makeRequest())

  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(response.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBe(version)
  expect(await response.json()).toEqual(failure)
  expect(userHasAllFeatures).toHaveBeenCalledWith(userId, ['sales.orders.view'], { tenantId, organizationId })
  expect(readVersion).toHaveBeenCalledWith(em, { tenantId, organizationId, resourceKind: 'sales.order', resourceId })
  expect(canKeepMineOverrideStaleVersion).toHaveBeenCalledWith(expect.objectContaining({
    userId, tenantId, organizationId, resourceKind: 'sales.order', resourceId,
    headers: expect.objectContaining({ conflictId, resolution: 'accept_mine' }),
  }), version)
})

test('does not read the record version without permission to view the parent', async () => {
  userHasAllFeatures.mockResolvedValue(false)

  const response = await POST(makeRequest())

  expect(response.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBeNull()
  expect(readVersion).not.toHaveBeenCalled()
})

test('does not expose a version that the recorded conflict did not review', async () => {
  canKeepMineOverrideStaleVersion.mockResolvedValue(false)

  const response = await POST(makeRequest())

  expect(response.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBeNull()
})

test.each([
  { ...failure, conflict: { ...conflict, resourceId: tenantId } },
  { ...failure, conflict: { ...conflict, canOverrideIncoming: false } },
  { ok: true, lock: null },
])('does not read a version without a matching, overridable conflict', async (result) => {
  validateMutation.mockResolvedValue(result)

  const response = await POST(makeRequest())

  expect(response.headers.get(OPTIMISTIC_LOCK_HEADER_NAME)).toBeNull()
  expect(readVersion).not.toHaveBeenCalled()
})

const target = {
  tenantId: '10000000-0000-4000-8000-000000000001',
  organizationId: '20000000-0000-4000-8000-000000000001',
  userId: '30000000-0000-4000-8000-000000000001',
  resourceKind: 'customers.person',
  resourceId: '40000000-0000-4000-8000-000000000001',
}

function makeTargetRequest(body: unknown = { resourceKind: target.resourceKind, resourceId: target.resourceId }) {
  return new Request('http://localhost/api/record_locks/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function mockContext(hasReadScope = true) {
  const canReadTarget = jest.fn<Promise<boolean>, [typeof target]>()
  const validateMutation = jest.fn()
  const fork = jest.fn()
  jest.mocked(resolveRecordLocksApiContext).mockResolvedValue({
    auth: { tenantId: target.tenantId, sub: target.userId },
    organizationId: target.organizationId,
    hasReadScope,
    container: { resolve: () => ({ fork }) },
    recordLockService: { canReadTarget, validateMutation },
  } as never)
  return { canReadTarget, validateMutation, fork }
}

describe('record_locks validate route', () => {
  beforeEach(() => {
    jest.resetAllMocks()
  })

  test('rejects a denied organization scope before consulting the lock service', async () => {
    const { canReadTarget, validateMutation, fork } = mockContext(false)

    const response = await POST(makeTargetRequest())

    expect(response.status).toBe(403)
    expect(canReadTarget).not.toHaveBeenCalled()
    expect(validateMutation).not.toHaveBeenCalled()
    expect(fork).not.toHaveBeenCalled()
  })

  test('rejects malformed input before checking target access', async () => {
    const { canReadTarget, validateMutation } = mockContext()

    const response = await POST(makeTargetRequest({}))

    expect(response.status).toBe(400)
    expect(canReadTarget).not.toHaveBeenCalled()
    expect(validateMutation).not.toHaveBeenCalled()
  })

  test('returns a generic 404 for an unreadable target without opening conflict history', async () => {
    const { canReadTarget, validateMutation, fork } = mockContext()
    canReadTarget.mockResolvedValue(false)

    const response = await POST(makeTargetRequest())

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      code: 'record_not_found',
      error: 'record_locks.errors.not_found',
    })
    expect(canReadTarget).toHaveBeenCalledWith(target)
    expect(validateMutation).not.toHaveBeenCalled()
    expect(fork).not.toHaveBeenCalled()
  })

  test('preserves the validation result for an authorized reader', async () => {
    const { canReadTarget, validateMutation } = mockContext()
    canReadTarget.mockResolvedValue(true)
    const result = {
      ok: true,
      enabled: true,
      resourceEnabled: true,
      strategy: 'optimistic',
      shouldReleaseOnSuccess: false,
      lock: null,
      latestActionLogId: null,
    }
    validateMutation.mockResolvedValue(result)

    const response = await POST(makeTargetRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(result)
    expect(validateMutation).toHaveBeenCalledWith({
      ...target,
      method: 'PUT',
      headers: expect.objectContaining({ resourceKind: target.resourceKind, resourceId: target.resourceId }),
      mutationPayload: null,
    })
  })

  test('redacts returned lock PII via shared helper with findWithDecryption while keeping lockedByUserId', async () => {
    const { canReadTarget, validateMutation } = mockContext()
    canReadTarget.mockResolvedValue(true)
    const ownerId = '70000000-0000-4000-8000-000000000001'
    jest.mocked(findWithDecryption).mockResolvedValue([
      { id: ownerId, email: 'bob.jones@example.com' },
    ] as never)
    validateMutation.mockResolvedValue({
      ok: false,
      status: 423,
      error: 'Record is currently locked by another user',
      code: 'record_locked',
      lock: {
        id: '80000000-0000-4000-8000-000000000001',
        resourceKind: target.resourceKind,
        resourceId: target.resourceId,
        token: null,
        strategy: 'pessimistic',
        status: 'active',
        lockedByUserId: ownerId,
        lockedByName: 'Bob Jones',
        lockedByEmail: 'bob.jones@example.com',
        lockedByIp: '10.0.0.9',
        baseActionLogId: null,
        lockedAt: '2026-12-23T10:00:00.000Z',
        lastHeartbeatAt: '2026-12-23T10:00:00.000Z',
        expiresAt: '2026-12-23T10:05:00.000Z',
        activeParticipantCount: 1,
        participants: [{
          userId: ownerId,
          lockedByName: 'Bob Jones',
          lockedByEmail: 'bob.jones@example.com',
          lockedByIp: '10.0.0.9',
          lockedAt: '2026-12-23T10:00:00.000Z',
          lastHeartbeatAt: '2026-12-23T10:00:00.000Z',
          expiresAt: '2026-12-23T10:05:00.000Z',
        }],
      },
    })

    const response = await POST(makeTargetRequest())

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(findWithDecryption).toHaveBeenCalledWith(
      undefined,
      expect.anything(),
      expect.objectContaining({
        id: { $in: [ownerId] },
        deletedAt: null,
        tenantId: target.tenantId,
        organizationId: target.organizationId,
      }),
      { fields: ['id', 'email'] },
      { tenantId: target.tenantId, organizationId: target.organizationId },
    )
    expect(body.lock.lockedByUserId).toBe(ownerId)
    expect(body.lock.lockedByIp).toBeNull()
    expect(body.lock.lockedByName).toBeNull()
    expect(body.lock.lockedByEmail).toBe('bo**@exam**.com')
    expect(body.lock.participants[0].lockedByIp).toBeUndefined()
    expect(body.lock.participants[0].lockedByName).toBeUndefined()
    expect(body.lock.participants[0].lockedByEmail).toBe('bo**@exam**.com')
  })
})
