<<<<<<< HEAD
=======
import type { EntityManager } from '@mikro-orm/postgresql'
import type { CustomerUser } from '../data/entities'
>>>>>>> 1fd1fd7464 (fix(customer_accounts): re-verify password session proof under row lock on portal login (#14644) (#14712))
jest.mock('@open-mercato/shared/lib/auth/jwt', () => ({
  signJwt: jest.fn(() => 'mock-jwt'),
  signAudienceJwt: jest.fn(() => 'mock-jwt'),
}))

jest.mock('@open-mercato/core/modules/customer_accounts/lib/tokenGenerator', () => ({
  generateSecureToken: jest.fn(() => 'mock-token'),
  hashToken: jest.fn(() => 'mock-hash'),
}))

const nativeUpdateMock = jest.fn()

const em = {
  nativeUpdate: nativeUpdateMock,
} as any

describe('CustomerSessionService.revokeAllUserSessions', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('soft-deletes sessions and stamps sessionsRevokedAt on the user', async () => {
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const { CustomerUser, CustomerUserSession } = await import('../data/entities')
    const service = new CustomerSessionService(em)
    const userId = '11111111-1111-4111-8111-111111111111'

    await service.revokeAllUserSessions(userId)

    expect(nativeUpdateMock).toHaveBeenCalledTimes(2)

    // First call: stamp sessionsRevokedAt on user (canonical customer_users -> customer_user_sessions lock order)
    const [userEntity, userFilter, userUpdate] = nativeUpdateMock.mock.calls[0]
    expect(userEntity).toBe(CustomerUser)
    expect(userFilter).toEqual({ id: userId })
    expect(userUpdate.sessionsRevokedAt).toBeInstanceOf(Date)

    // Second call: soft-delete sessions
    const [sessionEntity, sessionFilter, sessionUpdate] = nativeUpdateMock.mock.calls[1]
    expect(sessionEntity).toBe(CustomerUserSession)
    expect(sessionFilter).toEqual({ user: userId, deletedAt: null })
    expect(sessionUpdate.deletedAt).toBeInstanceOf(Date)

    // Both timestamps should use the same instant
    expect(sessionUpdate.deletedAt.getTime()).toBe(userUpdate.sessionsRevokedAt.getTime())
  })
})

describe('CustomerSessionService.createSession — concurrent session cap', () => {
  const userId = '22222222-2222-4222-8222-222222222222'
  const user = {
    id: userId,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    email: 'u@example.com',
    displayName: 'U',
    customerEntityId: null,
    personEntityId: null,
  } as any

  const buildService = (existingIds: string[]) => {
    const findMock = jest.fn(async () => existingIds.map((id) => ({ id })))
    const flushMock = jest.fn(async () => {})
    const persistMock = jest.fn().mockReturnValue({ flush: flushMock })
    const createMock = jest.fn((_entity: any, data: any) => ({ id: 'new-session', ...data }))
    const localEm = {
      find: findMock,
      nativeUpdate: nativeUpdateMock,
      persist: persistMock,
      flush: flushMock,
      create: createMock,
    } as any
    return { localEm, findMock, persistMock, flushMock, createMock }
  }

  const originalCap = process.env.MAX_CUSTOMER_SESSIONS_PER_USER

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.MAX_CUSTOMER_SESSIONS_PER_USER
  })

  afterAll(() => {
    if (originalCap === undefined) delete process.env.MAX_CUSTOMER_SESSIONS_PER_USER
    else process.env.MAX_CUSTOMER_SESSIONS_PER_USER = originalCap
  })

  it('does not revoke when the user has fewer than the default cap of 5', async () => {
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const { CustomerUserSession } = await import('../data/entities')
    const { localEm, findMock, persistMock, flushMock } = buildService(['s1', 's2', 's3', 's4'])

    const service = new CustomerSessionService(localEm)
    await service.createSession(user, ['portal.view'])

    expect(findMock).toHaveBeenCalledTimes(1)
    const [findEntity, findFilter] = findMock.mock.calls[0]
    expect(findEntity).toBe(CustomerUserSession)
    expect(findFilter).toMatchObject({ user: userId, deletedAt: null })
    expect(nativeUpdateMock).not.toHaveBeenCalled()
    expect(persistMock).toHaveBeenCalledTimes(1)
    expect(flushMock).toHaveBeenCalledTimes(1)
  })

  it('revokes the oldest session when issuing the 6th concurrent session under the default cap', async () => {
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const { CustomerUserSession } = await import('../data/entities')
    const { localEm, persistMock, flushMock } = buildService(['s1', 's2', 's3', 's4', 's5'])

    const service = new CustomerSessionService(localEm)
    await service.createSession(user, ['portal.view'])

    expect(nativeUpdateMock).toHaveBeenCalledTimes(1)
    const [entity, filter, update] = nativeUpdateMock.mock.calls[0]
    expect(entity).toBe(CustomerUserSession)
    expect(filter).toEqual({ id: { $in: ['s1'] } })
    expect(update.deletedAt).toBeInstanceOf(Date)
    expect(persistMock).toHaveBeenCalledTimes(1)
    expect(flushMock).toHaveBeenCalledTimes(1)
  })

  it('revokes all overflow sessions so at most cap sessions remain after create', async () => {
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const { localEm } = buildService(['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'])

    const service = new CustomerSessionService(localEm)
    await service.createSession(user, ['portal.view'])

    const [, filter] = nativeUpdateMock.mock.calls[0]
    // 8 existing + 1 new = 9; must leave 5 active → revoke the 4 oldest
    expect(filter).toEqual({ id: { $in: ['s1', 's2', 's3', 's4'] } })
  })

  it('honors MAX_CUSTOMER_SESSIONS_PER_USER override', async () => {
    process.env.MAX_CUSTOMER_SESSIONS_PER_USER = '2'
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const { localEm } = buildService(['s1', 's2'])

    const service = new CustomerSessionService(localEm)
    await service.createSession(user, ['portal.view'])

    // cap=2 → existing 2 + new = 3; must leave 2 → revoke 1 oldest
    const [, filter] = nativeUpdateMock.mock.calls[0]
    expect(filter).toEqual({ id: { $in: ['s1'] } })
  })

  it('falls back to the default cap when the env value is invalid', async () => {
    process.env.MAX_CUSTOMER_SESSIONS_PER_USER = '-3'
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const { localEm } = buildService(['s1', 's2', 's3', 's4'])

    const service = new CustomerSessionService(localEm)
    await service.createSession(user, ['portal.view'])

    // default cap=5; existing 4 + new = 5 → no revoke
    expect(nativeUpdateMock).not.toHaveBeenCalled()
  })
})

