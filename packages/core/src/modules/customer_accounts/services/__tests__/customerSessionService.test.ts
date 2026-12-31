/** @jest-environment node */
import type { EntityManager } from '@mikro-orm/postgresql'
import {
  CustomerSessionService,
  CUSTOMER_JWT_AUDIENCE,
} from '@open-mercato/core/modules/customer_accounts/services/customerSessionService'
import { verifyAudienceJwt } from '@open-mercato/shared/lib/auth/jwt'
import { CustomerUserSession } from '@open-mercato/core/modules/customer_accounts/data/entities'
import { Tenant } from '@open-mercato/core/modules/directory/data/entities'

beforeAll(() => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-unit-tests'
})

describe('CustomerSessionService.signCustomerJwt', () => {
  const em = {} as EntityManager
  const service = new CustomerSessionService(em)
  const user = {
    id: 'user-1',
    tenantId: 'tenant-1',
    organizationId: 'org-1',
    email: 'customer@example.test',
    displayName: 'Customer',
    customerEntityId: null,
    personEntityId: null,
  } as Parameters<CustomerSessionService['signCustomerJwt']>[0]

  it('binds the sid claim to the token so it can be revoked later', () => {
    const sessionId = 'session-1'
    const token = service.signCustomerJwt(user, ['customer_portal.view'], sessionId)
    const payload = verifyAudienceJwt(CUSTOMER_JWT_AUDIENCE, token)

    expect(payload).toMatchObject({
      sub: 'user-1',
      sid: sessionId,
      type: 'customer',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      resolvedFeatures: ['customer_portal.view'],
      aud: 'customer',
      iss: 'open-mercato',
    })
  })

  it('leaves sealed e-mail and name out of the claims during a key outage (D50)', () => {
    const sealed = 'AAAAAAAAAAAAAAAA:YWJj:AAAAAAAAAAAAAAAAAAAAAA==:v1'
    const token = service.signCustomerJwt({ ...user, email: sealed, displayName: sealed }, [], 'session-3')
    const payload = verifyAudienceJwt(CUSTOMER_JWT_AUDIENCE, token)

    expect(payload).toMatchObject({ email: '', displayName: '' })
  })

  it('keeps readable e-mail and name in the claims', () => {
    const token = service.signCustomerJwt(user, [], 'session-4')
    expect(verifyAudienceJwt(CUSTOMER_JWT_AUDIENCE, token)).toMatchObject({ email: 'customer@example.test', displayName: 'Customer' })
  })

  it('produces tokens that fail verification under the staff audience', () => {
    const token = service.signCustomerJwt(user, [], 'session-2')
    expect(verifyAudienceJwt('staff', token)).toBeNull()
  })
})

describe('CustomerSessionService session lookup and revocation', () => {
  const sessionId = 'abcabcab-cabc-4abc-8abc-abcabcabcabc'

  function buildEm(
    session: { id: string; deletedAt: Date | null; expiresAt: Date } | null,
  ): EntityManager {
    return {
      findOne: jest.fn(async (entity: unknown, filter: Record<string, unknown>) => {
        if (entity !== CustomerUserSession) return null
        if (filter.id !== sessionId) return null
        if (session === null) return null
        if (session.deletedAt !== null) return null
        return session
      }),
      nativeUpdate: jest.fn(async () => 1),
    } as unknown as EntityManager
  }

  it('findActiveSessionById returns the session when active', async () => {
    const session = {
      id: sessionId,
      deletedAt: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    }
    const service = new CustomerSessionService(buildEm(session))

    await expect(service.findActiveSessionById(sessionId)).resolves.toMatchObject({
      id: sessionId,
    })
  })

  it('findActiveSessionById returns null when the session has been soft-deleted', async () => {
    const service = new CustomerSessionService(buildEm(null))

    await expect(service.findActiveSessionById(sessionId)).resolves.toBeNull()
  })

  it('findActiveSessionById returns null when the session has expired', async () => {
    const session = {
      id: sessionId,
      deletedAt: null,
      expiresAt: new Date(Date.now() - 1000),
    }
    const service = new CustomerSessionService(buildEm(session))

    await expect(service.findActiveSessionById(sessionId)).resolves.toBeNull()
  })

  it('binds an active session lookup to the JWT subject, tenant, and organization', async () => {
    const session = {
      id: sessionId,
      deletedAt: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    }
    const findOne = jest.fn(async () => session)
    const em = {
      findOne,
    } as unknown as EntityManager
    const service = new CustomerSessionService(em)

    await expect(service.findActiveSessionForClaims({
      sessionId,
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })).resolves.toMatchObject({ id: sessionId })
    expect(findOne).toHaveBeenCalledWith(CustomerUserSession, {
      id: sessionId,
      user: {
        id: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      deletedAt: null,
    })
  })
})

describe('CustomerSessionService.revokeOtherUserSessions', () => {
  it('soft-deletes every other active session of the user and keeps the current one', async () => {
    const nativeUpdate = jest.fn(async () => 2)
    const service = new CustomerSessionService({ nativeUpdate } as unknown as EntityManager)

    await service.revokeOtherUserSessions('user-1', 'session-keep')

    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerUserSession,
      { user: { id: 'user-1' }, deletedAt: null, id: { $ne: 'session-keep' } },
      { deletedAt: expect.any(Date) },
    )
  })

  it('revokes every session of the user when no current session is known', async () => {
    const nativeUpdate = jest.fn(async () => 1)
    const service = new CustomerSessionService({ nativeUpdate } as unknown as EntityManager)

    await service.revokeOtherUserSessions('user-1', null)

    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerUserSession,
      { user: { id: 'user-1' }, deletedAt: null },
      { deletedAt: expect.any(Date) },
    )
  })
})

