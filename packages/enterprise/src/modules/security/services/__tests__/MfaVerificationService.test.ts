import { ZodError } from 'zod'
import { MfaVerificationState } from '../../data/entities'
import type { EntityManager } from '@mikro-orm/postgresql'
import { emitSecurityEvent } from '../../events'
import { MfaProviderRegistry } from '../../lib/mfa-provider-registry'
import type { MfaProviderInterface } from '../../lib/mfa-provider-interface'
import {
  defaultSecurityModuleConfig,
  type SecurityModuleConfig,
} from '../../lib/security-config'
import { MFA_NO_METHODS_CONFIGURED_CODE } from '../../lib/mfa-error-codes'
import { MfaVerificationService } from '../MfaVerificationService'
import type { MfaEnforcementService } from '../MfaEnforcementService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (em: EntityManager, entity: never, where: never, options: never) => em.findOne(entity, where, options),
}))

jest.mock('../../events', () => ({
  emitSecurityEvent: jest.fn().mockResolvedValue(undefined),
}))

function createProvider(overrides?: Partial<MfaProviderInterface>): MfaProviderInterface {
  return {
    type: 'totp',
    label: 'Authenticator App',
    icon: 'Smartphone',
    allowMultiple: true,
    setupSchema: { parse: (value: unknown) => value } as never,
    verifySchema: { parse: (value: unknown) => value } as never,
    setup: jest.fn(async () => ({ setupId: 'setup-1', clientData: {} })),
    confirmSetup: jest.fn(async () => ({ metadata: {} })),
    prepareChallenge: jest.fn(async () => ({ clientData: { sent: true } })),
    verify: jest.fn(async () => true),
    ...overrides,
  }
}

function createServiceContext(
  securityConfig: SecurityModuleConfig = defaultSecurityModuleConfig,
) {
  const methods = [
    {
      id: 'method-1',
      userId: 'user-1',
      tenantId: 'tenant-1',
      type: 'totp',
      isActive: true,
      secret: 'SECRET',
      providerMetadata: {},
      deletedAt: null,
      createdAt: new Date(),
      lastUsedAt: null,
    },
  ]

  const challenges: Array<{
    id: string
    userId: string
    tenantId: string
    attempts: number
    expiresAt: Date
    methodType?: string | null
    methodId?: string | null
    providerChallenge?: Record<string, unknown> | null
    verifiedAt?: Date | null
    signInAttemptId?: string
  }> = []

  const execute = jest.fn(async (sql: string, params: unknown[]) => {
    if (sql.startsWith('UPDATE mfa_challenges SET attempts = attempts + 1')) {
      const [id, maxAttempts] = params as [string, number]
      const challenge = challenges.find((item) => item.id === id)
      if (!challenge || challenge.verifiedAt || challenge.attempts >= maxAttempts) {
        return []
      }
      challenge.attempts += 1
      return [{ attempts: challenge.attempts }]
    }
    if (sql.startsWith('UPDATE mfa_challenges SET expires_at')) {
      const [expiresAt, id] = params as [Date, string]
      const challenge = challenges.find((item) => item.id === id)
      if (challenge) {
        challenge.expiresAt = expiresAt
      }
      return []
    }
    return []
  })

  const states: MfaVerificationState[] = []
  const em = {
    execute: jest.fn(async () => [{ locked: true }]),
    transactional: jest.fn(async (callback: (em: unknown) => Promise<unknown>) => {
      const result = await callback(em)
      await em.flush()
      return result
    }),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => entity === MfaVerificationState ? { ...data, id: 'state-1' } : ({
      id: `challenge-${challenges.length + 1}`,
      userId: String(data.userId),
      tenantId: String(data.tenantId),
      attempts: Number(data.attempts ?? 0),
      expiresAt: data.expiresAt as Date,
      methodType: null,
      methodId: null,
      providerChallenge: null,
      verifiedAt: null,
    })),
    persist: jest.fn((challenge: (typeof challenges)[number]) => {
      if ('resetAt' in challenge) states.push(challenge as unknown as MfaVerificationState)
      else challenges.push(challenge)
    }),
    flush: jest.fn().mockResolvedValue(undefined),
    getConnection: jest.fn(() => ({ execute })),
    find: jest.fn(async () => methods),
    findOne: jest.fn(async (entity: unknown, query: Record<string, unknown>) => {
      if (entity === MfaVerificationState) return states.find((state) => state.userId === query.userId && state.tenantId === query.tenantId) ?? null
      if ('id' in query && 'userId' in query && 'isActive' in query) {
        return methods.find(
          (item) =>
            item.id === query.id &&
            item.userId === query.userId &&
            item.isActive === query.isActive &&
            item.deletedAt === query.deletedAt,
        ) ?? null
      }
      if ('signInAttemptId' in query) {
        return challenges.find((item) =>
          item.signInAttemptId === query.signInAttemptId && item.tenantId === query.tenantId && item.userId === query.userId,
        ) ?? null
      }
      if ('id' in query && !('type' in query)) {
        return challenges.find(
          (item) =>
            item.id === query.id &&
            (!('userId' in query) || item.userId === query.userId),
        ) ?? null
      }
      return methods.find(
        (item) =>
          item.userId === query.userId &&
          item.type === query.type &&
          item.isActive === query.isActive &&
          item.deletedAt === query.deletedAt,
      ) ?? null
    }),
  }

  const registry = new MfaProviderRegistry()
  const provider = createProvider()
  registry.register(provider)

  const mfaService = {
    verifyRecoveryCode: jest.fn(async () => true),
  }

  const mfaEnforcementService = {
    getEffectivePolicyForUser: jest.fn(async () => null),
  }

  const service = new MfaVerificationService(
    em as unknown as EntityManager,
    registry,
    mfaService as never,
    mfaEnforcementService as unknown as MfaEnforcementService,
    securityConfig,
  )

  return { service, em, registry, provider, mfaService, mfaEnforcementService, methods, challenges, states }
}

