jest.mock('../../lib/mfa-sudo', () => ({ requireMfaEnrollmentSudo: jest.fn().mockResolvedValue(undefined) }))
import { compare } from 'bcryptjs'
import type { EntityManager } from '@mikro-orm/postgresql'
import { z } from 'zod'
import { EnforcementAudience, MfaEnforcementPolicy, UserMfaMethod } from '../../data/entities'
import { hashForLookup } from '@open-mercato/shared/lib/encryption/aes'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { emitSecurityEvent } from '../../events'
import { MfaProviderRegistry } from '../../lib/mfa-provider-registry'
import type { MfaProviderInterface } from '../../lib/mfa-provider-interface'
import {
  defaultSecurityModuleConfig,
  type SecurityModuleConfig,
} from '../../lib/security-config'
import type { CustomerMfaPrincipalResolverLike } from '../../lib/mfa-principal'
import { MfaService, normalizeRecoveryCode } from '../MfaService'

jest.mock('bcryptjs', () => ({
  compare: jest.fn(async (value: string, hashed: string | null) => hashed === `hashed:${value}`),
  hash: jest.fn(async (value: string) => `hashed:${value}`),
}))

jest.mock('../../events', () => ({
  emitSecurityEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
  findWithDecryption: jest.fn((em, entity, query, options) => em.find(entity, query, options)),
}))

type MockMethod = {
  id: string
  principalType?: string
  userId: string
  tenantId: string
  organizationId?: string | null
  type: string
  label?: string | null
  secretHash?: string | null
  secret?: string | null
  providerMetadata?: Record<string, unknown> | null
  isActive: boolean
  createdAt: Date
  updatedAt: Date
  deletedAt?: Date | null
}

function createProvider(overrides?: Partial<MfaProviderInterface>): MfaProviderInterface {
  return {
    type: 'totp',
    label: 'Authenticator App',
    icon: 'Smartphone',
    allowMultiple: true,
    setupSchema: { parse: (value: unknown) => value } as never,
    verifySchema: { parse: (value: unknown) => value } as never,
    setup: jest.fn(async () => ({
      setupId: 'setup-1',
      clientData: {
        uri: 'otpauth://example',
        secret: 'SECRET',
        qrDataUrl: 'otpauth://example',
      },
    })),
    confirmSetup: jest.fn(async () => ({
      metadata: {
        label: 'Phone Authenticator',
      },
      secret: 'SECRET',
    })),
    prepareChallenge: jest.fn(async () => ({})),
    verify: jest.fn(async () => true),
    ...overrides,
  }
}

function matchesPrincipal(item: { principalType?: string; userId: string }, query: Record<string, unknown>): boolean {
  if (item.userId !== query.userId) return false
  return query.principalType === undefined || (item.principalType ?? 'user') === query.principalType
}