describe('CustomerSessionService.createSession — password session proof (#14644)', () => {
  const userId = '77777777-7777-4777-8777-777777777777'
  const user = {
    id: userId,
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    email: 'u@example.com',
    emailHash: 'email-hash-1',
    displayName: 'U',
    customerEntityId: null,
    personEntityId: null,
    passwordHash: '$2a$10$original-hash',
    sessionsRevokedAt: null,
  } as unknown as CustomerUser

  function buildProofEm(
    lockedRow: Record<string, unknown> | undefined,
    options: { tenantActive?: boolean } = {},
  ) {
    const calls: string[] = []
    const lockQuery = {
      select: jest.fn().mockReturnThis(),
      where: jest.fn().mockReturnThis(),
      forUpdate: jest.fn().mockReturnThis(),
      executeTakeFirst: jest.fn(async () => {
        calls.push('lockUserRow')
        return lockedRow
      }),
    }
    const getKysely = jest.fn(() => ({
      selectFrom: jest.fn(() => lockQuery),
    }))
    const findOneMock = jest.fn(async () => {
      calls.push('checkTenant')
      return options.tenantActive === false ? null : { id: 'tenant-1', isActive: true, deletedAt: null }
    })
    const findMock = jest.fn(async () => {
      calls.push('enforceSessionCap')
      return []
    })
    const flushMock = jest.fn(async () => {
      calls.push('flushSession')
    })
    const persistMock = jest.fn().mockReturnValue({ flush: flushMock })
    const createMock = jest.fn((_entity: unknown, data: Record<string, unknown>) => ({ id: 'new-session', ...data }))
    const executeMock = jest.fn(async () => {
      calls.push('advisoryLock')
      return [{ locked: true }]
    })
    const getReferenceMock = jest.fn((_entity: unknown, id: string) => ({ id }))
    const txEm: Record<string, unknown> = {
      getKysely,
      findOne: findOneMock,
      find: findMock,
      nativeUpdate: nativeUpdateMock,
      persist: persistMock,
      flush: flushMock,
      create: createMock,
      execute: executeMock,
      getReference: getReferenceMock,
      transactional: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work(txEm)),
      fork: jest.fn(() => txEm),
    }
    return {
      em: txEm as unknown as EntityManager,
      calls,
      lockQuery,
      getKysely,
      findOneMock,
      findMock,
      persistMock,
      flushMock,
    }
  }

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('locks the scoped customer_users row FOR UPDATE before enforcing session cap and creating the session', async () => {
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const { captureCustomerPasswordSessionProof } = await import('../lib/sessionEligibility')
    const { em, calls, lockQuery, persistMock } = buildProofEm({
      email_hash: 'email-hash-1',
      is_active: true,
      deleted_at: null,
      email_verified_at: new Date('2026-01-01T00:00:00.000Z'),
      locked_until: null,
      password_hash: '$2a$10$original-hash',
      sessions_revoked_at: null,
    })

    const service = new CustomerSessionService(em)
    const result = await service.createSession(
      user,
      ['portal.view'],
      '127.0.0.1',
      'agent',
      captureCustomerPasswordSessionProof(user),
    )

    expect(result.session.id).toBe('new-session')
    expect(calls).toEqual(['advisoryLock', 'lockUserRow', 'checkTenant', 'enforceSessionCap', 'flushSession'])
    expect(lockQuery.where).toHaveBeenCalledWith('id', '=', userId)
    expect(lockQuery.where).toHaveBeenCalledWith('tenant_id', '=', 'tenant-1')
    expect(lockQuery.where).toHaveBeenCalledWith('organization_id', '=', 'org-1')
    expect(lockQuery.where).toHaveBeenCalledWith('deleted_at', 'is', null)
    expect(lockQuery.forUpdate).toHaveBeenCalledTimes(1)
    expect(persistMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['password hash changed', {
      email_hash: 'email-hash-1',
      is_active: true,
      deleted_at: null,
      email_verified_at: new Date('2026-01-01T00:00:00.000Z'),
      locked_until: null,
      password_hash: '$2a$10$changed-hash',
      sessions_revoked_at: null,
    }],
    ['sessionsRevokedAt changed', {
      email_hash: 'email-hash-1',
      is_active: true,
      deleted_at: null,
      email_verified_at: new Date('2026-01-01T00:00:00.000Z'),
      locked_until: null,
      password_hash: '$2a$10$original-hash',
      sessions_revoked_at: new Date('2026-05-01T00:00:00.000Z'),
    }],
    ['email hash changed', {
      email_hash: 'email-hash-2',
      is_active: true,
      deleted_at: null,
      email_verified_at: new Date('2026-01-01T00:00:00.000Z'),
      locked_until: null,
      password_hash: '$2a$10$original-hash',
      sessions_revoked_at: null,
    }],
    ['account deactivated', {
      email_hash: 'email-hash-1',
      is_active: false,
      deleted_at: null,
      email_verified_at: new Date('2026-01-01T00:00:00.000Z'),
      locked_until: null,
      password_hash: '$2a$10$original-hash',
      sessions_revoked_at: null,
    }],
    ['user row missing or deleted', undefined],
  ])('throws CustomerSessionRejectedError without touching session cap or inserting when %s', async (_label, row) => {
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const {
      captureCustomerPasswordSessionProof,
      CustomerSessionRejectedError,
    } = await import('../lib/sessionEligibility')
    const { em, findMock, persistMock, flushMock } = buildProofEm(row)

    const service = new CustomerSessionService(em)

    await expect(
      service.createSession(user, ['portal.view'], null, null, captureCustomerPasswordSessionProof(user)),
    ).rejects.toBeInstanceOf(CustomerSessionRejectedError)

    expect(findMock).not.toHaveBeenCalled()
    expect(persistMock).not.toHaveBeenCalled()
    expect(flushMock).not.toHaveBeenCalled()
  })

  it('throws CustomerSessionRejectedError when the tenant became inactive before session creation', async () => {
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const {
      captureCustomerPasswordSessionProof,
      CustomerSessionRejectedError,
    } = await import('../lib/sessionEligibility')
    const { em, findMock, persistMock, flushMock } = buildProofEm({
      email_hash: 'email-hash-1',
      is_active: true,
      deleted_at: null,
      email_verified_at: new Date('2026-01-01T00:00:00.000Z'),
      locked_until: null,
      password_hash: '$2a$10$original-hash',
      sessions_revoked_at: null,
    }, { tenantActive: false })

    const service = new CustomerSessionService(em)

    await expect(
      service.createSession(user, ['portal.view'], null, null, captureCustomerPasswordSessionProof(user)),
    ).rejects.toBeInstanceOf(CustomerSessionRejectedError)

    expect(findMock).not.toHaveBeenCalled()
    expect(persistMock).not.toHaveBeenCalled()
    expect(flushMock).not.toHaveBeenCalled()
  })

  it('skips the user row proof check when no proof is provided (magic link / invitation flows)', async () => {
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const { em, getKysely, persistMock } = buildProofEm(undefined)

    const service = new CustomerSessionService(em)
    await service.createSession(user, ['portal.view'])

    expect(getKysely).not.toHaveBeenCalled()
    expect(persistMock).toHaveBeenCalledTimes(1)
  })
})