describe('CustomerSessionService sessionsRevokedAt and concurrent revocation guards (#14965)', () => {
  const sessionId = '55555555-5555-4555-8555-555555555555'
  const userId = '66666666-6666-4666-8666-666666666666'
  const tenantId = '77777777-7777-4777-8777-777777777777'
  const organizationId = '88888888-8888-4888-8888-888888888888'

  function buildService(options: {
    sessionCreatedAt?: Date | string | null
    sessionsRevokedAt?: Date | string | null
    nativeUpdateResult?: number
  }) {
    const user = {
      id: userId,
      tenantId,
      organizationId,
      email: 'portal@example.test',
      displayName: 'Portal User',
      isActive: true,
      deletedAt: null,
      sessionsRevokedAt: options.sessionsRevokedAt ?? null,
      customerEntityId: null,
      personEntityId: null,
    }
    const session = {
      id: sessionId,
      user,
      deletedAt: null,
      createdAt: options.sessionCreatedAt,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    }
    const findOne = jest.fn(async (entity: unknown) => {
      if (entity === CustomerUserSession) return session
      if (entity === Tenant) return { id: tenantId, isActive: true, deletedAt: null }
      return null
    })
    const nativeUpdate = jest.fn(async () => options.nativeUpdateResult ?? 1)
    const em = { findOne, nativeUpdate } as unknown as EntityManager
    return { service: new CustomerSessionService(em), findOne, nativeUpdate }
  }

  it('findByToken rejects a session created before user.sessionsRevokedAt', async () => {
    const revokedAt = new Date('2026-12-30T10:00:00.500Z')
    const createdAt = new Date('2026-12-30T10:00:00.400Z')
    const { service } = buildService({ sessionCreatedAt: createdAt, sessionsRevokedAt: revokedAt })

    await expect(service.findByToken('raw-token')).resolves.toBeNull()
  })

  it('findByToken fails closed when sessionsRevokedAt is set and session.createdAt is missing', async () => {
    const { service } = buildService({
      sessionCreatedAt: undefined,
      sessionsRevokedAt: new Date('2026-12-30T10:00:00.500Z'),
    })

    await expect(service.findByToken('raw-token')).resolves.toBeNull()
  })

  it('findByToken accepts a session created at or after user.sessionsRevokedAt', async () => {
    const revokedAt = new Date('2026-12-30T10:00:00.500Z')
    const { service, findOne } = buildService({ sessionCreatedAt: revokedAt, sessionsRevokedAt: revokedAt })

    await expect(service.findByToken('raw-token')).resolves.toMatchObject({ id: sessionId })
    expect(findOne).toHaveBeenCalledWith(
      CustomerUserSession,
      { tokenHash: expect.any(String), deletedAt: null },
      { populate: ['user'], refresh: true },
    )
  })

  it('findByToken parses ISO string timestamps and rejects pre-revocation sessions', async () => {
    const { service } = buildService({
      sessionCreatedAt: '2026-12-30T10:00:00.400Z',
      sessionsRevokedAt: '2026-12-30T10:00:00.500Z',
    })

    await expect(service.findByToken('raw-token')).resolves.toBeNull()
  })

  it('findByToken fails closed when sessionsRevokedAt or session.createdAt is an invalid timestamp', async () => {
    const invalidRevoked = buildService({
      sessionCreatedAt: new Date('2026-12-30T10:00:00.600Z'),
      sessionsRevokedAt: 'not-a-timestamp',
    })
    await expect(invalidRevoked.service.findByToken('raw-token')).resolves.toBeNull()

    const invalidCreated = buildService({
      sessionCreatedAt: new Date('invalid'),
      sessionsRevokedAt: new Date('2026-12-30T10:00:00.500Z'),
    })
    await expect(invalidCreated.service.findByToken('raw-token')).resolves.toBeNull()
  })

  it('refreshSession rejects a pre-revocation session without touching lastUsedAt', async () => {
    const revokedAt = new Date('2026-12-30T10:00:00.500Z')
    const createdAt = new Date('2026-12-30T09:59:59.000Z')
    const { service, nativeUpdate } = buildService({ sessionCreatedAt: createdAt, sessionsRevokedAt: revokedAt })

    await expect(service.refreshSession('raw-token', ['portal.orders.view'])).resolves.toBeNull()
    expect(nativeUpdate).not.toHaveBeenCalled()
  })

  it('refreshSession returns null when the session is concurrently soft-deleted before nativeUpdate', async () => {
    const { service, nativeUpdate } = buildService({
      sessionCreatedAt: new Date('2026-12-30T10:00:00.600Z'),
      sessionsRevokedAt: new Date('2026-12-30T10:00:00.500Z'),
      nativeUpdateResult: 0,
    })

    await expect(service.refreshSession('raw-token', ['portal.orders.view'])).resolves.toBeNull()
    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerUserSession,
      { id: sessionId, deletedAt: null },
      { lastUsedAt: expect.any(Date) },
    )
  })

  it('refreshSession issues a new JWT for a post-revocation active session', async () => {
    const { service, nativeUpdate } = buildService({
      sessionCreatedAt: new Date('2026-12-30T10:00:00.600Z'),
      sessionsRevokedAt: new Date('2026-12-30T10:00:00.500Z'),
      nativeUpdateResult: 1,
    })

    const result = await service.refreshSession('raw-token', ['portal.orders.view'])
    expect(result).toMatchObject({ user: { id: userId } })
    expect(typeof result?.jwt).toBe('string')
    expect(nativeUpdate).toHaveBeenCalledWith(
      CustomerUserSession,
      { id: sessionId, deletedAt: null },
      { lastUsedAt: expect.any(Date) },
    )
  })
})