const mockedEmitSecurityEvent = emitSecurityEvent as jest.MockedFunction<typeof emitSecurityEvent>

describe('MfaVerificationService', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('createChallenge returns available methods and persists a challenge', async () => {
    const { service, challenges } = createServiceContext()

    const result = await service.createChallenge('user-1')

    expect(result.challengeId).toBe('challenge-1')
    expect(result.availableMethods).toEqual([
      { type: 'totp', label: 'Authenticator App', icon: 'Smartphone' },
    ])
    expect(challenges).toHaveLength(1)
  })

  test('createChallenge rejects when no active methods exist', async () => {
    const { service, em } = createServiceContext()
    em.find.mockResolvedValueOnce([])

    await expect(service.createChallenge('user-1')).rejects.toMatchObject({
      name: 'MfaVerificationServiceError',
      statusCode: 400,
      message: 'No MFA methods configured',
      code: MFA_NO_METHODS_CONFIGURED_CODE,
    })
  })

  test('createChallenge rejects when configured methods reference no registered providers without persisting an orphaned challenge', async () => {
    const { service, em } = createServiceContext()
    em.find.mockResolvedValueOnce([{
      id: 'method-unknown',
      userId: 'user-1',
      tenantId: 'tenant-1',
      type: 'hardware_token',
      isActive: true,
      providerMetadata: {},
      deletedAt: null,
      createdAt: new Date(),
      lastUsedAt: null,
    }])

    let caughtError: unknown
    try {
      await service.createChallenge('user-1')
    } catch (error) {
      caughtError = error
    }

    expect(caughtError).toMatchObject({
      name: 'MfaVerificationServiceError',
      statusCode: 400,
      message: 'No registered MFA providers are available for the configured methods',
    })
    expect((caughtError as { code?: string } | undefined)?.code).toBeUndefined()
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  test('createChallenge filters out methods disallowed by the active enforcement policy', async () => {
    const { service, mfaEnforcementService, methods } = createServiceContext()
    methods.push({
      id: 'method-2',
      userId: 'user-1',
      tenantId: 'tenant-1',
      type: 'passkey',
      isActive: true,
      providerMetadata: {},
      deletedAt: null,
      createdAt: new Date(),
      lastUsedAt: null,
    })
    mfaEnforcementService.getEffectivePolicyForUser.mockResolvedValueOnce({
      id: 'policy-1',
      isEnforced: true,
      allowedMethods: ['totp'],
    })

    const result = await service.createChallenge('user-1')

    expect(result.availableMethods).toEqual([
      { type: 'totp', label: 'Authenticator App', icon: 'Smartphone' },
    ])
  })

  test('prepareChallenge persists provider verification context on the challenge', async () => {
    const { service, challenges, registry } = createServiceContext()
    const provider = registry.get('totp')
    if (!provider) {
      throw new Error('Expected TOTP provider to be registered')
    }
    provider.prepareChallenge = jest.fn(async () => ({
      clientData: { sent: true },
      verifyContext: { challenge: { nonce: 'challenge-nonce' } },
    }))

    const created = await service.createChallenge('user-1')
    const result = await service.prepareChallenge(created.challengeId, 'totp', undefined, { userId: 'user-1' })

    expect(result).toEqual({ clientData: { sent: true }, verifyContext: { challenge: { nonce: 'challenge-nonce' } } })
    expect(challenges[0].methodType).toBe('totp')
    expect(challenges[0].providerChallenge).toEqual({ nonce: 'challenge-nonce' })
  })

  test('verifyChallenge marks challenge verified and emits event', async () => {
    const { service, challenges, methods } = createServiceContext()
    const created = await service.createChallenge('user-1')

    await service.prepareChallenge(created.challengeId, 'totp', undefined, { userId: 'user-1' })
    const verified = await service.verifyChallenge(created.challengeId, 'totp', { code: '123456' }, undefined, { userId: 'user-1' })

    expect(verified).toBe(true)
    expect(challenges[0].verifiedAt).toBeInstanceOf(Date)
    expect(challenges[0].methodType).toBe('totp')
    expect(challenges[0].methodId).toBe('method-1')
    expect(methods[0].lastUsedAt).toBeInstanceOf(Date)
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.verified', {
      userId: 'user-1',
      challengeId: 'challenge-1',
      methodType: 'totp',
    })
  })

  test('verifyChallenge increments attempts when method type changes mid-challenge', async () => {
    const { service, challenges } = createServiceContext()
    const created = await service.createChallenge('user-1')

    await service.prepareChallenge(created.challengeId, 'totp', undefined, { userId: 'user-1' })
    const verified = await service.verifyChallenge(created.challengeId, 'passkey', { code: '123456' }, undefined, { userId: 'user-1' })

    expect(verified).toBe(false)
    expect(challenges[0].attempts).toBe(1)
  })

  test('verifyChallenge expires the challenge after the maximum attempts', async () => {
    const { service, challenges, registry } = createServiceContext()
    const provider = registry.get('totp')
    if (!provider) {
      throw new Error('Expected TOTP provider to be registered')
    }
    provider.verify = jest.fn(async () => false)
    const created = await service.createChallenge('user-1')

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await service.verifyChallenge(created.challengeId, 'totp', { code: '000000' }, undefined, { userId: 'user-1' })
    }

    expect(challenges[0].attempts).toBe(5)
    expect(challenges[0].expiresAt.getTime()).toBeLessThanOrEqual(Date.now())
  })

  test('verifyChallenge uses the configured max attempts limit', async () => {
    const { service, challenges, registry } = createServiceContext({
      ...defaultSecurityModuleConfig,
      mfa: {
        ...defaultSecurityModuleConfig.mfa,
        maxAttempts: 2,
      },
    })
    const provider = registry.get('totp')
    if (!provider) {
      throw new Error('Expected TOTP provider to be registered')
    }
    provider.verify = jest.fn(async () => false)
    const created = await service.createChallenge('user-1')

    await service.verifyChallenge(created.challengeId, 'totp', { code: '000000' }, undefined, { userId: 'user-1' })
    await service.verifyChallenge(created.challengeId, 'totp', { code: '000000' }, undefined, { userId: 'user-1' })

    expect(challenges[0].attempts).toBe(2)
    expect(challenges[0].expiresAt.getTime()).toBeLessThanOrEqual(Date.now())
  })

  test('verifyChallenge rejects already verified challenges', async () => {
    const { service, challenges } = createServiceContext()
    const created = await service.createChallenge('user-1')
    challenges[0].verifiedAt = new Date()

    await expect(
      service.verifyChallenge(created.challengeId, 'totp', { code: '123456' }, undefined, { userId: 'user-1' }),
    ).rejects.toMatchObject({
      name: 'MfaVerificationServiceError',
      statusCode: 400,
      message: 'MFA challenge already verified',
    })
  })

  test('verification serializes account budget checks inside a transaction', async () => {
    const { service, em, provider } = createServiceContext()
    const created = await service.createChallenge('user-1')
    await service.verifyChallenge(created.challengeId, 'totp', { code: '123456' }, undefined, { userId: 'user-1' })
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(em.execute).toHaveBeenCalledWith(
      expect.stringContaining('pg_try_advisory_xact_lock'),
      ['security:mfa:tenant-1:user-1'],
    )
    em.execute.mockResolvedValueOnce([{ locked: false }])
    const second = await service.createChallenge('user-1')
    expect(await service.verifyChallenge(second.challengeId, 'totp', {}, undefined, { userId: 'user-1' })).toBe(false)
    expect(provider.verify).toHaveBeenCalledTimes(1)
  })

  test('fresh challenges share a temporary account lock and notify only on transition', async () => {
    const { service, provider, states } = createServiceContext()
    provider.verify = jest.fn(async () => false)
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const created = await service.createChallenge('user-1')
      expect(await service.verifyChallenge(created.challengeId, 'totp', {}, undefined, { userId: 'user-1' })).toBe(false)
    }
    provider.verify = jest.fn(async () => true)
    const created = await service.createChallenge('user-1')
    expect(await service.verifyChallenge(created.challengeId, 'totp', {}, undefined, { userId: 'user-1' })).toBe(false)
    expect(provider.verify).not.toHaveBeenCalled()
    expect(states[0].attempts).toBe(5)
    expect(states[0].lockedUntil?.getTime()).toBeGreaterThan(Date.now())
    expect(mockedEmitSecurityEvent).toHaveBeenCalledTimes(1)
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.verification_locked', {
      userId: 'user-1', tenantId: 'tenant-1', lockedUntil: states[0].lockedUntil?.toISOString(),
    })
    states[0].lockedUntil = new Date(Date.now() - 1)
    states[0].resetAt = states[0].lockedUntil
    expect(await service.verifyChallenge(created.challengeId, 'totp', {}, undefined, { userId: 'user-1' })).toBe(true)
    expect(states[0].attempts).toBe(0)
  })

  test.each([false, true])('invalid provider payloads consume budget while preserving their error (async=%s)', async (asynchronous) => {
    const { service, provider, states, challenges } = createServiceContext()
    const error = new ZodError([{ code: 'custom', path: ['code'], message: '[internal] Invalid proof' }])
    provider.verify = asynchronous
      ? jest.fn(() => Promise.reject(error))
      : jest.fn(() => { throw error })
    const { challengeId } = await service.createChallenge('user-1')
    await expect(service.verifyChallenge(challengeId, 'totp', {}, undefined, { userId: 'user-1' })).rejects.toBe(error)
    expect(states[0].attempts).toBe(1)
    expect(challenges[0].attempts).toBe(1)
  })

  test('verifyChallenge never advances attempts past the cap and locks out', async () => {
    const { service, challenges, registry } = createServiceContext({
      ...defaultSecurityModuleConfig,
      mfa: {
        ...defaultSecurityModuleConfig.mfa,
        maxAttempts: 3,
      },
    })
    const provider = registry.get('totp')
    if (!provider) {
      throw new Error('Expected TOTP provider to be registered')
    }
    provider.verify = jest.fn(async () => false)
    const created = await service.createChallenge('user-1')

    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await service.verifyChallenge(created.challengeId, 'totp', { code: '000000' }, undefined, { userId: 'user-1' })
      } catch {
        // After lockout the challenge is expired and getValidChallenge rejects further attempts.
      }
    }

    expect(challenges[0].attempts).toBe(3)
    expect(challenges[0].expiresAt.getTime()).toBeLessThanOrEqual(Date.now())
  })

  test('verifyChallenge rejects a method type disallowed by the enforcement policy', async () => {
    const { service, mfaEnforcementService } = createServiceContext()
    const created = await service.createChallenge('user-1')
    mfaEnforcementService.getEffectivePolicyForUser.mockResolvedValue({
      id: 'policy-1',
      isEnforced: true,
      allowedMethods: ['passkey'],
    })

    await expect(
      service.verifyChallenge(created.challengeId, 'totp', { code: '123456' }, undefined, { userId: 'user-1' }),
    ).rejects.toMatchObject({
      name: 'MfaVerificationServiceError',
      statusCode: 403,
    })
  })

  test('prepareChallenge rejects a method type disallowed by the enforcement policy', async () => {
    const { service, mfaEnforcementService } = createServiceContext()
    const created = await service.createChallenge('user-1')
    mfaEnforcementService.getEffectivePolicyForUser.mockResolvedValue({
      id: 'policy-1',
      isEnforced: true,
      allowedMethods: ['passkey'],
    })

    await expect(
      service.prepareChallenge(created.challengeId, 'totp', undefined, { userId: 'user-1' }),
    ).rejects.toMatchObject({
      name: 'MfaVerificationServiceError',
      statusCode: 403,
    })
  })

  test('verifyChallenge rejects with 404 when the challenge belongs to another user', async () => {
    const { service, challenges, registry } = createServiceContext()
    const provider = registry.get('totp')
    if (!provider) {
      throw new Error('Expected TOTP provider to be registered')
    }
    const created = await service.createChallenge('user-1')
    const challengeBefore = { ...challenges[0] }

    await expect(
      service.verifyChallenge(created.challengeId, 'totp', { code: '123456' }, undefined, { userId: 'user-2' }),
    ).rejects.toMatchObject({
      name: 'MfaVerificationServiceError',
      statusCode: 404,
      message: 'MFA challenge not found',
    })

    expect(provider.verify).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
    expect(challenges[0]).toEqual(challengeBefore)
  })

  test('rejects a challenge mapped to a different pending session', async () => {
    const { service, challenges, provider } = createServiceContext()
    const created = await service.createChallenge('user-1')
    Object.assign(challenges[0], { signInAttemptId: 'other-session' })

    await expect(service.verifyChallenge(
      created.challengeId,
      'totp',
      { code: '123456' },
      undefined,
      { userId: 'user-1', tenantId: 'tenant-1', sessionId: 'session-1' },
    )).rejects.toMatchObject({ statusCode: 404 })
    expect(provider.verify).not.toHaveBeenCalled()
  })

  test('preserves valid MFA and requests reconciliation after an audit-only write failure', async () => {
    const { service, em, challenges } = createServiceContext()
    const created = await service.createChallenge('user-1')
    Object.assign(challenges[0], { signInAttemptId: 'session-1' })
    em.execute
      .mockResolvedValueOnce([{ locked: true }])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('receipt temporarily unavailable'))

    await expect(service.verifyChallenge(
      created.challengeId,
      'totp',
      { code: '123456' },
      undefined,
      { userId: 'user-1', tenantId: 'tenant-1', sessionId: 'session-1' },
    )).resolves.toBe(true)
    expect(challenges[0].verifiedAt).toBeInstanceOf(Date)
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.mfa.verified',
      { userId: 'user-1', challengeId: created.challengeId, methodType: 'totp' },
      { tenantId: 'tenant-1', persistent: true },
    )
  })

  test('preserves recovery verification for the exact session when its receipt write fails', async () => {
    const { service, em, challenges } = createServiceContext()
    const first = await service.createChallenge('user-1')
    await service.createChallenge('user-1')
    challenges[0].signInAttemptId = 'session-1'
    challenges[1].signInAttemptId = 'session-2'
    em.execute
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('receipt temporarily unavailable'))

    await expect(service.verifyRecoveryCode('user-1', 'recovery-code', {
      tenantId: 'tenant-1', sessionId: 'session-1',
    })).resolves.toBe(true)

    expect(challenges[0].verifiedAt).toBeInstanceOf(Date)
    expect(challenges[1].verifiedAt).toBeNull()
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.mfa.verified',
      { userId: 'user-1', challengeId: first.challengeId, methodType: 'recovery' },
      { tenantId: 'tenant-1', persistent: true },
    )
  })

  test('verifyChallenge succeeds when scope.userId matches challenge.userId', async () => {
    const { service, challenges } = createServiceContext()
    const created = await service.createChallenge('user-1')

    const verified = await service.verifyChallenge(
      created.challengeId,
      'totp',
      { code: '123456' },
      undefined,
      { userId: 'user-1' },
    )

    expect(verified).toBe(true)
    expect(challenges[0].verifiedAt).toBeInstanceOf(Date)
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.verified', expect.objectContaining({ userId: 'user-1' }))
  })

  test('verifyChallenge deprecated no-scope overload fails closed with 404', async () => {
    const { service, challenges, registry } = createServiceContext()
    const provider = registry.get('totp')
    if (!provider) {
      throw new Error('Expected TOTP provider to be registered')
    }
    const created = await service.createChallenge('user-1')

    await expect(
      service.verifyChallenge(created.challengeId, 'totp', { code: '123456' }),
    ).rejects.toMatchObject({
      name: 'MfaVerificationServiceError',
      statusCode: 404,
      message: 'MFA challenge not found',
    })

    expect(provider.verify).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
    expect(challenges[0].verifiedAt).toBeFalsy()
    expect(challenges[0].attempts).toBe(0)
  })

  test('prepareChallenge rejects with 404 when the challenge belongs to another user', async () => {
    const { service, challenges, registry } = createServiceContext()
    const provider = registry.get('totp')
    if (!provider) {
      throw new Error('Expected TOTP provider to be registered')
    }
    const created = await service.createChallenge('user-1')
    const before = { ...challenges[0] }

    await expect(
      service.prepareChallenge(created.challengeId, 'totp', undefined, { userId: 'user-2' }),
    ).rejects.toMatchObject({
      name: 'MfaVerificationServiceError',
      statusCode: 404,
      message: 'MFA challenge not found',
    })

    expect(provider.prepareChallenge).not.toHaveBeenCalled()
    expect(challenges[0].methodType).toBe(before.methodType)
    expect(challenges[0].providerChallenge).toBe(before.providerChallenge)
  })

  test('prepareChallenge succeeds when scope.userId matches challenge.userId', async () => {
    const { service, challenges } = createServiceContext()
    const created = await service.createChallenge('user-1')

    const result = await service.prepareChallenge(created.challengeId, 'totp', undefined, { userId: 'user-1' })

    expect(result).toEqual({ clientData: { sent: true } })
    expect(challenges[0].methodType).toBe('totp')
  })

  test('prepareChallenge deprecated no-scope overload fails closed with 404', async () => {
    const { service, registry } = createServiceContext()
    const provider = registry.get('totp')
    if (!provider) {
      throw new Error('Expected TOTP provider to be registered')
    }
    const created = await service.createChallenge('user-1')

    await expect(
      service.prepareChallenge(created.challengeId, 'totp'),
    ).rejects.toMatchObject({
      name: 'MfaVerificationServiceError',
      statusCode: 404,
      message: 'MFA challenge not found',
    })

    expect(provider.prepareChallenge).not.toHaveBeenCalled()
  })

  test('verifyRecoveryCode delegates to MfaService', async () => {
    const { service, mfaService } = createServiceContext()

    const result = await service.verifyRecoveryCode('user-1', 'AABBCCDDEE')

    expect(result).toBe(true)
    expect(mfaService.verifyRecoveryCode).toHaveBeenCalledWith('user-1', 'AABBCCDDEE')
  })
})