function createServiceContext(
  securityConfig: SecurityModuleConfig = defaultSecurityModuleConfig,
  customerResolver: CustomerMfaPrincipalResolverLike | null = null,
) {
  const methods: MockMethod[] = []
  const recoveryCodes: Array<{ id?: string; principalType?: string; tenantId?: string; userId: string; codeHash: string; isUsed: boolean; usedAt?: Date | null; createdAt: Date }> = []
  const enforcementPolicies: Array<{ audience?: string; scope: string; tenantId?: string | null; organizationId?: string | null; isEnforced: boolean; allowedMethods?: string[] | null; deletedAt?: Date | null }> = []

  const em = {
    create: jest.fn((_entity: unknown, data: Record<string, unknown>) => {
      if ('expiresAt' in data) {
        return {
          id: 'challenge-1',
          ...data,
        }
      }
      if ('codeHash' in data) {
        const row = {
          id: `recovery-${recoveryCodes.length + 1}`,
          principalType: String(data.principalType ?? 'user'),
          tenantId: String(data.tenantId),
          userId: String(data.userId),
          codeHash: String(data.codeHash),
          isUsed: Boolean(data.isUsed),
          usedAt: null,
          createdAt: new Date(),
        }
        recoveryCodes.push(row)
        return row
      }
      const method = {
        id: `method-${methods.length + 1}`,
        principalType: String(data.principalType ?? 'user'),
        userId: String(data.userId),
        tenantId: String(data.tenantId),
        organizationId: (data.organizationId as string | null | undefined) ?? null,
        type: String(data.type),
        label: (data.label as string | null | undefined) ?? null,
        secretHash: (data.secretHash as string | null | undefined) ?? null,
        secret: (data.secret as string | null | undefined) ?? null,
        providerMetadata: (data.providerMetadata as Record<string, unknown> | null | undefined) ?? null,
        isActive: Boolean(data.isActive),
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      }
      methods.push(method)
      return method
    }),
    transactional: jest.fn(async (callback: (transaction: unknown) => Promise<unknown>): Promise<unknown> => callback(em)),
    execute: jest.fn(async (sql: string, parameters: unknown[]) => {
      if (!sql.startsWith('UPDATE mfa_recovery_codes')) return []
      const [usedAt, id, userId, principalType, tenantId] = parameters
      const code = recoveryCodes.find((item) => item.id === id && item.userId === userId && (item.principalType ?? 'user') === principalType && item.tenantId === tenantId && !item.isUsed)
      if (!code) return []
      code.isUsed = true
      code.usedAt = usedAt as Date
      return [{ id: code.id }]
    }),
    persist: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    findOne: jest.fn(async (_entity: unknown, query: Record<string, unknown>) => {
      if ('scope' in query) {
        return enforcementPolicies.find(
          (policy) =>
            (policy.audience ?? 'backoffice') === query.audience &&
            policy.scope === query.scope &&
            (policy.tenantId ?? null) === (query.tenantId ?? null) &&
            (policy.organizationId ?? null) === (query.organizationId ?? null) &&
            (query.isEnforced === undefined || policy.isEnforced === query.isEnforced) &&
            policy.deletedAt === (query.deletedAt as Date | null | undefined),
        ) ?? null
      }

      if ('id' in query && 'userId' in query) {
        return methods.find(
          (item) =>
            item.id === query.id &&
            matchesPrincipal(item, query) &&
            item.isActive === query.isActive &&
            item.deletedAt === query.deletedAt,
        ) ?? null
      }

      return methods.find((item) => {
        if (query.userId !== undefined && item.userId !== query.userId) return false
        if (query.principalType !== undefined && (item.principalType ?? 'user') !== query.principalType) return false
        if (query.isActive !== undefined && item.isActive !== query.isActive) return false
        if (query.deletedAt !== undefined && item.deletedAt !== query.deletedAt) return false
        if (query.type !== undefined && item.type !== query.type) return false
        if (query.secret !== undefined && item.secret !== query.secret) return false
        if (query.label !== undefined && item.label !== query.label) return false
        return true
      }) ?? null
    }),
    find: jest.fn(async (_entity: unknown, query: Record<string, unknown>) => {
      if ('isUsed' in query) {
        return recoveryCodes.filter((item) => matchesPrincipal(item, query) && item.isUsed === query.isUsed)
      }
      return methods.filter((item) => matchesPrincipal(item, query) && item.isActive === query.isActive && item.deletedAt === query.deletedAt)
    }),
    count: jest.fn(async (_entity: unknown, query: Record<string, unknown>) => {
      if ('isUsed' in query) {
        return recoveryCodes.filter((item) => matchesPrincipal(item, query) && item.isUsed === query.isUsed).length
      }
      return methods.filter((item) => matchesPrincipal(item, query) && item.isActive === query.isActive && item.deletedAt === query.deletedAt).length
    }),
  }

  const userLookup = mockedFindOneWithDecryption.getMockImplementation()
  mockedFindOneWithDecryption.mockImplementation(async (manager, entity, query, options, scope) => {
    if (entity !== UserMfaMethod || !('$or' in (query as object))) return userLookup?.(manager, entity, query, options, scope) as never
    const filter = query as { userId: string; principalType?: string; tenantId: string; organizationId: string | null; $or: Array<{ secretHash: { $in: string[] } } | { secretHash: null; secret: string }> }
    return methods.find((method) => matchesPrincipal(method, filter)
      && method.tenantId === filter.tenantId && method.organizationId === filter.organizationId
      && !method.isActive && !method.deletedAt
      && filter.$or.some((branch) => branch.secretHash === null
        ? !method.secretHash && method.secret === branch.secret
        : branch.secretHash.$in.includes(method.secretHash ?? ''))) as never ?? null
  })

  const registry = new MfaProviderRegistry()
  const provider = createProvider()
  registry.register(provider)

  const service = new MfaService(em as unknown as EntityManager, registry, securityConfig, customerResolver)
  return { service, em, registry, provider, methods, recoveryCodes, enforcementPolicies }
}

const mockedFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockedEmitSecurityEvent = emitSecurityEvent as jest.MockedFunction<typeof emitSecurityEvent>

