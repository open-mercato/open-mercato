import { ZodError } from 'zod'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import * as telemetryRuntime from '@open-mercato/shared/lib/telemetry/runtime'
import { MfaChallenge, MfaVerificationState } from '../../data/entities'
import { LockMode, type EntityManager } from '@mikro-orm/postgresql'
import { emitSecurityEvent } from '../../events'
import { MfaProviderRegistry } from '../../lib/mfa-provider-registry'
import type { MfaProviderInterface } from '../../lib/mfa-provider-interface'
import {
  defaultSecurityModuleConfig,
  type SecurityModuleConfig,
} from '../../lib/security-config'
import { MFA_NO_METHODS_CONFIGURED_CODE } from '../../lib/mfa-error-codes'
import { MfaChallengeFlow, MfaChallengeStep } from '../../data/entities'
import { deriveStaffSignInAttemptId } from '@open-mercato/shared/lib/events/staff-sign-in'
import { MfaVerificationService } from '../MfaVerificationService'
import type { MfaEnforcementService } from '../MfaEnforcementService'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn((em: EntityManager, entity: never, where: never, options: never) => em.findOne(entity, where, options)),
}))

const mockedFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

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
  const methods: Array<{
    id: string
    principalType?: string
    userId: string
    tenantId: string
    organizationId?: string | null
    type: string
    isActive: boolean
    secret?: string
    providerMetadata: Record<string, unknown>
    deletedAt: Date | null
    createdAt: Date
    lastUsedAt: Date | null
  }> = [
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
    principalType: string
    userId: string
    tenantId: string
    organizationId?: string | null
    flow?: string | null
    step?: string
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
      const [id, principalType, maxAttempts] = params as [string, string, number]
      const challenge = challenges.find((item) => item.id === id && item.principalType === principalType)
      if (!challenge || challenge.verifiedAt || challenge.attempts >= maxAttempts) {
        return []
      }
      challenge.attempts += 1
      return [{ attempts: challenge.attempts }]
    }
    if (sql.startsWith('UPDATE mfa_challenges SET expires_at')) {
      const [expiresAt, id, principalType] = params as [Date, string, string]
      const challenge = challenges.find((item) => item.id === id && item.principalType === principalType)
      if (challenge) {
        challenge.expiresAt = expiresAt
      }
      return []
    }
    if (sql.startsWith('UPDATE mfa_challenges SET verified_at')) {
      const [verifiedAt, methodType, id, userId, principalType, now] = params as [Date, string | null, string, string, string, Date?]
      const challenge = challenges.find((item) =>
        item.id === id
        && item.userId === userId
        && item.principalType === principalType
        && !item.verifiedAt
        && (!now || item.expiresAt.getTime() > now.getTime()))
      if (!challenge) return []
      challenge.verifiedAt = verifiedAt
      if (methodType) challenge.methodType = methodType
      return [{ id: challenge.id }]
    }
    return []
  })

  const states: MfaVerificationState[] = []
  const em = {
    execute: jest.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('pg_try_advisory_xact_lock')) return [{ locked: true }]
      if (sql.includes('pg_advisory_xact_lock')) return []
      return execute(sql, params)
    }),
    transactional: jest.fn(async (callback: (em: unknown) => Promise<unknown>) => {
      const result = await callback(em)
      await em.flush()
      return result
    }),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => entity === MfaVerificationState ? { ...data, id: 'state-1' } : ({
      id: `challenge-${challenges.length + 1}`,
      principalType: String(data.principalType ?? 'user'),
      userId: String(data.userId),
      tenantId: String(data.tenantId),
      organizationId: (data.organizationId as string | null | undefined) ?? null,
      flow: (data.flow as string | null | undefined) ?? null,
      step: String(data.step ?? 'challenge'),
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
    nativeUpdate: jest.fn(async (entity: unknown, where: Record<string, unknown>, data: Record<string, unknown>) => {
      if (entity !== MfaChallenge) return 0
      let updated = 0
      const idFilter = where.id as { $ne?: string } | undefined
      const expiresFilter = where.expiresAt as { $gt?: Date } | undefined
      for (const item of challenges) {
        if (where.userId !== undefined && item.userId !== where.userId) continue
        if (where.principalType !== undefined && item.principalType !== where.principalType) continue
        if (where.tenantId !== undefined && item.tenantId !== where.tenantId) continue
        if (where.step !== undefined && item.step !== where.step) continue
        if (where.verifiedAt === null && item.verifiedAt !== null) continue
        if (idFilter?.$ne !== undefined && item.id === idFilter.$ne) continue
        if (expiresFilter?.$gt !== undefined && item.expiresAt.getTime() <= expiresFilter.$gt.getTime()) continue
        if (data.expiresAt instanceof Date) item.expiresAt = data.expiresAt
        updated += 1
      }
      return updated
    }),
    find: jest.fn(async (_entity: unknown, query: Record<string, unknown>) => methods.filter((item) =>
      item.userId === query.userId && (item.principalType ?? 'user') === query.principalType)),
    findOne: jest.fn(async (entity: unknown, query: Record<string, unknown>) => {
      if (entity === MfaVerificationState) {
        return states.find((state) =>
          state.userId === query.userId
          && state.principalType === query.principalType
          && state.tenantId === query.tenantId) ?? null
      }
      if ('id' in query && 'userId' in query && 'isActive' in query) {
        return methods.find(
          (item) =>
            item.id === query.id &&
            item.userId === query.userId &&
            (item.principalType ?? 'user') === query.principalType &&
            item.isActive === query.isActive &&
            item.deletedAt === query.deletedAt,
        ) ?? null
      }
      if ('signInAttemptId' in query) {
        if (query.signInAttemptId === null) {
          return [...challenges].reverse().find((item) =>
            (item.signInAttemptId ?? null) === null
            && (!('tenantId' in query) || item.tenantId === query.tenantId)
            && item.userId === query.userId
            && (!('principalType' in query) || item.principalType === query.principalType)
            && (!('step' in query) || item.step === query.step)
            && (!('verifiedAt' in query) || item.verifiedAt === query.verifiedAt)
            && (!('expiresAt' in query) || item.expiresAt > ((query.expiresAt as { $gt: Date }).$gt)),
          ) ?? null
        }
        return challenges.find((item) =>
          item.signInAttemptId === query.signInAttemptId && item.tenantId === query.tenantId && item.userId === query.userId,
        ) ?? null
      }
      if ('id' in query && !('type' in query)) {
        return challenges.find(
          (item) =>
            item.id === query.id &&
            (!('userId' in query) || item.userId === query.userId) &&
            (!('principalType' in query) || item.principalType === query.principalType),
        ) ?? null
      }
      return methods.find(
        (item) =>
          item.userId === query.userId &&
          (item.principalType ?? 'user') === query.principalType &&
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
    claimRecoveryCode: jest.fn(async () => true),
    emitRecoveryCodeUsed: jest.fn(async () => undefined),
  }

  const mfaEnforcementService = {
    getEffectivePolicyForUser: jest.fn(async (): Promise<unknown> => null),
    resolveEffectivePolicy: jest.fn(async (): Promise<unknown> => null),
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

  test('createChallenge distinguishes policy-ineligible enrollment from a user with no active methods', async () => {
    const { service, em, mfaEnforcementService } = createServiceContext()
    mfaEnforcementService.getEffectivePolicyForUser.mockResolvedValue({
      id: 'policy-1',
      isEnforced: true,
      allowedMethods: ['passkey'],
    })

    await expect(service.createChallenge('user-1')).rejects.toMatchObject({
      message: '[internal] No configured MFA methods are allowed by the effective policy',
      code: undefined,
    })

    em.find.mockResolvedValueOnce([])
    await expect(service.createChallenge('user-1')).rejects.toMatchObject({
      code: MFA_NO_METHODS_CONFIGURED_CODE,
    })
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
  })

  test('describeChallenge preserves the no-methods error when a policy change excludes the enrolled factor', async () => {
    const { service, mfaEnforcementService } = createServiceContext()
    const { challengeId } = await service.createChallenge('user-1')
    mfaEnforcementService.getEffectivePolicyForUser.mockResolvedValueOnce({
      id: 'policy-1',
      isEnforced: true,
      allowedMethods: ['passkey'],
    })

    await expect(service.describeChallenge(challengeId, { userId: 'user-1' })).rejects.toMatchObject({
      statusCode: 400,
      message: 'No MFA methods configured',
      code: MFA_NO_METHODS_CONFIGURED_CODE,
    })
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
      principalType: 'user',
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
      userId: 'user-1', principalType: 'user', tenantId: 'tenant-1', lockedUntil: states[0].lockedUntil?.toISOString(),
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
      { userId: 'user-1', principalType: 'user', challengeId: created.challengeId, methodType: 'totp' },
      { tenantId: 'tenant-1', persistent: true },
    )
  })

  test('preserves recovery verification for the exact session when its receipt write fails', async () => {
    const { service, em, challenges } = createServiceContext()
    const first = await service.createChallenge('user-1')
    await service.createChallenge('user-1')
    challenges[0].signInAttemptId = deriveStaffSignInAttemptId('session-1')
    challenges[1].signInAttemptId = deriveStaffSignInAttemptId('session-2')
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
      { userId: 'user-1', principalType: 'user', challengeId: first.challengeId, methodType: 'recovery' },
      { tenantId: 'tenant-1', persistent: true },
    )
  })

  test('preserves recovery verification and queues reconciliation when audit challenge lookup transaction fails', async () => {
    const { service, em } = createServiceContext()
    em.transactional.mockRejectedValueOnce(new Error('challenge transaction commit failed'))

    await expect(service.verifyRecoveryCode('user-1', 'recovery-code', {
      tenantId: 'tenant-1', sessionId: 'session-1',
    })).resolves.toBe(true)

    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.mfa.verified',
      expect.objectContaining({
        userId: 'user-1',
        principalType: 'user',
        signInAttemptId: deriveStaffSignInAttemptId('session-1'),
        methodType: 'recovery',
        verifiedAt: expect.any(String),
      }),
      { tenantId: 'tenant-1', persistent: true },
    )
  })

  test('verifyChallenge locks the scoped challenge row before accepting verification', async () => {
    const { service, em, challenges } = createServiceContext()
    const created = await service.createChallenge('user-1')

    const verified = await service.verifyChallenge(
      created.challengeId,
      'totp',
      { code: '123456' },
      undefined,
      { userId: 'user-1' },
    )

    expect(verified).toBe(true)
    expect(em.findOne).toHaveBeenCalledWith(
      MfaChallenge,
      { id: created.challengeId, userId: 'user-1', principalType: 'user' },
      { refresh: true, lockMode: LockMode.PESSIMISTIC_WRITE },
    )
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
    expect(mfaService.verifyRecoveryCode).toHaveBeenCalledWith({ type: 'user', id: 'user-1' }, 'AABBCCDDEE')
  })

  test('verifyRecoveryCode forwards a customer principal to MfaService', async () => {
    const { service, mfaService } = createServiceContext()

    await service.verifyRecoveryCode({ type: 'customer_user', id: 'customer-1' }, 'AABBCCDDEE')

    expect(mfaService.verifyRecoveryCode).toHaveBeenCalledWith({ type: 'customer_user', id: 'customer-1' }, 'AABBCCDDEE')
  })

  test('verifyStaffRecoveryChallenge ends the challenge and locks verification state after maxAttempts failures', async () => {
    const { service, mfaService, challenges, states } = createServiceContext({
      ...defaultSecurityModuleConfig,
      mfa: { ...defaultSecurityModuleConfig.mfa, maxAttempts: 3 },
    })
    const created = await service.createChallenge('user-1')
    mfaService.claimRecoveryCode.mockResolvedValue(false)

    await expect(service.verifyStaffRecoveryChallenge('user-1', 'ab cd', {
      challengeId: created.challengeId,
      tenantId: 'tenant-1',
    })).resolves.toEqual({ status: 'invalid', attemptsRemaining: 2 })

    await expect(service.verifyStaffRecoveryChallenge('user-1', '0123456789', {
      challengeId: created.challengeId,
      tenantId: 'tenant-1',
    })).resolves.toEqual({ status: 'invalid', attemptsRemaining: 1 })

    await expect(service.verifyStaffRecoveryChallenge('user-1', '0123456789', {
      challengeId: created.challengeId,
      tenantId: 'tenant-1',
    })).resolves.toEqual({ status: 'invalid', attemptsRemaining: 0 })

    expect(challenges[0].attempts).toBe(3)
    expect(challenges[0].expiresAt.getTime()).toBeLessThanOrEqual(Date.now())
    expect(states[0].attempts).toBe(3)
    expect(states[0].lockedUntil?.getTime()).toBeGreaterThan(Date.now())
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.mfa.verification_locked',
      expect.objectContaining({ userId: 'user-1', principalType: 'user', tenantId: 'tenant-1' }),
    )

    mfaService.claimRecoveryCode.mockClear()
    mfaService.claimRecoveryCode.mockResolvedValue(true)

    await expect(service.verifyStaffRecoveryChallenge('user-1', 'ABCDE12345', {
      challengeId: created.challengeId,
      tenantId: 'tenant-1',
    })).resolves.toEqual({ status: 'gone' })
    expect(mfaService.claimRecoveryCode).not.toHaveBeenCalled()

    const freshChallenge = await service.createChallenge('user-1')
    const lockedUntilBefore = states[0].lockedUntil
    await expect(service.verifyStaffRecoveryChallenge('user-1', 'ABCDE12345', {
      challengeId: freshChallenge.challengeId,
      tenantId: 'tenant-1',
    })).resolves.toEqual({ status: 'locked' })
    expect(states[0].lockedUntil).toBe(lockedUntilBefore)
    expect(mfaService.claimRecoveryCode).not.toHaveBeenCalled()
  })

  test('verifyStaffRecoveryChallenge verifies once, resets failure state, and refuses replay', async () => {
    const { service, mfaService, challenges, states } = createServiceContext({
      ...defaultSecurityModuleConfig,
      mfa: { ...defaultSecurityModuleConfig.mfa, maxAttempts: 5 },
    })
    const created = await service.createChallenge('user-1')
    challenges[0].signInAttemptId = 'session-1'
    mfaService.claimRecoveryCode.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

    await expect(service.verifyStaffRecoveryChallenge('user-1', '0123456789', {
      challengeId: created.challengeId,
      tenantId: 'tenant-1',
      sessionId: 'session-1',
    })).resolves.toEqual({ status: 'invalid', attemptsRemaining: 4 })

    await expect(service.verifyStaffRecoveryChallenge('user-1', 'ABCDE12345', {
      challengeId: created.challengeId,
      tenantId: 'tenant-1',
      sessionId: 'session-1',
    })).resolves.toEqual({ status: 'verified' })

    expect(challenges[0].verifiedAt).toBeInstanceOf(Date)
    expect(challenges[0].methodType).toBe('recovery_code')
    expect(states[0].attempts).toBe(0)
    expect(states[0].lockedUntil).toBeNull()
    expect(mfaService.emitRecoveryCodeUsed).toHaveBeenCalledWith({ type: 'user', id: 'user-1' })

    mfaService.claimRecoveryCode.mockClear()
    await expect(service.verifyStaffRecoveryChallenge('user-1', 'FEDCBA9876', {
      challengeId: created.challengeId,
      tenantId: 'tenant-1',
      sessionId: 'session-1',
    })).resolves.toEqual({ status: 'gone' })
    expect(mfaService.claimRecoveryCode).not.toHaveBeenCalled()
  })

  test('verifyStaffRecoveryChallenge rejects concurrent contention and mismatched session binding before hashing', async () => {
    const { service, em, mfaService, challenges } = createServiceContext()
    const created = await service.createChallenge('user-1')
    challenges[0].signInAttemptId = 'session-1'

    await expect(service.verifyStaffRecoveryChallenge('user-1', 'ABCDE12345', {
      challengeId: created.challengeId,
      tenantId: 'tenant-1',
      sessionId: 'other-session',
    })).resolves.toEqual({ status: 'gone' })
    expect(mfaService.claimRecoveryCode).not.toHaveBeenCalled()

    em.execute.mockResolvedValueOnce([{ locked: false }])
    await expect(service.verifyStaffRecoveryChallenge('user-1', 'ABCDE12345', {
      challengeId: created.challengeId,
      tenantId: 'tenant-1',
      sessionId: 'session-1',
    })).resolves.toEqual({ status: 'locked' })
    expect(mfaService.claimRecoveryCode).not.toHaveBeenCalled()
  })

  test('verifyStaffRecoveryChallenge legacy fallback inspects only the latest challenge and never hops past a spent one', async () => {
    const { service, mfaService, challenges } = createServiceContext()
    await service.createChallenge('user-1')
    await service.createChallenge('user-1')
    challenges[1].verifiedAt = new Date()

    await expect(service.verifyStaffRecoveryChallenge('user-1', 'ABCDE12345', {
      tenantId: 'tenant-1',
    })).resolves.toEqual({ status: 'gone' })

    expect(mfaService.claimRecoveryCode).not.toHaveBeenCalled()
    expect(challenges[0].verifiedAt).toBeNull()
  })

  test('verifyStaffRecoveryChallenge preserves committed verification and lockout when post-commit event emission fails', async () => {
    const reportError = jest.fn()
    const telemetrySpy = jest.spyOn(telemetryRuntime, 'getTelemetryRuntime').mockReturnValue({
      reportError,
    } as never)
    try {
      const { service, mfaService } = createServiceContext({
        ...defaultSecurityModuleConfig,
        mfa: { ...defaultSecurityModuleConfig.mfa, maxAttempts: 1 },
      })
      const verifiedChallenge = await service.createChallenge('user-1')
      const recoveryEventError = new Error('event bus down')
      const verifiedEventError = new Error('verified event bus down')
      mfaService.claimRecoveryCode.mockResolvedValueOnce(true)
      mfaService.emitRecoveryCodeUsed.mockRejectedValueOnce(recoveryEventError)
      mockedEmitSecurityEvent.mockRejectedValueOnce(verifiedEventError)

      await expect(service.verifyStaffRecoveryChallenge('user-1', 'ABCDE12345', {
        challengeId: verifiedChallenge.challengeId,
        tenantId: 'tenant-1',
      })).resolves.toEqual({ status: 'verified' })

      expect(reportError).toHaveBeenCalledWith(recoveryEventError, {
        module: 'security',
        code: 'security.mfa_recovery_used_event_failed',
      })
      expect(reportError).toHaveBeenCalledWith(verifiedEventError, {
        module: 'security',
        code: 'security.mfa_verified_event_failed',
      })

      const lockedChallenge = await service.createChallenge('user-1')
      const lockEventError = new Error('lock event failed')
      mfaService.claimRecoveryCode.mockResolvedValueOnce(false)
      mockedEmitSecurityEvent.mockRejectedValueOnce(lockEventError)

      await expect(service.verifyStaffRecoveryChallenge('user-1', '0123456789', {
        challengeId: lockedChallenge.challengeId,
        tenantId: 'tenant-1',
      })).resolves.toEqual({ status: 'invalid', attemptsRemaining: 0 })

      expect(reportError).toHaveBeenCalledWith(lockEventError, {
        module: 'security',
        code: 'security.mfa_verification_locked_event_failed',
      })
    } finally {
      telemetrySpy.mockRestore()
    }
  })

  test('markChallengeVerified is single-use and rejects expired challenges', async () => {
    const { service, challenges } = createServiceContext()
    const created = await service.createChallenge('user-1')

    await expect(service.markChallengeVerified(created.challengeId, 'user-1', 'totp')).resolves.toBe(true)
    await expect(service.markChallengeVerified(created.challengeId, 'user-1', 'totp')).resolves.toBe(false)

    const expired = await service.createChallenge('user-1')
    challenges[1].expiresAt = new Date(Date.now() - 1000)
    await expect(service.markChallengeVerified(expired.challengeId, 'user-1', 'totp')).resolves.toBe(false)
  })

  test('expirePendingEnrollmentChallenges expires only unverified enroll challenges for the matching principal and tenant', async () => {
    const { service, challenges, methods } = createServiceContext()
    const customerPrincipal = { type: 'customer_user' as const, id: 'customer-1' }
    const otherPrincipal = { type: 'customer_user' as const, id: 'customer-2' }
    methods.push({
      id: 'customer-method-1',
      principalType: 'customer_user',
      userId: 'customer-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'totp',
      isActive: true,
      secret: 'SECRET',
      providerMetadata: {},
      deletedAt: null,
      createdAt: new Date(),
      lastUsedAt: null,
    })

    const enrollA = await service.createChallenge(customerPrincipal, { step: MfaChallengeStep.ENROLL, tenantId: 'tenant-1' })
    const enrollB = await service.createChallenge(customerPrincipal, { step: MfaChallengeStep.ENROLL, tenantId: 'tenant-1' })
    const enrollOtherTenant = await service.createChallenge(customerPrincipal, { step: MfaChallengeStep.ENROLL, tenantId: 'tenant-2' })
    const enrollOtherPrincipal = await service.createChallenge(otherPrincipal, { step: MfaChallengeStep.ENROLL, tenantId: 'tenant-1' })
    const regularChallenge = await service.createChallenge(customerPrincipal, { step: MfaChallengeStep.CHALLENGE, tenantId: 'tenant-1' })

    const expiredCount = await service.expirePendingEnrollmentChallenges(customerPrincipal, {
      tenantId: 'tenant-1',
      excludeChallengeId: enrollA.challengeId,
    })

    expect(expiredCount).toBe(1)
    expect(challenges.find((item) => item.id === enrollA.challengeId)?.expiresAt.getTime()).toBeGreaterThan(Date.now())
    expect(challenges.find((item) => item.id === enrollB.challengeId)?.expiresAt.getTime()).toBeLessThanOrEqual(Date.now())
    expect(challenges.find((item) => item.id === enrollOtherTenant.challengeId)?.expiresAt.getTime()).toBeGreaterThan(Date.now())
    expect(challenges.find((item) => item.id === enrollOtherPrincipal.challengeId)?.expiresAt.getTime()).toBeGreaterThan(Date.now())
    expect(challenges.find((item) => item.id === regularChallenge.challengeId)?.expiresAt.getTime()).toBeGreaterThan(Date.now())
    await expect(service.markChallengeVerified(enrollB.challengeId, customerPrincipal, 'totp')).resolves.toBe(false)
  })

  test('runWithEnrollmentConfirmationLock runs work when lock is acquired, supports wait mode, and skips when busy', async () => {
    const { service, em } = createServiceContext()
    const principal = { type: 'customer_user' as const, id: 'customer-1' }
    const work = jest.fn(async () => 'done')

    await expect(service.runWithEnrollmentConfirmationLock(principal, 'tenant-1', work)).resolves.toEqual({
      acquired: true,
      value: 'done',
    })
    expect(work).toHaveBeenCalledTimes(1)

    await expect(service.runWithEnrollmentConfirmationLock(principal, 'tenant-1', work, { mode: 'wait' })).resolves.toEqual({
      acquired: true,
      value: 'done',
    })
    expect(work).toHaveBeenCalledTimes(2)
    expect(em.execute).toHaveBeenCalledWith(
      'select pg_advisory_xact_lock(hashtextextended(?::text, 0))',
      ['security:mfa:enrollment:customer_user:customer-1:tenant-1:confirm'],
    )

    em.execute.mockResolvedValueOnce([{ locked: false }])
    await expect(service.runWithEnrollmentConfirmationLock(principal, 'tenant-1', work)).resolves.toEqual({
      acquired: false,
    })
    expect(work).toHaveBeenCalledTimes(2)
  })

  describe('customer_user principal', () => {
    const customerPrincipal = { type: 'customer_user' as const, id: 'customer-1' }

    function addCustomerMethod(methods: ReturnType<typeof createServiceContext>['methods'], type = 'totp') {
      methods.push({
        id: `customer-method-${methods.length + 1}`,
        principalType: 'customer_user',
        userId: 'customer-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        type,
        isActive: true,
        secret: 'SECRET',
        providerMetadata: {},
        deletedAt: null,
        createdAt: new Date(),
        lastUsedAt: null,
      })
    }

    test('createChallenge persists principal type, flow, step and organization', async () => {
      const { service, em, methods, challenges, mfaEnforcementService } = createServiceContext()
      addCustomerMethod(methods)

      await service.createChallenge(customerPrincipal, {
        flow: MfaChallengeFlow.MAGIC_LINK,
        organizationId: 'org-1',
      })

      expect(em.create).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        principalType: 'customer_user',
        userId: 'customer-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        flow: 'magic_link',
        step: 'challenge',
      }))
      expect(challenges[0]).toMatchObject({ principalType: 'customer_user', step: 'challenge', flow: 'magic_link' })
      expect(mfaEnforcementService.getEffectivePolicyForUser).not.toHaveBeenCalled()
    })

    test('createChallenge ignores backoffice methods of the same id', async () => {
      const { service } = createServiceContext()

      await expect(service.createChallenge({ type: 'customer_user', id: 'user-1' })).rejects.toMatchObject({
        statusCode: 400,
        code: MFA_NO_METHODS_CONFIGURED_CODE,
      })
    })

    test('createChallenge and verifyChallenge keep an enrolled method the portal policy no longer allows', async () => {
      const { service, methods, mfaEnforcementService } = createServiceContext()
      addCustomerMethod(methods)
      mfaEnforcementService.resolveEffectivePolicy.mockResolvedValue({
        id: 'policy-portal',
        isEnforced: true,
        allowedMethods: ['passkey'],
      })

      const created = await service.createChallenge(customerPrincipal, { tenantId: 'tenant-1', organizationId: 'org-1' })
      expect(created.availableMethods.map((method) => method.type)).toEqual(['totp'])

      await expect(service.verifyChallenge(
        created.challengeId,
        'totp',
        { code: '123456' },
        undefined,
        { userId: 'customer-1', principalType: 'customer_user' },
      )).resolves.toBe(true)
    })

    test('createChallenge in the enroll step needs no methods and lists policy-allowed providers', async () => {
      const { service, registry, challenges, mfaEnforcementService } = createServiceContext()
      registry.register(createProvider({ type: 'passkey', label: 'Passkey', icon: 'Key' }))
      mfaEnforcementService.resolveEffectivePolicy.mockResolvedValue({
        id: 'policy-portal',
        isEnforced: true,
        allowedMethods: ['totp'],
      })

      const result = await service.createChallenge(customerPrincipal, {
        step: MfaChallengeStep.ENROLL,
        flow: MfaChallengeFlow.INVITATION,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(result.availableMethods.map((method) => method.type)).toEqual(['totp'])
      expect(challenges[0]).toMatchObject({ principalType: 'customer_user', step: 'enroll', tenantId: 'tenant-1' })
    })

    test('a customer challenge is invisible to the backoffice scope and verifies with the customer scope', async () => {
      const { service, methods, challenges } = createServiceContext()
      addCustomerMethod(methods)
      const created = await service.createChallenge(customerPrincipal)

      await expect(
        service.verifyChallenge(created.challengeId, 'totp', { code: '123456' }, undefined, { userId: 'customer-1' }),
      ).rejects.toMatchObject({ statusCode: 404 })

      const verified = await service.verifyChallenge(
        created.challengeId,
        'totp',
        { code: '123456' },
        undefined,
        { userId: 'customer-1', principalType: 'customer_user' },
      )

      expect(verified).toBe(true)
      expect(challenges[0].verifiedAt).toBeInstanceOf(Date)
      expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.verified', expect.objectContaining({
        userId: 'customer-1',
        principalType: 'customer_user',
      }))
    })

    test('attempt budgets and verification locks are keyed per principal type', async () => {
      const { service, em, methods, states, provider } = createServiceContext()
      methods.push({ ...methods[0], id: 'customer-method', principalType: 'customer_user', userId: 'user-1' })
      provider.verify = jest.fn(async () => false)
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const created = await service.createChallenge({ type: 'customer_user', id: 'user-1' })
        await service.verifyChallenge(created.challengeId, 'totp', {}, undefined, { userId: 'user-1', principalType: 'customer_user' })
      }

      expect(em.execute).toHaveBeenCalledWith(
        expect.stringContaining('pg_try_advisory_xact_lock'),
        ['security:mfa:tenant-1:customer_user:user-1'],
      )
      expect(states).toHaveLength(1)
      expect(states[0]).toMatchObject({ principalType: 'customer_user', userId: 'user-1', attempts: 5 })
      expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.verification_locked', expect.objectContaining({
        userId: 'user-1',
        principalType: 'customer_user',
      }))

      provider.verify = jest.fn(async () => true)
      const staff = await service.createChallenge('user-1')
      expect(await service.verifyChallenge(staff.challengeId, 'totp', {}, undefined, { userId: 'user-1' })).toBe(true)
      expect(states).toHaveLength(2)
      expect(states[1]).toMatchObject({ principalType: 'user', attempts: 0 })
    })

    test('getChallengeForPrincipal reads through findOneWithDecryption with principal binding and scope', async () => {
      const { service, em, methods } = createServiceContext()
      methods.push({ ...methods[0], id: 'customer-method', principalType: 'customer_user', userId: 'customer-1' })
      const created = await service.createChallenge({ type: 'customer_user', id: 'customer-1' })
      mockedFindOneWithDecryption.mockClear()

      const found = await service.getChallengeForPrincipal(
        created.challengeId,
        { type: 'customer_user', id: 'customer-1' },
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )

      expect(found?.id).toBe(created.challengeId)
      expect(mockedFindOneWithDecryption).toHaveBeenCalledWith(
        em,
        MfaChallenge,
        { id: created.challengeId, userId: 'customer-1', principalType: 'customer_user' },
        { refresh: true },
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
    })
  })
})