describe('CustomerSessionService.hasActiveSessionForUser', () => {
  const userId = '33333333-3333-4333-8333-333333333333'
  const tenantId = '44444444-4444-4444-8444-444444444444'
  const organizationId = '55555555-5555-4555-8555-555555555555'

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('scopes the lookup to live sessions owned by that customer identity', async () => {
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const { CustomerUserSession } = await import('../data/entities')
    const findOneMock = jest.fn(async () => ({ id: 'live-session' }))
    const service = new CustomerSessionService({ findOne: findOneMock } as any)

    await expect(
      service.hasActiveSessionForUser({ userId, tenantId, organizationId }),
    ).resolves.toBe(true)

    const [entity, filter] = findOneMock.mock.calls[0] as unknown as [unknown, any]
    expect(entity).toBe(CustomerUserSession)
    expect(filter.user).toEqual({ id: userId, tenantId, organizationId })
    expect(filter.deletedAt).toBeNull()
    expect(filter.expiresAt.$gt).toBeInstanceOf(Date)
  })

  it('reports no active session once every session row is revoked', async () => {
    const { CustomerSessionService } = await import('../services/customerSessionService')
    const findOneMock = jest.fn(async () => null)
    const service = new CustomerSessionService({ findOne: findOneMock } as any)

    await expect(
      service.hasActiveSessionForUser({ userId, tenantId, organizationId }),
    ).resolves.toBe(false)
  })
})
