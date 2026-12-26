import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { POST } from '@open-mercato/enterprise/modules/record_locks/api/acquire/route'
import { resolveRecordLocksApiContext, resolveRequestIp } from '@open-mercato/enterprise/modules/record_locks/api/utils'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
}))

jest.mock('@open-mercato/enterprise/modules/record_locks/api/utils', () => ({
  ...jest.requireActual('@open-mercato/enterprise/modules/record_locks/api/utils'),
  resolveRecordLocksApiContext: jest.fn(),
  resolveRequestIp: jest.fn(() => '127.0.0.1'),
}))

function makeContext(overrides: Record<string, unknown> = {}) {
  const emInstance = {
    fork: () => ({
      findOne: async () => null,
    }),
  }
  const rbacServiceInstance = {
    userHasAllFeatures: jest.fn().mockResolvedValue(true),
  }

  return {
    auth: {
      sub: '10000000-0000-4000-8000-000000000001',
      tenantId: '20000000-0000-4000-8000-000000000001',
    },
    organizationId: '30000000-0000-4000-8000-000000000001',
    container: {
      resolve: (key: string) => {
        if (key === 'em') return emInstance
        if (key === 'rbacService') return rbacServiceInstance
        return null
      },
    },
    ...overrides,
  }
}

function makeRequest(body: unknown) {
  return new Request('http://localhost/api/record_locks/acquire', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('record_locks acquire route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('returns 400 for invalid payload', async () => {
    ;(resolveRecordLocksApiContext as jest.Mock).mockResolvedValue(makeContext({
      recordLockService: { acquire: jest.fn() },
    }))

    const response = await POST(makeRequest({}))
    expect(response.status).toBe(400)
  })

  test('returns the same generic response for an empty request scope and an unavailable target', async () => {
    const acquire = jest.fn().mockResolvedValue({
      ok: false,
      status: 404,
      error: 'record_locks.errors.not_found',
      code: 'record_not_found',
      allowForceUnlock: false,
      lock: null,
    })
    const body = { resourceKind: 'customers.person', resourceId: '40000000-0000-4000-8000-000000000001' }
    jest.mocked(resolveRecordLocksApiContext)
      .mockResolvedValueOnce(makeContext({ hasReadScope: false, recordLockService: { acquire } }) as never)
      .mockResolvedValueOnce(makeContext({ hasReadScope: true, recordLockService: { acquire } }) as never)

    const emptyScope = await POST(makeRequest(body))
    expect(acquire).not.toHaveBeenCalled()
    const unavailableTarget = await POST(makeRequest(body))
    expect(acquire).toHaveBeenCalledTimes(1)
    expect(emptyScope.status).toBe(404)
    expect(unavailableTarget.status).toBe(404)
    expect(await emptyScope.json()).toEqual(await unavailableTarget.json())
  })

  test('returns lock error payload when service reports lock', async () => {
    const acquire = jest.fn().mockResolvedValue({
      ok: false,
      status: 423,
      error: 'Record is currently locked by another user',
      code: 'record_locked',
      allowForceUnlock: false,
      lock: null,
    })

    ;(resolveRecordLocksApiContext as jest.Mock).mockResolvedValue(makeContext({
      recordLockService: { acquire },
    }))

    const response = await POST(
      makeRequest({
        resourceKind: 'sales.quote',
        resourceId: '40000000-0000-4000-8000-000000000001',
      }),
    )

    expect(response.status).toBe(423)
    const body = await response.json()
    expect(body).toMatchObject({
      code: 'record_locked',
      error: 'Record is currently locked by another user',
      allowForceUnlock: false,
    })
    expect(resolveRequestIp).toHaveBeenCalled()
  })

  test('returns quota error payload when service reports active-lock cap', async () => {
    const acquire = jest.fn().mockResolvedValue({
      ok: false,
      status: 429,
      error: 'Active record lock limit reached',
      code: 'record_lock_quota_exceeded',
      allowForceUnlock: false,
      lock: null,
    })

    ;(resolveRecordLocksApiContext as jest.Mock).mockResolvedValue(makeContext({
      recordLockService: { acquire },
    }))

    const response = await POST(
      makeRequest({
        resourceKind: 'sales.quote',
        resourceId: '40000000-0000-4000-8000-000000000001',
      }),
    )

    expect(response.status).toBe(429)
    const body = await response.json()
    expect(body).toMatchObject({
      code: 'record_lock_quota_exceeded',
      error: 'Active record lock limit reached',
      allowForceUnlock: false,
      lock: null,
    })
  })

  test('returns successful acquire response', async () => {
    const acquire = jest.fn().mockResolvedValue({
      ok: true,
      enabled: true,
      resourceEnabled: true,
      strategy: 'optimistic',
      allowForceUnlock: true,
      heartbeatSeconds: 30,
      acquired: true,
      latestActionLogId: null,
      lock: null,
    })

    ;(resolveRecordLocksApiContext as jest.Mock).mockResolvedValue(makeContext({
      recordLockService: { acquire },
    }))

    const response = await POST(
      makeRequest({
        resourceKind: 'sales.quote',
        resourceId: '40000000-0000-4000-8000-000000000001',
      }),
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body).toMatchObject({
      ok: true,
      resourceEnabled: true,
      strategy: 'optimistic',
      allowForceUnlock: true,
    })
  })

  test('hides force unlock when user lacks force-release feature', async () => {
    const acquire = jest.fn().mockResolvedValue({
      ok: true,
      enabled: true,
      resourceEnabled: true,
      strategy: 'optimistic',
      allowForceUnlock: true,
      heartbeatSeconds: 30,
      acquired: false,
      latestActionLogId: null,
      lock: null,
    })
    const rbacService = {
      userHasAllFeatures: jest.fn().mockResolvedValue(false),
    }

    ;(resolveRecordLocksApiContext as jest.Mock).mockResolvedValue(makeContext({
      recordLockService: { acquire },
      container: {
        resolve: (key: string) => {
          if (key === 'rbacService') return rbacService
          if (key === 'em') {
            return {
              fork: () => ({
                findOne: async () => null,
              }),
            }
          }
          return null
        },
      },
    }))

    const response = await POST(
      makeRequest({
        resourceKind: 'sales.quote',
        resourceId: '40000000-0000-4000-8000-000000000001',
      }),
    )

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.allowForceUnlock).toBe(false)
    expect(rbacService.userHasAllFeatures).toHaveBeenCalledWith(
      '10000000-0000-4000-8000-000000000001',
      ['record_locks.force_release'],
      {
        tenantId: '20000000-0000-4000-8000-000000000001',
        organizationId: '30000000-0000-4000-8000-000000000001',
      },
    )
  })

  test('redacts lock PII via shared helper with findWithDecryption while keeping lockedByUserId', async () => {
    const ownerId = '10000000-0000-4000-8000-000000000099'
    jest.mocked(findWithDecryption).mockResolvedValue([
      { id: ownerId, email: 'alice.smith@example.com' },
    ] as never)
    const acquire = jest.fn().mockResolvedValue({
      ok: true,
      enabled: true,
      resourceEnabled: true,
      strategy: 'optimistic',
      allowForceUnlock: false,
      heartbeatSeconds: 30,
      acquired: true,
      latestActionLogId: null,
      lock: {
        id: '50000000-0000-4000-8000-000000000001',
        resourceKind: 'sales.quote',
        resourceId: '40000000-0000-4000-8000-000000000001',
        token: 'tok-1',
        strategy: 'optimistic',
        status: 'active',
        lockedByUserId: ownerId,
        lockedByName: 'Alice Smith',
        lockedByEmail: 'alice.smith@example.com',
        lockedByIp: '10.0.0.5',
        baseActionLogId: null,
        lockedAt: '2026-12-23T10:00:00.000Z',
        lastHeartbeatAt: '2026-12-23T10:00:00.000Z',
        expiresAt: '2026-12-23T10:05:00.000Z',
        activeParticipantCount: 1,
        participants: [{
          userId: ownerId,
          lockedByName: 'Alice Smith',
          lockedByEmail: 'alice.smith@example.com',
          lockedByIp: '10.0.0.5',
          lockedAt: '2026-12-23T10:00:00.000Z',
          lastHeartbeatAt: '2026-12-23T10:00:00.000Z',
          expiresAt: '2026-12-23T10:05:00.000Z',
        }],
      },
    })
    ;(resolveRecordLocksApiContext as jest.Mock).mockResolvedValue(makeContext({
      recordLockService: { acquire },
    }))

    const response = await POST(makeRequest({
      resourceKind: 'sales.quote',
      resourceId: '40000000-0000-4000-8000-000000000001',
    }))

    expect(response.status).toBe(200)
    const body = await response.json()
    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        id: { $in: [ownerId] },
        deletedAt: null,
        tenantId: '20000000-0000-4000-8000-000000000001',
        organizationId: '30000000-0000-4000-8000-000000000001',
      }),
      { fields: ['id', 'email'] },
      {
        tenantId: '20000000-0000-4000-8000-000000000001',
        organizationId: '30000000-0000-4000-8000-000000000001',
      },
    )
    expect(body.lock.lockedByUserId).toBe(ownerId)
    expect(body.lock.lockedByIp).toBeNull()
    expect(body.lock.lockedByName).toBeNull()
    expect(body.lock.lockedByEmail).toBe('al**@exam**.com')
    expect(body.lock.participants[0].lockedByIp).toBeUndefined()
    expect(body.lock.participants[0].lockedByName).toBeUndefined()
    expect(body.lock.participants[0].lockedByEmail).toBe('al**@exam**.com')
  })
})