describe('MfaService', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedFindOneWithDecryption.mockImplementation(async (em, entity, query, options) => {
      if (entity === UserMfaMethod || entity === MfaEnforcementPolicy) return em.findOne(entity, query, options) as never
      return {
        id: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        deletedAt: null,
      } as never
    })
  })

  test('reuses one pending Email OTP row under the enrollment lock and updates secretHash', async () => {
    const { service, registry, methods, em } = createServiceContext()
    let sequence = 0
    registry.register(createProvider({
      type: 'otp_email',
      allowMultiple: false,
      setup: jest.fn(async () => ({ setupId: `email-setup-${++sequence}`, clientData: {} })),
    }))
    await service.setupMethod('user-1', 'otp_email', {})
    await service.setupMethod('user-1', 'otp_email', {})
    expect(methods).toHaveLength(1)
    expect(methods[0].secret).toBe('email-setup-2')
    expect(methods[0].secretHash).toBe(hashForLookup('email-setup-2'))
    expect(em.execute).toHaveBeenCalledTimes(2)
    expect(em.execute).toHaveBeenCalledWith(expect.stringContaining('pg_advisory_xact_lock'), ['security:mfa:enrollment:user-1'])
  })

  test('prepares Email OTP outside the transaction and installs the pending challenge under the enrollment lock', async () => {
    const { service, registry, methods, em } = createServiceContext()
    const activatePendingSetup = jest.fn(() => {
      expect(em.execute).toHaveBeenCalledWith(
        expect.stringContaining('pg_advisory_xact_lock'), ['security:mfa:enrollment:user-1'],
      )
      return { setupId: 'prepared-email-setup', clientData: {} }
    })
    const prepareSetup = jest.fn(async () => {
      expect(em.transactional).not.toHaveBeenCalled()
      return activatePendingSetup
    })
    const provider = createProvider({ type: 'otp_email', allowMultiple: false, prepareSetup })
    registry.register(provider)

    await expect(service.setupMethod('user-1', 'otp_email', {})).resolves.toHaveProperty('setupId', 'prepared-email-setup')

    expect(prepareSetup).toHaveBeenCalledTimes(1)
    expect(provider.setup).not.toHaveBeenCalled()
    expect(activatePendingSetup).toHaveBeenCalledTimes(1)
    expect(methods[0]?.secret).toBe('prepared-email-setup')
  })

  test('rejects Email OTP preparation failures before opening the enrollment transaction', async () => {
    const { service, registry, methods, em } = createServiceContext()
    const error = new Error('[internal] Enrollment admission failed')
    registry.register(createProvider({
      type: 'otp_email',
      allowMultiple: false,
      prepareSetup: jest.fn().mockRejectedValue(error),
    }))

    await expect(service.setupMethod('user-1', 'otp_email', {})).rejects.toBe(error)

    expect(em.transactional).not.toHaveBeenCalled()
    expect(methods).toHaveLength(0)
  })

  test('setupMethod delegates to provider and persists pending method', async () => {
    const { service, methods } = createServiceContext()

    const result = await service.setupMethod('user-1', 'totp', { label: 'Phone' })

    expect(result.setupId).toBe('setup-1')
    expect(methods).toHaveLength(1)
    expect(methods[0].isActive).toBe(false)
    expect(methods[0].secret).toBe('setup-1')
  })

  test('confirmMethod activates the first method without generating recovery codes', async () => {
    const { service, methods } = createServiceContext()
    const generateSpy = jest.spyOn(service, 'generateRecoveryCodes').mockResolvedValue(['A1B2C3D4E5'])

    await service.setupMethod('user-1', 'totp', {})
    const result = await service.confirmMethod('user-1', 'setup-1', { code: '123456' })

    expect(result).toEqual({})
    expect(methods[0].isActive).toBe(true)
    expect(methods[0].secret).toBe('SECRET')
    expect(methods[0].providerMetadata).toEqual({ label: 'Phone Authenticator' })
    expect(generateSpy).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.enrolled', expect.objectContaining({
      userId: 'user-1',
      methodType: 'totp',
    }), { tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  test('confirms an encrypted pending secret using its lookup hash', async () => {
    const { service, methods } = createServiceContext()
    await service.setupMethod('user-1', 'totp', {})
    methods[0].secret = 'ciphertext-is-not-the-setup-token'
    expect(methods[0].secretHash).toBe(hashForLookup('setup-1'))
    await expect(service.confirmMethod('user-1', 'setup-1', { code: '123456' })).resolves.toEqual({})
    expect(methods[0].isActive).toBe(true)
  })

  test('confirms a legacy pending setup without a lookup hash', async () => {
    const { service, methods } = createServiceContext()
    await service.setupMethod('user-1', 'totp', {})
    methods[0].secretHash = null
    await expect(service.confirmMethod('user-1', 'setup-1', { code: '123456' })).resolves.toEqual({})
  })

  test('refuses a pending method outside the account organization', async () => {
    const { service, methods, provider } = createServiceContext()
    await service.setupMethod('user-1', 'totp', {})
    methods[0].organizationId = 'other-org'
    await expect(service.confirmMethod('user-1', 'setup-1', {})).rejects.toMatchObject({ statusCode: 404 })
    expect(provider.confirmSetup).not.toHaveBeenCalled()
  })

  test('setupMethod rejects duplicate single-instance provider enrollment', async () => {
    const { service, registry, methods } = createServiceContext()
    registry.register(createProvider({
      type: 'otp_email',
      allowMultiple: false,
      setup: jest.fn(async () => ({
        setupId: 'setup-otp-1',
        clientData: { email: 'user@example.com' },
      })),
    }))

    methods.push({
      id: 'method-existing',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'otp_email',
      label: 'Primary email',
      secret: null,
      providerMetadata: { email: 'user@example.com' },
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    })

    await expect(service.setupMethod('user-1', 'otp_email', {})).rejects.toMatchObject({
      name: 'MfaServiceError',
      statusCode: 409,
      message: "MFA provider 'otp_email' is already configured",
    })
  })

  test.each(['synchronous', 'asynchronous'])('confirmMethod maps %s validation errors to 400 without activating or emitting enrollment', async (failureMode) => {
    const { service, provider, methods, em } = createServiceContext()
    await service.setupMethod('user-1', 'totp', {})
    const pending = { ...methods[0] }
    jest.mocked(provider.confirmSetup).mockImplementationOnce((_userId, _setupId, payload) => {
      const validate = () => {
        z.object({ code: z.string() }).parse(payload)
        return { metadata: {} }
      }
      return failureMode === 'synchronous' ? Promise.resolve(validate()) : Promise.resolve().then(validate)
    })
    em.flush.mockClear()
    mockedEmitSecurityEvent.mockClear()

    await expect(service.confirmMethod('user-1', 'setup-1', {})).rejects.toMatchObject({
      name: 'MfaServiceError',
      statusCode: 400,
      message: 'Invalid payload',
    })
    expect(methods[0]).toEqual(pending)
    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('confirmMethod preserves non-validation provider failures without activating a method', async () => {
    const { service, provider, methods, em } = createServiceContext()
    await service.setupMethod('user-1', 'totp', {})
    const error = new Error('Provider unavailable')
    jest.mocked(provider.confirmSetup).mockRejectedValueOnce(error)
    em.flush.mockClear()

    await expect(service.confirmMethod('user-1', 'setup-1', {})).rejects.toBe(error)
    expect(methods[0].isActive).toBe(false)
    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('confirmMethod rejects duplicate confirmation for a single-instance provider', async () => {
    const { service, registry, methods } = createServiceContext()
    registry.register(createProvider({
      type: 'otp_email',
      allowMultiple: false,
      setup: jest.fn(async () => ({
        setupId: 'setup-otp-1',
        clientData: { email: 'user@example.com' },
      })),
      confirmSetup: jest.fn(async () => ({
        metadata: { email: 'user@example.com' },
      })),
    }))

    await service.setupMethod('user-1', 'otp_email', {})
    methods.push({
      id: 'method-existing',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'otp_email',
      label: 'Primary email',
      secret: null,
      providerMetadata: { email: 'user@example.com' },
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    })

    await expect(service.confirmMethod('user-1', 'setup-otp-1', {})).rejects.toMatchObject({
      name: 'MfaServiceError',
      statusCode: 409,
      message: "MFA provider 'otp_email' is already configured",
    })
  })

  test('confirmMethod rejects duplicate label for allowMultiple provider', async () => {
    const { service } = createServiceContext()

    const methodLookup = mockedFindOneWithDecryption.getMockImplementation()
    mockedFindOneWithDecryption.mockImplementation((manager, entity, query, options, scope) => entity === UserMfaMethod
      ? methodLookup!(manager, entity, query, options, scope)
      : Promise.resolve({ id: 'user-1', tenantId: 'tenant-1', organizationId: null, email: 'user@example.com' } as never))

    await service.setupMethod('user-1', 'totp', {})
    await service.confirmMethod('user-1', 'setup-1', { code: '123456' })

    await service.setupMethod('user-1', 'totp', {})
    await expect(service.confirmMethod('user-1', 'setup-1', { code: '654321' })).rejects.toMatchObject({
      name: 'MfaServiceError',
      statusCode: 409,
      message: 'An MFA method with this name already exists',
    })
  })

  test('confirmMethod rejects provider mismatch for setup session', async () => {
    const { service } = createServiceContext()

    await service.setupMethod('user-1', 'totp', {})

    await expect(service.confirmMethod('user-1', 'setup-1', { code: '123456' }, 'passkey')).rejects.toMatchObject({
      name: 'MfaServiceError',
      statusCode: 400,
      message: 'MFA setup session does not match the requested provider',
    })
  })

  test('confirmMethod does not generate recovery codes when MFA already exists', async () => {
    const { service, methods } = createServiceContext()
    const generateSpy = jest.spyOn(service, 'generateRecoveryCodes').mockResolvedValue(['SHOULD-NOT-HAPPEN'])

    methods.push({
      id: 'method-existing',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'passkey',
      label: 'Laptop',
      secret: null,
      providerMetadata: { credentialId: 'cred-1' },
      isActive: true,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    })

    await service.setupMethod('user-1', 'totp', {})
    const result = await service.confirmMethod('user-1', 'setup-1', { code: '123456' })

    expect(result).toEqual({})
    expect(generateSpy).not.toHaveBeenCalled()
  })

  test('generateRecoveryCodes rejects principals without any active MFA method', async () => {
    const { service, recoveryCodes } = createServiceContext()

    await expect(service.generateRecoveryCodes('user-1')).rejects.toMatchObject({
      statusCode: 409,
    })
    expect(recoveryCodes).toHaveLength(0)
  })

  test('generateRecoveryCodes rotates previous codes and returns new plaintext set', async () => {
    const { service, methods, recoveryCodes } = createServiceContext()
    methods.push({
      id: 'method-1',
      principalType: 'user',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'totp',
      isActive: true,
      deletedAt: null,
    })
    recoveryCodes.push({
      userId: 'user-1',
      codeHash: 'old-hash',
      isUsed: false,
      usedAt: null,
      createdAt: new Date(),
    })

    const plaintextCodes = await service.generateRecoveryCodes('user-1')

    expect(plaintextCodes).toHaveLength(10)
    expect(recoveryCodes[0].isUsed).toBe(true)
    expect(recoveryCodes.slice(1)).toHaveLength(10)
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.recovery.regenerated', {
      userId: 'user-1',
      principalType: 'user',
      total: 10,
    })
  })

  test('generateRecoveryCodes respects the configured recovery code count', async () => {
    const { service, methods, recoveryCodes } = createServiceContext({
      ...defaultSecurityModuleConfig,
      recoveryCodes: {
        ...defaultSecurityModuleConfig.recoveryCodes,
        count: 3,
      },
    })
    methods.push({
      id: 'method-1',
      principalType: 'user',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'totp',
      isActive: true,
      deletedAt: null,
    })

    const plaintextCodes = await service.generateRecoveryCodes('user-1')

    expect(plaintextCodes).toHaveLength(3)
    expect(recoveryCodes).toHaveLength(3)
  })

  test('verifyRecoveryCode accepts normalized lowercase and hyphenated input', async () => {
    const { service, methods, recoveryCodes } = createServiceContext()
    methods.push({
      id: 'method-1',
      principalType: 'user',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'totp',
      isActive: true,
      deletedAt: null,
    })
    const [firstCode] = await service.generateRecoveryCodes('user-1')
    expect(firstCode).toBeTruthy()

    const formatted = `${firstCode.slice(0, 5)}-${firstCode.slice(5)}`.toLowerCase()
    const verified = await service.verifyRecoveryCode('user-1', ` ${formatted} `)

    expect(verified).toBe(true)
    expect(recoveryCodes.filter((entry) => entry.isUsed)).toHaveLength(1)
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.recovery.used', {
      userId: 'user-1',
      principalType: 'user',
      remaining: 9,
    })
  })

  test('verifyRecoveryCode rejects a code consumed after the bcrypt comparison', async () => {
    const { service, em, methods } = createServiceContext()
    methods.push({
      id: 'method-1',
      principalType: 'user',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'totp',
      isActive: true,
      deletedAt: null,
    })
    const [code] = await service.generateRecoveryCodes('user-1')
    mockedEmitSecurityEvent.mockClear()
    em.execute.mockResolvedValueOnce([])

    await expect(service.verifyRecoveryCode('user-1', code)).resolves.toBe(false)

    expect(em.execute).toHaveBeenCalledWith(
      expect.stringContaining('AND user_id = ? AND principal_type = ? AND tenant_id = ? AND is_used = false RETURNING id'),
      [expect.any(Date), expect.any(String), 'user-1', 'user', 'tenant-1'],
    )
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('claimRecoveryCode uses the given entity manager and leaves the event to the caller', async () => {
    const { service, em, methods } = createServiceContext()
    methods.push({
      id: 'method-1',
      principalType: 'user',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'totp',
      isActive: true,
      deletedAt: null,
    })
    const [code] = await service.generateRecoveryCodes('user-1')
    mockedEmitSecurityEvent.mockClear()
    const transactionalEm = {
      find: jest.fn(em.find.getMockImplementation()),
      execute: jest.fn(em.execute.getMockImplementation()),
    }
    em.find.mockClear()
    em.execute.mockClear()

    await expect(service.claimRecoveryCode({ type: 'user', id: 'user-1' }, code, transactionalEm as never, 'tenant-1')).resolves.toBe(true)

    expect(transactionalEm.find).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ userId: 'user-1', principalType: 'user', tenantId: 'tenant-1', isUsed: false }),
      expect.anything(),
    )
    expect(transactionalEm.execute).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE mfa_recovery_codes SET is_used = true'),
      expect.any(Array),
    )
    expect(em.find).not.toHaveBeenCalled()
    expect(em.execute).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('confirmMethod emits enrollment only after the transaction commits', async () => {
    const { service, em, provider } = createServiceContext()
    await service.setupMethod('user-1', 'totp', {})
    let committed = false
    em.transactional.mockImplementationOnce(async (callback) => {
      const result = await callback(em)
      expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
      committed = true
      return result
    })
    const request = new Request('https://example.test')

    await service.confirmMethod('user-1', 'setup-1', { code: '123456' }, 'totp', { request })

    expect(committed).toBe(true)
    expect(provider.confirmSetup).toHaveBeenCalledWith('user-1', 'setup-1', { code: '123456' }, { request })
    expect(mockedEmitSecurityEvent).toHaveBeenCalledTimes(1)
  })

  test('confirmMethod does not emit when the transaction fails to commit', async () => {
    const { service, em } = createServiceContext()
    await service.setupMethod('user-1', 'totp', {})
    const error = new Error('[internal] simulated commit failure')
    em.transactional.mockImplementationOnce(async (callback) => {
      await callback(em)
      throw error
    })

    await expect(service.confirmMethod('user-1', 'setup-1', {})).rejects.toBe(error)
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('verifyRecoveryCode returns false for blank input without querying or hashing', async () => {
    const { service, em } = createServiceContext()
    const mockedCompare = jest.mocked(compare)
    mockedCompare.mockClear()
    em.find.mockClear()

    await expect(service.verifyRecoveryCode('user-1', '   ')).resolves.toBe(false)
    expect(em.find).not.toHaveBeenCalled()
    expect(mockedCompare).not.toHaveBeenCalled()
  })

  test.each([
    'ab cd',
    'invalid-code',
    '123456789',
    '12345678901',
    'GHIJKLMNOP',
    'ABCDE1234!',
    'a'.repeat(100),
  ])('verifyRecoveryCode rejects malformed input %j before DB lookup and bcrypt comparison', async (malformedCode) => {
    const { service, em, methods } = createServiceContext()
    methods.push({
      id: 'method-1',
      principalType: 'user',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'totp',
      isActive: true,
      deletedAt: null,
    })
    await service.generateRecoveryCodes('user-1')
    const mockedCompare = jest.mocked(compare)
    mockedCompare.mockClear()
    em.find.mockClear()

    expect(normalizeRecoveryCode(malformedCode)).toBeNull()
    await expect(service.verifyRecoveryCode('user-1', malformedCode)).resolves.toBe(false)
    expect(em.find).not.toHaveBeenCalled()
    expect(mockedCompare).not.toHaveBeenCalled()
  })

  test('verifyRecoveryCode runs at most one bcrypt comparison per unused code for well-formed input', async () => {
    const { service, methods } = createServiceContext()
    methods.push({
      id: 'method-1',
      principalType: 'user',
      userId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      type: 'totp',
      isActive: true,
      deletedAt: null,
    })
    const generated = await service.generateRecoveryCodes('user-1')
    const wrongHexCode = generated.includes('0123456789') ? '9876543210' : '0123456789'
    const mockedCompare = jest.mocked(compare)
    mockedCompare.mockClear()

    await expect(
      service.verifyRecoveryCode('user-1', ` ${wrongHexCode.slice(0, 5)}-${wrongHexCode.slice(5)} `.toLowerCase()),
    ).resolves.toBe(false)

    expect(mockedCompare).toHaveBeenCalledTimes(10)
    for (const [candidate] of mockedCompare.mock.calls) {
      expect(candidate).toBe(wrongHexCode)
    }
  })

  test('setupOtpEmail falls back to user email when payload email is missing', async () => {
    const { service, registry } = createServiceContext()
    mockedFindOneWithDecryption.mockResolvedValueOnce({
      id: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      email: 'user@example.com',
      deletedAt: null,
    } as never)

    const otpProvider = createProvider({
      type: 'otp_email',
      allowMultiple: false,
      resolveSetupPayload: jest.fn((user, payload) => ({
        ...(payload as Record<string, unknown>),
        email: user.email,
      })),
      setup: jest.fn(async (_userId, payload) => ({
        setupId: 'setup-otp-1',
        clientData: payload as Record<string, unknown>,
      })),
    })
    registry.register(otpProvider)

    const result = await service.setupMethod('user-1', 'otp_email', { label: 'Work' })

    expect(otpProvider.resolveSetupPayload).toHaveBeenCalledWith(expect.objectContaining({
      email: 'user@example.com',
    }), { label: 'Work' })
    expect(otpProvider.setup).toHaveBeenCalledWith('user-1', {
      email: 'user@example.com',
      label: 'Work',
    })
    expect(result).toEqual({
      setupId: 'setup-otp-1',
      clientData: {
        email: 'user@example.com',
        label: 'Work',
      },
    })
  })

  test('setupOtpEmail fails when neither payload nor user profile provides an email', async () => {
    const { service, registry } = createServiceContext()
    mockedFindOneWithDecryption.mockResolvedValueOnce({
      id: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      email: null,
      deletedAt: null,
    } as never)

    registry.register(createProvider({
      type: 'otp_email',
      allowMultiple: false,
      resolveSetupPayload: jest.fn((user) => {
        if (!user.email) {
          throw new Error('Unable to configure Email OTP without a destination email')
        }
        return { email: user.email }
      }),
    }))

    await expect(service.setupMethod('user-1', 'otp_email', {})).rejects.toThrow(
      'Unable to configure Email OTP without a destination email',
    )
  })

  describe('customer_user principal', () => {
    const customerPrincipal = { type: 'customer_user' as const, id: 'customer-1' }

    function createCustomerResolver(): CustomerMfaPrincipalResolverLike & { resolve: jest.Mock } {
      return {
        resolve: jest.fn(async (customerUserId: string) => ({
          id: customerUserId,
          email: 'customer@example.com',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        })),
      }
    }

    test('setupMethod persists the method with the customer principal type', async () => {
      const resolver = createCustomerResolver()
      const { service, methods } = createServiceContext(defaultSecurityModuleConfig, resolver)

      await service.setupMethod(customerPrincipal, 'totp', {})

      expect(resolver.resolve).toHaveBeenCalledWith('customer-1')
      expect(methods).toHaveLength(1)
      expect(methods[0]).toMatchObject({ principalType: 'customer_user', userId: 'customer-1', tenantId: 'tenant-1' })
    })

    test('setupMethod rejects a customer principal when no resolver is registered', async () => {
      const { service, methods } = createServiceContext()

      await expect(service.setupMethod(customerPrincipal, 'totp', {})).rejects.toMatchObject({ statusCode: 404 })
      expect(methods).toHaveLength(0)
    })

    test('confirmMethod uses a principal-typed advisory lock and emits principalType', async () => {
      const resolver = createCustomerResolver()
      const { service, methods, em } = createServiceContext(defaultSecurityModuleConfig, resolver)

      await service.setupMethod(customerPrincipal, 'totp', {})
      await service.confirmMethod(customerPrincipal, 'setup-1', { code: '123456' })

      expect(methods[0].isActive).toBe(true)
      expect(em.execute).toHaveBeenCalledWith(
        expect.stringContaining('pg_advisory_xact_lock'),
        ['security:mfa:enrollment:customer_user:customer-1'],
      )
      expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.enrolled', expect.objectContaining({
        userId: 'customer-1',
        principalType: 'customer_user',
      }), { tenantId: 'tenant-1', organizationId: 'org-1' })
    })

    test('confirmMethod keeps the legacy advisory lock key for user principals', async () => {
      const { service, em } = createServiceContext()

      await service.setupMethod('user-1', 'totp', {})
      await service.confirmMethod('user-1', 'setup-1', { code: '123456' })

      expect(em.execute).toHaveBeenCalledWith(
        expect.stringContaining('pg_advisory_xact_lock'),
        ['security:mfa:enrollment:user-1'],
      )
    })

    test('getUserMethods never returns a method that belongs to the other principal type', async () => {
      const resolver = createCustomerResolver()
      const { service, methods } = createServiceContext(defaultSecurityModuleConfig, resolver)
      await service.setupMethod(customerPrincipal, 'totp', {})
      methods[0].isActive = true

      await expect(service.getUserMethods({ type: 'user', id: 'customer-1' })).resolves.toHaveLength(0)
      await expect(service.getUserMethods('customer-1')).resolves.toHaveLength(0)
      await expect(service.getUserMethods(customerPrincipal)).resolves.toHaveLength(1)
    })

    test('removeMethod with a user principal cannot remove a customer method', async () => {
      const resolver = createCustomerResolver()
      const { service, methods } = createServiceContext(defaultSecurityModuleConfig, resolver)
      await service.setupMethod(customerPrincipal, 'totp', {})
      methods[0].isActive = true

      await expect(service.removeMethod('customer-1', methods[0].id)).rejects.toMatchObject({ statusCode: 404 })
      await service.removeMethod(customerPrincipal, methods[0].id)

      expect(methods[0].isActive).toBe(false)
      expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.removed', expect.objectContaining({
        principalType: 'customer_user',
      }))
    })

    test('recovery codes are generated and consumed per principal type', async () => {
      const resolver = createCustomerResolver()
      const { service, methods, recoveryCodes } = createServiceContext(defaultSecurityModuleConfig, resolver)
      methods.push({
        id: 'customer-method-1',
        principalType: 'customer_user',
        userId: 'customer-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        type: 'totp',
        isActive: true,
        deletedAt: null,
      })

      const [code] = await service.generateRecoveryCodes(customerPrincipal)

      expect(recoveryCodes.every((entry) => entry.principalType === 'customer_user')).toBe(true)
      await expect(service.verifyRecoveryCode('customer-1', code)).resolves.toBe(false)
      await expect(service.verifyRecoveryCode(customerPrincipal, code)).resolves.toBe(true)
      expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.recovery.used', expect.objectContaining({
        userId: 'customer-1',
        principalType: 'customer_user',
      }))
    })
  })

  test.each([
    { name: 'overlapping allowlists', organizationEnforced: true, organizationMethods: ['passkey', 'otp_email'], expected: ['passkey'] },
    { name: 'a disjoint organization allowlist', organizationEnforced: true, organizationMethods: ['otp_email'], expected: ['totp', 'passkey'] },
    { name: 'an unrestricted organization policy', organizationEnforced: true, organizationMethods: null, expected: ['totp', 'passkey'] },
    { name: 'a disabled organization policy', organizationEnforced: false, organizationMethods: ['passkey'], expected: ['totp', 'passkey'] },
  ])('getAvailableProviders combines backoffice policies with $name', async ({
    organizationEnforced,
    organizationMethods,
    expected,
  }) => {
    const { service, registry, enforcementPolicies } = createServiceContext()
    registry.register(createProvider({ type: 'passkey' }))
    registry.register(createProvider({ type: 'otp_email' }))
    enforcementPolicies.push(
      { scope: 'platform', isEnforced: true, allowedMethods: ['totp', 'passkey', 'otp_email'], deletedAt: null },
      { scope: 'tenant', tenantId: 'tenant-1', isEnforced: true, allowedMethods: ['totp', 'passkey'], deletedAt: null },
      {
        scope: 'organisation',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isEnforced: organizationEnforced,
        allowedMethods: organizationMethods,
        deletedAt: null,
      },
    )

    const providers = await service.getAvailableProviders('tenant-1', 'org-1')

    expect(providers.map((provider) => provider.type)).toEqual(expected)
  })

  test('getAvailableProviders delegates backoffice policy resolution to injected mfaEnforcementService', async () => {
    const { em, registry } = createServiceContext()
    registry.register(createProvider({ type: 'passkey' }))
    registry.register(createProvider({ type: 'otp_email' }))
    const resolveEffectivePolicy = jest.fn()
      .mockResolvedValueOnce({ isEnforced: true, allowedMethods: ['passkey'] } as MfaEnforcementPolicy)
      .mockResolvedValueOnce({ isEnforced: false, allowedMethods: ['passkey'] } as MfaEnforcementPolicy)
    const service = new MfaService(
      em as unknown as EntityManager,
      registry,
      defaultSecurityModuleConfig,
      null,
      { resolveEffectivePolicy },
    )

    const enforced = await service.getAvailableProviders('tenant-1', 'org-1')
    const unenforced = await service.getAvailableProviders('tenant-1', 'org-1')

    expect(resolveEffectivePolicy).toHaveBeenNthCalledWith(1, 'tenant-1', 'org-1', EnforcementAudience.BACKOFFICE, em)
    expect(resolveEffectivePolicy).toHaveBeenNthCalledWith(2, 'tenant-1', 'org-1', EnforcementAudience.BACKOFFICE, em)
    expect(enforced.map((provider) => provider.type)).toEqual(['passkey'])
    expect(unenforced.map((provider) => provider.type)).toEqual(['totp', 'passkey', 'otp_email'])
  })

  test('getAvailableProviders ignores portal policies for the backoffice audience and vice versa', async () => {
    const { service, registry, enforcementPolicies } = createServiceContext()
    registry.register(createProvider({ type: 'passkey' }))
    enforcementPolicies.push({
      audience: 'portal',
      scope: 'tenant',
      tenantId: 'tenant-1',
      isEnforced: true,
      allowedMethods: ['passkey'],
      deletedAt: null,
    })

    const backoffice = await service.getAvailableProviders('tenant-1')
    const portal = await service.getAvailableProviders('tenant-1', undefined, EnforcementAudience.PORTAL)

    expect(backoffice.map((provider) => provider.type)).toEqual(['totp', 'passkey'])
    expect(portal.map((provider) => provider.type)).toEqual(['passkey'])
  })

  test('a disabled portal organization policy cannot relax tenant provider restrictions', async () => {
    const { service, registry, enforcementPolicies } = createServiceContext()
    registry.register(createProvider({ type: 'passkey' }))
    enforcementPolicies.push(
      { audience: 'portal', scope: 'tenant', tenantId: 'tenant-1', isEnforced: true, allowedMethods: ['totp'], deletedAt: null },
      { audience: 'portal', scope: 'organisation', tenantId: 'tenant-1', organizationId: 'org-1', isEnforced: false, allowedMethods: ['totp'], deletedAt: null },
    )

    const providers = await service.getAvailableProviders('tenant-1', 'org-1', EnforcementAudience.PORTAL)

    expect(providers.map((provider) => provider.type)).toEqual(['totp'])
  })

  test('getAvailableProviders hides providers outside the requested audience', async () => {
    const { service, registry } = createServiceContext()
    registry.register({ ...createProvider({ type: 'otp_email' }), audiences: ['backoffice'] })

    const backoffice = await service.getAvailableProviders('tenant-1')
    const portal = await service.getAvailableProviders('tenant-1', undefined, EnforcementAudience.PORTAL)

    expect(backoffice.map((provider) => provider.type)).toEqual(['totp', 'otp_email'])
    expect(portal.map((provider) => provider.type)).toEqual(['totp'])
  })

  test('setupMethod rejects a provider outside the customer principal audience', async () => {
    const resolver = {
      resolve: jest.fn(async (customerUserId: string) => ({
        id: customerUserId,
        email: 'customer@example.com',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })),
    }
    const { service, registry, methods } = createServiceContext(defaultSecurityModuleConfig, resolver)
    registry.register({ ...createProvider({ type: 'otp_email' }), audiences: ['backoffice'] })

    await expect(service.setupMethod({ type: 'customer_user', id: 'customer-1' }, 'otp_email', {}))
      .rejects.toMatchObject({ statusCode: 400 })
    expect(methods).toHaveLength(0)

    await service.setupMethod('user-1', 'otp_email', {})
    expect(methods).toHaveLength(1)
  })
})
