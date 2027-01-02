import { createHash, createHmac } from 'node:crypto'
import type { EntityManager } from '@mikro-orm/postgresql'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { ChallengeMethod, SudoChallengeConfig, SudoSession } from '../../data/entities'
import { registerSecuritySudoTargetEntries } from '../../lib/module-security-registry'
import {
  defaultSecurityModuleConfig,
  type SecurityModuleConfig,
} from '../../lib/security-config'
import { SudoChallengeService } from '../SudoChallengeService'
import { sudoTargets } from '../../security.sudo'

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

import * as securityConfig from '../../lib/security-config'

const mockRequestBypassNotification = jest.spyOn(securityConfig, 'requestMfaEmergencyBypassNotification').mockResolvedValue(undefined)

const mockEmitBypassWarning = jest.spyOn(securityConfig, 'emitMfaEmergencyBypassActiveWarning').mockImplementation(() => {})

type ConfigRecord = {
  id: string
  tenantId: string | null
  organizationId: string | null
  label: string | null
  targetIdentifier: string
  isEnabled: boolean
  isDeveloperDefault: boolean
  ttlSeconds: number
  challengeMethod: ChallengeMethod
  configuredBy: string | null
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
}

type SessionRecord = {
  id: string
  userId: string
  tenantId: string
  scopeTenantId?: string | null
  scopeOrganizationId?: string | null
  targetIdentifier?: string | null
  sudoConfigId?: string | null
  sudoConfigUpdatedAt?: Date | null
  sessionToken: string
  challengeMethod: string
  expiresAt: Date
  verifiedAt?: Date | null
  createdAt: Date
}

type OrganizationRecord = {
  id: string
  tenant: string
  tenantDeletedAt?: Date | null
  deletedAt: Date | null
}

const mockedFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>

function matchesConfigQuery(config: ConfigRecord, query: Record<string, unknown>): boolean {
  return Object.entries(query).every(([field, value]) => {
    if (field === '$or') {
      return (value as Record<string, unknown>[]).some((part) => matchesConfigQuery(config, part))
    }
    if (value && typeof value === 'object' && '$in' in value && Array.isArray((value as { $in?: unknown[] }).$in)) {
      return (value as { $in: unknown[] }).$in.includes(config[field as keyof ConfigRecord])
    }
    return value === undefined || config[field as keyof ConfigRecord] === value
  })
}

function getSudoTestSecret(): string {
  return process.env.OM_SECURITY_SUDO_SECRET
    ?? process.env.AUTH_JWT_SECRET
    ?? process.env.JWT_SECRET
    ?? 'open-mercato-sudo-secret'
}

function signSudoTokenWithPayload(payload: unknown): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = createHmac('sha256', getSudoTestSecret())
    .update(encodedPayload)
    .digest('base64url')
  return `${encodedPayload}.${signature}`
}

function createServiceContext(
  securityConfig: SecurityModuleConfig = defaultSecurityModuleConfig,
) {
  const configs: ConfigRecord[] = []
  const sessions: SessionRecord[] = []
  const organizations: OrganizationRecord[] = [
    { id: 'org-1', tenant: 'tenant-1', tenantDeletedAt: null, deletedAt: null },
    { id: 'org-2', tenant: 'tenant-1', tenantDeletedAt: null, deletedAt: null },
    { id: 'org-foreign', tenant: 'tenant-2', tenantDeletedAt: null, deletedAt: null },
    { id: 'org-deleted', tenant: 'tenant-1', tenantDeletedAt: null, deletedAt: new Date('2026-01-01T00:00:00.000Z') },
    {
      id: 'org-of-deleted-tenant',
      tenant: 'tenant-deleted',
      tenantDeletedAt: new Date('2026-01-01T00:00:00.000Z'),
      deletedAt: null,
    },
  ]
  const connectionExecute = jest.fn(async () => [])
  const transactional = jest.fn()

  const em = {
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
      if (entity === expect.anything()) return data
      if (entity === SudoChallengeConfig) {
        return {
          id: data.id ?? `config-${configs.length + 1}`,
          tenantId: (data.tenantId as string | null | undefined) ?? null,
          organizationId: (data.organizationId as string | null | undefined) ?? null,
          label: (data.label as string | null | undefined) ?? null,
          targetIdentifier: String(data.targetIdentifier),
          isEnabled: Boolean(data.isEnabled),
          isDeveloperDefault: Boolean(data.isDeveloperDefault),
          ttlSeconds: Number(data.ttlSeconds),
          challengeMethod: data.challengeMethod as ChallengeMethod,
          configuredBy: (data.configuredBy as string | null | undefined) ?? null,
          createdAt: (data.createdAt as Date | undefined) ?? new Date(),
          updatedAt: (data.updatedAt as Date | undefined) ?? new Date(),
          deletedAt: (data.deletedAt as Date | null | undefined) ?? null,
        }
      }

      return {
        id: `session-${sessions.length + 1}`,
        userId: String(data.userId),
        tenantId: String(data.tenantId),
        scopeTenantId: (data.scopeTenantId as string | null | undefined) ?? null,
        scopeOrganizationId: (data.scopeOrganizationId as string | null | undefined) ?? null,
        targetIdentifier: (data.targetIdentifier as string | null | undefined) ?? null,
        sudoConfigId: (data.sudoConfigId as string | null | undefined) ?? null,
        sudoConfigUpdatedAt: (data.sudoConfigUpdatedAt as Date | null | undefined) ?? null,
        sessionToken: String(data.sessionToken),
        challengeMethod: String(data.challengeMethod),
        expiresAt: data.expiresAt as Date,
        verifiedAt: (data.verifiedAt as Date | null | undefined) ?? null,
        createdAt: (data.createdAt as Date | undefined) ?? new Date(),
      }
    }),
    persist: jest.fn((record: ConfigRecord | SessionRecord) => {
      if ('isDeveloperDefault' in record) configs.push(record)
      else sessions.push(record)
    }),
    flush: jest.fn().mockResolvedValue(undefined),
    find: jest.fn(async (entity: unknown, query: Record<string, unknown>) => {
      return entity === SudoChallengeConfig
        ? configs.filter((config) => matchesConfigQuery(config, query))
        : []
    }),
    findOne: jest.fn(async (entity: unknown, query: Record<string, unknown>) => {
      if (entity === SudoChallengeConfig) {
        return configs.find((config) => matchesConfigQuery(config, query)) ?? null
      }
      if (entity === Organization) {
        return organizations.find((organization) => {
          if (query.id !== undefined && organization.id !== query.id) return false
          if (query.tenant !== undefined) {
            if (typeof query.tenant === 'string') {
              if (organization.tenant !== query.tenant) return false
            } else if (typeof query.tenant === 'object' && query.tenant !== null) {
              const tenantQuery = query.tenant as { id?: string; deletedAt?: Date | null }
              if (tenantQuery.id !== undefined && organization.tenant !== tenantQuery.id) return false
              if ('deletedAt' in tenantQuery && (organization.tenantDeletedAt ?? null) !== tenantQuery.deletedAt) {
                return false
              }
            }
          }
          if ('deletedAt' in query && organization.deletedAt !== query.deletedAt) return false
          return true
        }) ?? null
      }
      if ('sessionToken' in query || 'id' in query) {
        return sessions.find((session) => {
          if (query.id !== undefined && session.id !== query.id) return false
          if (query.userId !== undefined && session.userId !== query.userId) return false
          if (query.sessionToken !== undefined && session.sessionToken !== query.sessionToken) return false
          if ('targetIdentifier' in query && session.targetIdentifier !== query.targetIdentifier) return false
          if ('scopeTenantId' in query && session.scopeTenantId !== query.scopeTenantId) return false
          if ('scopeOrganizationId' in query && session.scopeOrganizationId !== query.scopeOrganizationId) return false
          const verifiedAt = query.verifiedAt as { $ne?: Date | null } | Date | null | undefined
          if (verifiedAt && typeof verifiedAt === 'object' && '$ne' in verifiedAt) {
            if (verifiedAt.$ne === null && session.verifiedAt == null) return false
          } else if ('verifiedAt' in query && session.verifiedAt !== verifiedAt) {
            return false
          }
          return true
        }) ?? null
      }
      return null
    }),
    nativeUpdate: jest.fn(async (entity: unknown, query: Record<string, unknown>, updates: Record<string, unknown>) => {
      if (entity !== SudoSession) return 0
      const session = sessions.find((candidate) => {
        if (query.id !== undefined && candidate.id !== query.id) return false
        if (query.sessionToken !== undefined && candidate.sessionToken !== query.sessionToken) return false
        if (query.verifiedAt !== undefined && candidate.verifiedAt !== query.verifiedAt) return false
        const expiresAt = query.expiresAt as { $gt?: Date } | undefined
        if (expiresAt?.$gt && candidate.expiresAt.getTime() <= expiresAt.$gt.getTime()) return false
        return true
      })
      if (!session) return 0
      Object.assign(session, updates)
      return 1
    }),
    nativeDelete: jest.fn(async () => 0),
    execute: connectionExecute,
    transactional,
  }
  transactional.mockImplementation(async (callback: (transactionalEm: EntityManager) => Promise<unknown>) => (
    callback(em as unknown as EntityManager)
  ))

  const passwordService = {
    verifyPassword: jest.fn(async () => true),
  }

  const mfaService = {
    getUserMethods: jest.fn(async () => []),
  }

  const mfaVerificationService = {
    createChallenge: jest.fn(async () => ({
      challengeId: 'mfa-challenge-1',
      availableMethods: [{ type: 'totp', label: 'Authenticator app', icon: 'Smartphone' }],
    })),
    prepareChallenge: jest.fn(async () => ({ clientData: { codeSent: true } })),
    verifyChallenge: jest.fn(async () => true),
  }

  const service = new SudoChallengeService(
    em as unknown as EntityManager,
    passwordService as never,
    mfaService as never,
    mfaVerificationService as never,
    securityConfig,
  )

  return {
    service,
    configs,
    sessions,
    organizations,
    passwordService,
    mfaService,
    mfaVerificationService,
    connectionExecute,
    readOne: em.findOne,
  }
}

describe('SudoChallengeService', () => {
  const ORIGINAL_SUDO_SECRET = process.env.OM_SECURITY_SUDO_SECRET
  const ORIGINAL_AUTH_JWT_SECRET = process.env.AUTH_JWT_SECRET
  const ORIGINAL_AUTH_SECRET = process.env.AUTH_SECRET
  const ORIGINAL_JWT_SECRET = process.env.JWT_SECRET

  beforeEach(() => {
    jest.clearAllMocks()
    process.env.OM_SECURITY_SUDO_SECRET = 'unit-test-sudo-secret'
    delete process.env.AUTH_JWT_SECRET
    delete process.env.AUTH_SECRET
    delete process.env.JWT_SECRET
    mockedFindOneWithDecryption.mockImplementation(async (em, entity, where, options) => (
      entity === SudoChallengeConfig || entity === Organization
        ? em.findOne(entity, where, options)
        : {
          id: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          deletedAt: null,
        } as never
    ))
    registerSecuritySudoTargetEntries([
      {
        moduleId: 'security',
        targets: [
          {
            type: 'feature',
            identifier: 'security.sudo.manage',
            ttlSeconds: 300,
            challengeMethod: 'auto',
          },
        ],
      },
    ])
  })

  test('registers developer defaults on demand and resolves protection', async () => {
    const { service, configs } = createServiceContext()

    const result = await service.isProtected('security.sudo.manage', 'tenant-1', 'org-1')

    expect(result.protected).toBe(true)
    expect(configs).toHaveLength(1)
    expect(configs[0].isDeveloperDefault).toBe(true)
  })

  test('provides an MFA-required MCP key target and binds its token to the actor and scope', async () => {
    registerSecuritySudoTargetEntries([{ moduleId: 'security', targets: sudoTargets }])
    const { service, mfaService, mfaVerificationService } = createServiceContext()
    mfaService.getUserMethods.mockResolvedValue([{ id: 'mfa-1', providerType: 'totp' }] as never)
    const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
    const initiated = await service.initiate('user-1', 'api_keys.create', scope)
    expect(initiated.required).toBe(true)
    expect(initiated.method).toBe('mfa')
    expect(initiated.availableMfaMethods).toEqual([{ type: 'totp', label: 'Authenticator app', icon: 'Smartphone' }])
    await service.prepare(initiated.sessionId!, 'totp', { expectedUserId: 'user-1' })
    expect(mfaVerificationService.prepareChallenge).toHaveBeenCalled()
    const verified = await service.verify(initiated.sessionId!, 'totp', { code: '123456' }, {
      ...scope,
      expectedUserId: 'user-1',
      targetIdentifier: 'api_keys.create',
    })
    await expect(service.validateToken(verified.sudoToken, 'api_keys.create', { ...scope, expectedUserId: 'user-1' })).resolves.toBe(true)
    await expect(service.validateToken(verified.sudoToken, 'security.sudo.manage', { ...scope, expectedUserId: 'user-1' })).resolves.toBe(false)
    await expect(service.validateToken(verified.sudoToken, 'api_keys.create', { ...scope, expectedUserId: 'user-2' })).resolves.toBe(false)
    await expect(service.validateToken(verified.sudoToken, 'api_keys.create', { ...scope, organizationId: 'org-2' })).resolves.toBe(false)
  })

  test('does not downgrade passwordless MCP key verification when no MFA method is enrolled', async () => {
    registerSecuritySudoTargetEntries([{ moduleId: 'security', targets: sudoTargets }])
    const { service, passwordService } = createServiceContext()
    await expect(service.initiate('user-1', 'api_keys.create', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })).rejects.toThrow('This sudo target requires MFA, but no MFA methods are configured')
    expect(passwordService.verifyPassword).not.toHaveBeenCalled()
  })

  test('initiates password sudo challenge when no MFA methods exist', async () => {
    const { service, sessions } = createServiceContext()

    const result = await service.initiate('user-1', 'security.sudo.manage', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(result.required).toBe(true)
    expect(result.method).toBe('password')
    expect(sessions).toHaveLength(1)
  })

  test('rejects target substitution before verifying a weaker password challenge', async () => {
    const { service, passwordService } = createServiceContext()
    await service.createConfig({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      targetIdentifier: 'security.password.target',
      isEnabled: true,
      ttlSeconds: 300,
      challengeMethod: ChallengeMethod.PASSWORD,
    }, 'admin-1')
    await service.createConfig({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      targetIdentifier: 'security.mfa.target',
      isEnabled: true,
      ttlSeconds: 300,
      challengeMethod: ChallengeMethod.MFA,
    }, 'admin-1')

    const initiated = await service.initiate('user-1', 'security.password.target', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    await expect(service.verify(
      initiated.sessionId!,
      'password',
      { password: 'Valid1!Pass' },
      {
        expectedUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        targetIdentifier: 'security.mfa.target',
      },
    )).rejects.toMatchObject({ statusCode: 403 })
    expect(passwordService.verifyPassword).not.toHaveBeenCalled()
  })

  test.each([
    [{ tenantId: 'tenant-2', organizationId: 'org-1' }],
    [{ tenantId: 'tenant-1', organizationId: 'org-2' }],
  ])('rejects verification outside the initiated scope', async (scope) => {
    const { service, passwordService } = createServiceContext()
    const initiated = await service.initiate('user-1', 'security.sudo.manage', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    await expect(service.verify(
      initiated.sessionId!,
      'password',
      { password: 'Valid1!Pass' },
      {
        expectedUserId: 'user-1',
        ...scope,
        targetIdentifier: 'security.sudo.manage',
      },
    )).rejects.toMatchObject({ statusCode: 403 })
    expect(passwordService.verifyPassword).not.toHaveBeenCalled()
  })

  test('rejects a challenge after its selected sudo configuration changes', async () => {
    const { service, configs, passwordService } = createServiceContext()
    const config = await service.createConfig({
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      targetIdentifier: 'security.versioned.target',
      isEnabled: true,
      ttlSeconds: 300,
      challengeMethod: ChallengeMethod.PASSWORD,
    }, 'admin-1')
    const initiated = await service.initiate('user-1', config.targetIdentifier, {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    const storedConfig = configs.find((candidate) => candidate.id === config.id)!
    storedConfig.ttlSeconds = 600
    storedConfig.updatedAt = new Date(storedConfig.updatedAt.getTime() + 1000)

    await expect(service.verify(
      initiated.sessionId!,
      'password',
      { password: 'Valid1!Pass' },
      {
        expectedUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        targetIdentifier: config.targetIdentifier,
      },
    )).rejects.toMatchObject({ statusCode: 403 })
    expect(passwordService.verifyPassword).not.toHaveBeenCalled()
  })

  test('rejects legacy pending sessions without target and configuration bindings', async () => {
    const { service, sessions, passwordService } = createServiceContext()
    sessions.push({
      id: 'legacy-session',
      userId: 'user-1',
      tenantId: 'tenant-1',
      sessionToken: 'legacy-pending-token',
      challengeMethod: 'password',
      expiresAt: new Date(Date.now() + 60_000),
      createdAt: new Date(),
    })

    await expect(service.verify(
      'legacy-session',
      'password',
      { password: 'Valid1!Pass' },
      {
        expectedUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        targetIdentifier: 'security.sudo.manage',
      },
    )).rejects.toMatchObject({ statusCode: 404 })
    expect(passwordService.verifyPassword).not.toHaveBeenCalled()
  })

  test('allows exactly one winner when two verifiers consume the same password challenge', async () => {
    const { service, passwordService } = createServiceContext()
    const initiated = await service.initiate('user-1', 'security.sudo.manage', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    const verification = {
      expectedUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      targetIdentifier: 'security.sudo.manage',
    }

    const results = await Promise.allSettled([
      service.verify(
        initiated.sessionId!,
        'password',
        { password: 'Valid1!Pass' },
        verification,
      ),
      service.verify(
        initiated.sessionId!,
        'password',
        { password: 'Valid1!Pass' },
        verification,
      ),
    ])

    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0]).toMatchObject({ reason: { statusCode: 400 } })
    expect(passwordService.verifyPassword).toHaveBeenCalledTimes(2)
  })

  test('rejects a higher-priority policy installed while credentials are being verified', async () => {
    const { service, configs, passwordService, connectionExecute } = createServiceContext()
    const initiated = await service.initiate('user-1', 'security.sudo.manage', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })
    passwordService.verifyPassword.mockImplementationOnce(async () => {
      configs.push({
        ...configs[0],
        id: 'replacement-config',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isDeveloperDefault: false,
        challengeMethod: ChallengeMethod.MFA,
        updatedAt: new Date(configs[0].updatedAt.getTime() + 1000),
      })
      return true
    })

    await expect(service.verify(
      initiated.sessionId!,
      'password',
      { password: 'Valid1!Pass' },
      {
        expectedUserId: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        targetIdentifier: 'security.sudo.manage',
      },
    )).rejects.toMatchObject({ statusCode: 403 })
    expect(connectionExecute).toHaveBeenCalledWith('lock table "sudo_challenge_configs" in share mode')
  })

  test('verifies an MFA sudo challenge and validates the signed token', async () => {
    const { service, sessions, mfaService, mfaVerificationService } = createServiceContext()
    mfaService.getUserMethods.mockResolvedValueOnce([{ id: 'method-1' }])

    const initiated = await service.initiate('user-1', 'security.sudo.manage', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(initiated.method).toBe('mfa')
    expect(mfaVerificationService.createChallenge).toHaveBeenCalled()

    const verified = await service.verify(
      initiated.sessionId!,
      'totp',
      { code: '123456' },
      { targetIdentifier: 'security.sudo.manage' },
    )

    expect(verified.sudoToken).toBeTruthy()
    expect(sessions[0].sessionToken).not.toBe(verified.sudoToken)
    expect(sessions[0].sessionToken).toBe(createHash('sha256').update(verified.sudoToken).digest('hex'))
    await expect(service.validateToken(verified.sudoToken, 'security.sudo.manage', {
      expectedUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })).resolves.toBe(true)
  })

  test('signs sudo tokens with the active request scope when it differs from the stored user scope', async () => {
    const { service, mfaService } = createServiceContext()
    mfaService.getUserMethods.mockResolvedValueOnce([{ id: 'method-1' }])

    const initiated = await service.initiate('user-1', 'security.sudo.manage', {
      tenantId: 'tenant-override',
      organizationId: 'org-override',
    })

    const verified = await service.verify(
      initiated.sessionId!,
      'totp',
      { code: '123456' },
      {
        expectedUserId: 'user-1',
        tenantId: 'tenant-override',
        organizationId: 'org-override',
        targetIdentifier: 'security.sudo.manage',
      },
    )

    await expect(service.validateToken(verified.sudoToken, 'security.sudo.manage', {
      expectedUserId: 'user-1',
      tenantId: 'tenant-override',
      organizationId: 'org-override',
    })).resolves.toBe(true)

    await expect(service.validateToken(verified.sudoToken, 'security.sudo.manage', {
      expectedUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })).resolves.toBe(false)
  })

  test('preserves explicit null request scope when signing sudo tokens', async () => {
    const { service, mfaService } = createServiceContext()
    mfaService.getUserMethods.mockResolvedValueOnce([{ id: 'method-1' }])

    const initiated = await service.initiate('user-1', 'security.sudo.manage', {
      tenantId: null,
      organizationId: null,
    })

    const verified = await service.verify(
      initiated.sessionId!,
      'totp',
      { code: '123456' },
      {
        expectedUserId: 'user-1',
        tenantId: null,
        organizationId: null,
        targetIdentifier: 'security.sudo.manage',
      },
    )

    await expect(service.validateToken(verified.sudoToken, 'security.sudo.manage', {
      expectedUserId: 'user-1',
      tenantId: null,
      organizationId: null,
    })).resolves.toBe(true)

    await expect(service.validateToken(verified.sudoToken, 'security.sudo.manage', {
      expectedUserId: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })).resolves.toBe(false)
  })

  test('falls back to password when MFA emergency bypass is enabled', async () => {
    const { service, mfaService, mfaVerificationService } = createServiceContext({
      ...defaultSecurityModuleConfig,
      mfa: {
        ...defaultSecurityModuleConfig.mfa,
        emergencyBypass: true,
      },
    })
    mfaService.getUserMethods.mockResolvedValueOnce([{ id: 'method-1' }])

    const result = await service.initiate('user-1', 'security.sudo.manage', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(result.method).toBe('password')
    expect(mfaVerificationService.createChallenge).not.toHaveBeenCalled()
    expect(mockRequestBypassNotification).toHaveBeenCalledWith({ tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(mockEmitBypassWarning).toHaveBeenCalledWith(
      'sudo challenge downgraded to password',
      expect.objectContaining({
        availableMfaMethodCount: 1,
        userId: 'user-1',
        targetIdentifier: 'security.sudo.manage',
      }),
    )
  })

  test('does not warn when no MFA methods are available so password was already the outcome', async () => {
    const { service, mfaService, mfaVerificationService } = createServiceContext({
      ...defaultSecurityModuleConfig,
      mfa: {
        ...defaultSecurityModuleConfig.mfa,
        emergencyBypass: true,
      },
    })
    mfaService.getUserMethods.mockResolvedValueOnce([])

    const result = await service.initiate('user-1', 'security.sudo.manage', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(result.method).toBe('password')
    expect(mockRequestBypassNotification).not.toHaveBeenCalled()
    expect(mockEmitBypassWarning).not.toHaveBeenCalled()
  })

  test('does not warn when bypass is disabled even though MFA would be used', async () => {
    const { service, mfaService } = createServiceContext({
      ...defaultSecurityModuleConfig,
      mfa: {
        ...defaultSecurityModuleConfig.mfa,
        emergencyBypass: false,
      },
    })
    mfaService.getUserMethods.mockResolvedValueOnce([{ id: 'method-1' }])

    const result = await service.initiate('user-1', 'security.sudo.manage', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
    })

    expect(result.method).toBe('mfa')
    expect(mockRequestBypassNotification).not.toHaveBeenCalled()
    expect(mockEmitBypassWarning).not.toHaveBeenCalled()
  })

  describe('configuration access', () => {
    const policy = {
      targetIdentifier: 'finance.transfers.approve',
      isEnabled: true,
      ttlSeconds: 180,
      challengeMethod: ChallengeMethod.MFA,
    }
    const operator = { tenantId: 'tenant-1', organizationId: 'org-1' }
    const unselected = { tenantId: null }
    const platformAdmin = { tenantId: null, isSuperAdmin: true }
    const notFound = { name: 'SudoChallengeServiceError', statusCode: 404 }

    test('limits configuration reads to the selected tenant and platform policies', async () => {
      const { service, readOne } = createServiceContext()
      const globalPolicy = await service.createConfig(policy, 'platform-admin', platformAdmin)
      const ownPolicy = await service.createConfig({ ...policy, ...operator }, 'user-1', operator)
      const outsidePolicy = await service.createConfig({ ...policy, tenantId: 'tenant-2' }, 'platform-admin', platformAdmin)

      await expect(service.getConfigById(outsidePolicy.id, operator)).resolves.toBeNull()
      const lookup = readOne.mock.calls.findIndex(([entity, where]) => (
        entity === SudoChallengeConfig && where.id === outsidePolicy.id
      ))
      expect(lookup).toBeGreaterThanOrEqual(0)
      await expect(readOne.mock.results[lookup].value).resolves.toBeNull()
      await expect(service.getConfigById(globalPolicy.id, operator)).resolves.toBe(globalPolicy)
      await expect(service.getConfigById(ownPolicy.id, operator)).resolves.toBe(ownPolicy)

      const records = await service.listConfigs(operator)
      expect(records.filter((row) => row.targetIdentifier === policy.targetIdentifier)).toEqual([globalPolicy, ownPolicy])
      await expect(service.getConfigById(globalPolicy.id, unselected)).resolves.toBeNull()
      await expect(service.listConfigs(unselected)).resolves.toEqual([])
    })

    test('restricts configuration reads to allowed organizations while keeping tenant-wide and platform policies', async () => {
      const { service } = createServiceContext()
      const globalPolicy = await service.createConfig(policy, 'platform-admin', platformAdmin)
      const tenantPolicy = await service.createConfig({ ...policy, tenantId: 'tenant-1' }, 'platform-admin', platformAdmin)
      const org1Policy = await service.createConfig({ ...policy, tenantId: 'tenant-1', organizationId: 'org-1' }, 'platform-admin', platformAdmin)
      const org2Policy = await service.createConfig({ ...policy, tenantId: 'tenant-1', organizationId: 'org-2' }, 'platform-admin', platformAdmin)
      const otherTenantPolicy = await service.createConfig({ ...policy, tenantId: 'tenant-2', organizationId: 'org-foreign' }, 'platform-admin', platformAdmin)

      const restrictedOrg1 = { tenantId: 'tenant-1', organizationId: null, allowedOrganizationIds: ['org-1'] }
      const restrictedEmpty = { tenantId: 'tenant-1', organizationId: null, allowedOrganizationIds: [] as string[] }
      const unrestrictedTenant = { tenantId: 'tenant-1', organizationId: null, allowedOrganizationIds: null }

      const visibleToOrg1 = (await service.listConfigs(restrictedOrg1))
        .filter((row) => row.targetIdentifier === policy.targetIdentifier)
      expect(visibleToOrg1).toEqual([globalPolicy, tenantPolicy, org1Policy])
      await expect(service.getConfigById(globalPolicy.id, restrictedOrg1)).resolves.toBe(globalPolicy)
      await expect(service.getConfigById(tenantPolicy.id, restrictedOrg1)).resolves.toBe(tenantPolicy)
      await expect(service.getConfigById(org1Policy.id, restrictedOrg1)).resolves.toBe(org1Policy)
      await expect(service.getConfigById(org2Policy.id, restrictedOrg1)).resolves.toBeNull()
      await expect(service.getConfigById(otherTenantPolicy.id, restrictedOrg1)).resolves.toBeNull()

      const visibleToEmpty = (await service.listConfigs(restrictedEmpty))
        .filter((row) => row.targetIdentifier === policy.targetIdentifier)
      expect(visibleToEmpty).toEqual([globalPolicy, tenantPolicy])
      await expect(service.getConfigById(org1Policy.id, restrictedEmpty)).resolves.toBeNull()
      await expect(service.getConfigById(org2Policy.id, restrictedEmpty)).resolves.toBeNull()

      const visibleToUnrestricted = (await service.listConfigs(unrestrictedTenant))
        .filter((row) => row.targetIdentifier === policy.targetIdentifier)
      expect(visibleToUnrestricted).toEqual([globalPolicy, tenantPolicy, org1Policy, org2Policy])
      await expect(service.getConfigById(org2Policy.id, unrestrictedTenant)).resolves.toBe(org2Policy)
    })

    test.each([
      { tenantId: 'tenant-2', organizationId: null },
      { tenantId: 'tenant-1', organizationId: 'org-2' },
      { tenantId: null, organizationId: null },
    ])('hides policies outside the mutation scope %j', async (location) => {
      const { service } = createServiceContext()
      const config = await service.createConfig({ ...policy, ...location }, 'platform-admin', platformAdmin)

      await expect(service.updateConfig(config.id, { isEnabled: false }, 'user-1', operator)).rejects.toMatchObject(notFound)
      await expect(service.deleteConfig(config.id, operator)).rejects.toMatchObject(notFound)
      expect(config).toMatchObject({ isEnabled: true, configuredBy: 'platform-admin', deletedAt: null })
    })

    test.each(['tenant-2', null])('does not let a tenant policy move to tenant %s', async (tenantId) => {
      const { service } = createServiceContext()
      const config = await service.createConfig({ ...policy, tenantId: operator.tenantId }, 'user-1', operator)
      const originalVersion = config.updatedAt

      await expect(service.updateConfig(config.id, { tenantId, isEnabled: false }, 'user-1', operator)).rejects.toMatchObject(notFound)
      expect(config).toMatchObject({ tenantId: operator.tenantId, isEnabled: true, updatedAt: originalVersion })
    })

    test.each(['tenant-2', null])('does not let a tenant operator create a policy for tenant %s', async (tenantId) => {
      const { service, configs } = createServiceContext()

      await expect(service.createConfig({ ...policy, tenantId }, 'user-1', operator)).rejects.toMatchObject(notFound)
      expect(configs.some((row) => row.targetIdentifier === policy.targetIdentifier)).toBe(false)
    })

    test('platform authority can edit and remove a tenant policy without selecting that tenant', async () => {
      const { service } = createServiceContext()
      const config = await service.createConfig({ ...policy, ...operator }, 'user-1', operator)

      await expect(service.updateConfig(config.id, { ttlSeconds: 240 }, 'user-1', unselected)).rejects.toMatchObject(notFound)
      await expect(service.deleteConfig(config.id, unselected)).rejects.toMatchObject(notFound)
      await expect(service.updateConfig(config.id, { ttlSeconds: 240 }, 'platform-admin', platformAdmin)).resolves.toMatchObject({
        ttlSeconds: 240,
        configuredBy: 'platform-admin',
      })
      await service.deleteConfig(config.id, platformAdmin)
      expect(config.deletedAt).toBeInstanceOf(Date)
    })

    test('an organization-restricted operator cannot write tenant-wide configurations', async () => {
      const { service, configs } = createServiceContext()
      const restricted = { ...operator, allowedOrganizationIds: ['org-1'] }
      const forbidden = { name: 'SudoChallengeServiceError', statusCode: 403 }
      const tenantWide = await service.createConfig({ ...policy, tenantId: operator.tenantId }, 'user-1', operator)

      await expect(service.createConfig({ ...policy, targetIdentifier: 'other.target', tenantId: operator.tenantId }, 'user-2', restricted))
        .rejects.toMatchObject(forbidden)
      await expect(service.updateConfig(tenantWide.id, { isEnabled: false }, 'user-2', restricted)).rejects.toMatchObject(forbidden)
      await expect(service.deleteConfig(tenantWide.id, restricted)).rejects.toMatchObject(forbidden)
      expect(tenantWide).toMatchObject({ isEnabled: true, configuredBy: 'user-1', deletedAt: null })
      expect(configs.some((row) => row.targetIdentifier === 'other.target')).toBe(false)

      const ownOrganization = await service.createConfig({ ...policy, ...operator }, 'user-2', restricted)
      await expect(service.updateConfig(ownOrganization.id, { ttlSeconds: 240 }, 'user-2', restricted))
        .resolves.toMatchObject({ ttlSeconds: 240 })
      await expect(service.updateConfig(ownOrganization.id, { organizationId: null }, 'user-2', restricted))
        .rejects.toMatchObject(forbidden)
    })

    test.each([
      ['foreign tenant organization', 'org-foreign'],
      ['nonexistent organization', 'org-missing'],
      ['soft-deleted organization', 'org-deleted'],
    ])('rejects creating a sudo config targeting a %s for both unrestricted tenant and platform admins', async (_label, badOrganizationId) => {
      const { service, configs } = createServiceContext()
      const unrestrictedTenantAdmin = { tenantId: 'tenant-1', organizationId: null, allowedOrganizationIds: null }

      await expect(
        service.createConfig(
          { ...policy, tenantId: 'tenant-1', organizationId: badOrganizationId },
          'user-1',
          unrestrictedTenantAdmin,
        ),
      ).rejects.toMatchObject(notFound)

      await expect(
        service.createConfig(
          { ...policy, tenantId: 'tenant-1', organizationId: badOrganizationId },
          'platform-admin',
          platformAdmin,
        ),
      ).rejects.toMatchObject(notFound)

      expect(configs.some((row) => row.targetIdentifier === policy.targetIdentifier)).toBe(false)
    })

    test.each([
      ['foreign tenant organization', 'org-foreign'],
      ['nonexistent organization', 'org-missing'],
      ['soft-deleted organization', 'org-deleted'],
    ])('rejects updating a sudo config to a %s and leaves the row unchanged', async (_label, badOrganizationId) => {
      const { service } = createServiceContext()
      const unrestrictedTenantAdmin = { tenantId: 'tenant-1', organizationId: null, allowedOrganizationIds: null }
      const config = await service.createConfig(
        { ...policy, tenantId: 'tenant-1', organizationId: 'org-1' },
        'user-1',
        unrestrictedTenantAdmin,
      )
      const originalUpdatedAt = config.updatedAt

      await expect(
        service.updateConfig(config.id, { organizationId: badOrganizationId }, 'user-1', unrestrictedTenantAdmin),
      ).rejects.toMatchObject(notFound)
      await expect(
        service.updateConfig(config.id, { organizationId: badOrganizationId }, 'platform-admin', platformAdmin),
      ).rejects.toMatchObject(notFound)

      expect(config).toMatchObject({ tenantId: 'tenant-1', organizationId: 'org-1', updatedAt: originalUpdatedAt })
    })

    test('allows unrestricted tenant admin to create and update sudo configs for active organizations of the same tenant', async () => {
      const { service } = createServiceContext()
      const unrestrictedTenantAdmin = { tenantId: 'tenant-1', organizationId: null, allowedOrganizationIds: null }

      const created = await service.createConfig(
        { ...policy, tenantId: 'tenant-1', organizationId: 'org-1' },
        'user-1',
        unrestrictedTenantAdmin,
      )
      expect(created).toMatchObject({ tenantId: 'tenant-1', organizationId: 'org-1' })

      const updated = await service.updateConfig(
        created.id,
        { organizationId: 'org-2' },
        'user-1',
        unrestrictedTenantAdmin,
      )
      expect(updated).toMatchObject({ tenantId: 'tenant-1', organizationId: 'org-2' })
    })

    test('allows clearing organizationId or deleting a legacy config with a foreign organization', async () => {
      const { service, configs } = createServiceContext()
      const unrestrictedTenantAdmin = { tenantId: 'tenant-1', organizationId: null, allowedOrganizationIds: null }
      configs.push({
        id: 'legacy-foreign-1',
        tenantId: 'tenant-1',
        organizationId: 'org-foreign',
        label: 'Legacy row',
        targetIdentifier: 'legacy.target.1',
        isEnabled: true,
        isDeveloperDefault: false,
        ttlSeconds: 300,
        challengeMethod: ChallengeMethod.PASSWORD,
        configuredBy: 'user-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      })
      configs.push({
        id: 'legacy-foreign-2',
        tenantId: 'tenant-1',
        organizationId: 'org-foreign',
        label: 'Legacy row 2',
        targetIdentifier: 'legacy.target.2',
        isEnabled: true,
        isDeveloperDefault: false,
        ttlSeconds: 300,
        challengeMethod: ChallengeMethod.PASSWORD,
        configuredBy: 'user-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      })

      await expect(
        service.updateConfig('legacy-foreign-1', { organizationId: null }, 'user-1', unrestrictedTenantAdmin),
      ).resolves.toMatchObject({ tenantId: 'tenant-1', organizationId: null })
      await expect(service.deleteConfig('legacy-foreign-2', unrestrictedTenantAdmin)).resolves.toBeUndefined()
      expect(configs.find((row) => row.id === 'legacy-foreign-2')?.deletedAt).toBeInstanceOf(Date)
    })

    test('rejects an organization whose parent tenant is soft-deleted', async () => {
      const { service, configs } = createServiceContext()
      await expect(
        service.createConfig(
          { ...policy, tenantId: 'tenant-deleted', organizationId: 'org-of-deleted-tenant' },
          'platform-admin',
          platformAdmin,
        ),
      ).rejects.toMatchObject(notFound)

      const existing = await service.createConfig(
        { ...policy, tenantId: 'tenant-1', organizationId: 'org-1' },
        'platform-admin',
        platformAdmin,
      )
      await expect(
        service.updateConfig(
          existing.id,
          { tenantId: 'tenant-deleted', organizationId: 'org-of-deleted-tenant' },
          'platform-admin',
          platformAdmin,
        ),
      ).rejects.toMatchObject(notFound)
      expect(configs.filter((row) => row.targetIdentifier === policy.targetIdentifier)).toHaveLength(1)
    })

    test('rejects superadmin partial update changing tenantId while leaving an organization from the previous tenant', async () => {
      const { service } = createServiceContext()
      const config = await service.createConfig(
        { ...policy, tenantId: 'tenant-1', organizationId: 'org-1' },
        'platform-admin',
        platformAdmin,
      )

      await expect(
        service.updateConfig(config.id, { tenantId: 'tenant-2' }, 'platform-admin', platformAdmin),
      ).rejects.toMatchObject(notFound)
      expect(config).toMatchObject({ tenantId: 'tenant-1', organizationId: 'org-1' })

      await expect(
        service.updateConfig(
          config.id,
          { tenantId: 'tenant-2', organizationId: 'org-foreign' },
          'platform-admin',
          platformAdmin,
        ),
      ).resolves.toMatchObject({ tenantId: 'tenant-2', organizationId: 'org-foreign' })
    })

    test('rejects updating non-scope fields on a legacy row that still references a foreign organization', async () => {
      const { service, configs } = createServiceContext()
      const unrestrictedTenantAdmin = { tenantId: 'tenant-1', organizationId: null, allowedOrganizationIds: null }
      configs.push({
        id: 'legacy-foreign-readonly',
        tenantId: 'tenant-1',
        organizationId: 'org-foreign',
        label: 'Legacy row',
        targetIdentifier: 'legacy.target.readonly',
        isEnabled: true,
        isDeveloperDefault: false,
        ttlSeconds: 300,
        challengeMethod: ChallengeMethod.PASSWORD,
        configuredBy: 'user-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      })

      await expect(
        service.updateConfig('legacy-foreign-readonly', { isEnabled: false }, 'user-1', unrestrictedTenantAdmin),
      ).rejects.toMatchObject(notFound)
      expect(configs.find((row) => row.id === 'legacy-foreign-readonly')?.isEnabled).toBe(true)
    })

    test('rejects foreign or nonexistent organizations even when direct createConfig omits scope', async () => {
      const { service, configs } = createServiceContext()

      await expect(
        service.createConfig({ ...policy, tenantId: 'tenant-1', organizationId: 'org-foreign' }, 'internal'),
      ).rejects.toMatchObject(notFound)
      await expect(
        service.createConfig({ ...policy, tenantId: 'tenant-1', organizationId: 'org-missing' }, 'internal'),
      ).rejects.toMatchObject(notFound)
      expect(configs.some((row) => row.targetIdentifier === policy.targetIdentifier)).toBe(false)
    })
  })

  describe('protection precedence', () => {
    const target = 'finance.transfers.approve'
    const base = { targetIdentifier: target, ttlSeconds: 180, challengeMethod: ChallengeMethod.AUTO }
    const platformAdmin = { tenantId: null, isSuperAdmin: true }

    test('an organization config cannot disable a tenant-wide mandate', async () => {
      const { service } = createServiceContext()
      const tenantMandate = await service.createConfig({ ...base, tenantId: 'tenant-1', isEnabled: true }, 'admin', platformAdmin)
      await service.createConfig({ ...base, tenantId: 'tenant-1', organizationId: 'org-1', isEnabled: false }, 'admin', platformAdmin)

      await expect(service.isProtected(target, 'tenant-1', 'org-1')).resolves.toEqual({ protected: true, config: tenantMandate, ttlSeconds: 180 })
    })

    test('a tenant config cannot disable a platform mandate', async () => {
      const { service } = createServiceContext()
      const platformMandate = await service.createConfig({ ...base, isEnabled: true }, 'admin', platformAdmin)
      await service.createConfig({ ...base, tenantId: 'tenant-1', isEnabled: false }, 'admin', platformAdmin)

      await expect(service.isProtected(target, 'tenant-1', 'org-1')).resolves.toEqual({ protected: true, config: platformMandate, ttlSeconds: 180 })
    })

    test('an organization config cannot downgrade a tenant-wide MFA mandate to password', async () => {
      const { service } = createServiceContext()
      const tenantMandate = await service.createConfig(
        { ...base, tenantId: 'tenant-1', isEnabled: true, challengeMethod: ChallengeMethod.MFA, ttlSeconds: 120 },
        'admin',
        platformAdmin,
      )
      await service.createConfig(
        { ...base, tenantId: 'tenant-1', organizationId: 'org-1', isEnabled: true, challengeMethod: ChallengeMethod.PASSWORD, ttlSeconds: 3600 },
        'admin',
        platformAdmin,
      )

      const resolution = await service.isProtected(target, 'tenant-1', 'org-1')
      expect(resolution.config).toBe(tenantMandate)
      expect(resolution.ttlSeconds).toBe(120)
    })

    test('an organization config can tighten a tenant-wide mandate', async () => {
      const { service } = createServiceContext()
      await service.createConfig(
        { ...base, tenantId: 'tenant-1', isEnabled: true, challengeMethod: ChallengeMethod.AUTO, ttlSeconds: 600 },
        'admin',
        platformAdmin,
      )
      const orgConfig = await service.createConfig(
        { ...base, tenantId: 'tenant-1', organizationId: 'org-1', isEnabled: true, challengeMethod: ChallengeMethod.MFA, ttlSeconds: 120 },
        'admin',
        platformAdmin,
      )

      const resolution = await service.isProtected(target, 'tenant-1', 'org-1')
      expect(resolution.config).toBe(orgConfig)
      expect(resolution.ttlSeconds).toBe(120)
    })

    test('a stronger organization method keeps the shorter tenant-wide TTL', async () => {
      const { service } = createServiceContext()
      await service.createConfig(
        { ...base, tenantId: 'tenant-1', isEnabled: true, challengeMethod: ChallengeMethod.AUTO, ttlSeconds: 90 },
        'admin',
        platformAdmin,
      )
      const orgConfig = await service.createConfig(
        { ...base, tenantId: 'tenant-1', organizationId: 'org-1', isEnabled: true, challengeMethod: ChallengeMethod.MFA, ttlSeconds: 3600 },
        'admin',
        platformAdmin,
      )

      const resolution = await service.isProtected(target, 'tenant-1', 'org-1')
      expect(resolution.config).toBe(orgConfig)
      expect(resolution.ttlSeconds).toBe(90)
    })

    test('a tenant config can still relax a developer default', async () => {
      const { service } = createServiceContext()
      const tenantConfig = await service.createConfig(
        { ...base, targetIdentifier: 'security.sudo.manage', tenantId: 'tenant-1', isEnabled: true, challengeMethod: ChallengeMethod.PASSWORD },
        'admin',
        platformAdmin,
      )

      const resolution = await service.isProtected('security.sudo.manage', 'tenant-1', 'org-1')
      expect(resolution.config).toBe(tenantConfig)
    })

    test('a tenant config can still opt out of a developer default', async () => {
      const { service } = createServiceContext()
      await service.createConfig(
        { ...base, targetIdentifier: 'security.sudo.manage', tenantId: 'tenant-1', isEnabled: false },
        'admin',
        platformAdmin,
      )

      await expect(service.isProtected('security.sudo.manage', 'tenant-1', 'org-1')).resolves.toEqual({ protected: false })
      await expect(service.isProtected('security.sudo.manage', 'tenant-2', null)).resolves.toMatchObject({ protected: true })
    })
  })

  describe('signed token payload shape validation', () => {
    const validPayload = {
      sid: 'session-shape-1',
      sub: 'user-1',
      tid: 'tenant-1',
      oid: 'org-1',
      tgt: 'security.sudo.manage',
      exp: Date.now() + 60_000,
    }

    function seedMatchingSession(
      sessions: SessionRecord[],
      token: string,
      overrides: Partial<SessionRecord> = {},
    ) {
      sessions.push({
        id: validPayload.sid,
        userId: validPayload.sub,
        tenantId: 'tenant-1',
        scopeTenantId: validPayload.tid,
        scopeOrganizationId: validPayload.oid,
        targetIdentifier: validPayload.tgt,
        sudoConfigId: 'config-1',
        sudoConfigUpdatedAt: new Date(),
        sessionToken: token,
        challengeMethod: 'password',
        expiresAt: new Date(Date.now() + 60_000),
        verifiedAt: new Date(),
        createdAt: new Date(),
        ...overrides,
      })
    }

    test('rejects an HMAC-valid token whose payload is missing the exp field even when a live session exists', async () => {
      const { service, sessions } = createServiceContext()
      const { exp: _exp, ...withoutExp } = validPayload
      const token = signSudoTokenWithPayload(withoutExp)
      seedMatchingSession(sessions, token)

      await expect(
        service.validateToken(token, 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).resolves.toBe(false)
    })

    test('rejects an HMAC-valid token whose exp is not numeric even when a live session exists', async () => {
      const { service, sessions } = createServiceContext()
      const token = signSudoTokenWithPayload({ ...validPayload, exp: 'not-a-number' })
      seedMatchingSession(sessions, token)

      await expect(
        service.validateToken(token, 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).resolves.toBe(false)
    })

    test('rejects an HMAC-valid token whose payload is not an object', async () => {
      const { service } = createServiceContext()
      const token = signSudoTokenWithPayload('totally-not-a-payload')

      await expect(
        service.validateToken(token, 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).resolves.toBe(false)
    })

    test('rejects an HMAC-valid token whose tid has the wrong type even when a live session exists', async () => {
      const { service, sessions } = createServiceContext()
      const token = signSudoTokenWithPayload({ ...validPayload, tid: 42 })
      seedMatchingSession(sessions, token)

      await expect(
        service.validateToken(token, 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).resolves.toBe(false)
    })

    test('accepts an HMAC-valid token with a well-formed payload and a live session', async () => {
      const { service, sessions } = createServiceContext()
      const token = signSudoTokenWithPayload(validPayload)
      seedMatchingSession(sessions, token)

      await expect(
        service.validateToken(token, 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).resolves.toBe(true)
    })

    test.each([
      ['target', { targetIdentifier: 'security.other.target' }],
      ['tenant scope', { scopeTenantId: 'tenant-2' }],
      ['organization scope', { scopeOrganizationId: 'org-2' }],
      ['verification state', { verifiedAt: null }],
    ])('rejects a well-formed token when the durable %s binding differs', async (_label, overrides) => {
      const { service, sessions } = createServiceContext()
      const token = signSudoTokenWithPayload(validPayload)
      seedMatchingSession(sessions, token, overrides)

      await expect(
        service.validateToken(token, 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).resolves.toBe(false)
    })
  })

  describe('sudo secret resolution', () => {
    afterAll(() => {
      if (ORIGINAL_SUDO_SECRET === undefined) delete process.env.OM_SECURITY_SUDO_SECRET
      else process.env.OM_SECURITY_SUDO_SECRET = ORIGINAL_SUDO_SECRET
      if (ORIGINAL_AUTH_JWT_SECRET === undefined) delete process.env.AUTH_JWT_SECRET
      else process.env.AUTH_JWT_SECRET = ORIGINAL_AUTH_JWT_SECRET
      if (ORIGINAL_AUTH_SECRET === undefined) delete process.env.AUTH_SECRET
      else process.env.AUTH_SECRET = ORIGINAL_AUTH_SECRET
      if (ORIGINAL_JWT_SECRET === undefined) delete process.env.JWT_SECRET
      else process.env.JWT_SECRET = ORIGINAL_JWT_SECRET
    })

    async function initiateMfaChallenge(service: SudoChallengeService, mfaService: { getUserMethods: jest.Mock }) {
      mfaService.getUserMethods.mockResolvedValueOnce([{ id: 'method-1' }])
      return service.initiate('user-1', 'security.sudo.manage', {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })
    }

    test('verify throws a descriptive error when no sudo secret env var is set', async () => {
      delete process.env.OM_SECURITY_SUDO_SECRET
      delete process.env.AUTH_JWT_SECRET
      delete process.env.AUTH_SECRET
      delete process.env.JWT_SECRET

      const { service, mfaService } = createServiceContext()
      const initiated = await initiateMfaChallenge(service, mfaService)

      await expect(
        service.verify(
          initiated.sessionId!,
          'totp',
          { code: '123456' },
          { targetIdentifier: 'security.sudo.manage' },
        ),
      ).rejects.toThrow(/OM_SECURITY_SUDO_SECRET, AUTH_JWT_SECRET, AUTH_SECRET, or JWT_SECRET/)
    })

    test('validateToken throws when no sudo secret env var is set', async () => {
      delete process.env.OM_SECURITY_SUDO_SECRET
      delete process.env.AUTH_JWT_SECRET
      delete process.env.AUTH_SECRET
      delete process.env.JWT_SECRET

      const { service } = createServiceContext()

      await expect(
        service.validateToken('fabricated.token', 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).rejects.toThrow(/OM_SECURITY_SUDO_SECRET, AUTH_JWT_SECRET, AUTH_SECRET, or JWT_SECRET/)
    })

    test('empty-string env vars are treated as unset and throw', async () => {
      process.env.OM_SECURITY_SUDO_SECRET = ''
      process.env.AUTH_JWT_SECRET = '   '
      process.env.AUTH_SECRET = '\t'
      process.env.JWT_SECRET = ''

      const { service, mfaService } = createServiceContext()
      const initiated = await initiateMfaChallenge(service, mfaService)

      await expect(
        service.verify(
          initiated.sessionId!,
          'totp',
          { code: '123456' },
          { targetIdentifier: 'security.sudo.manage' },
        ),
      ).rejects.toThrow(/OM_SECURITY_SUDO_SECRET, AUTH_JWT_SECRET, AUTH_SECRET, or JWT_SECRET/)
    })

    test('OM_SECURITY_SUDO_SECRET wins over the other fallbacks', async () => {
      process.env.OM_SECURITY_SUDO_SECRET = 'primary-secret'
      process.env.AUTH_JWT_SECRET = 'auth-jwt-secret'
      process.env.AUTH_SECRET = 'auth-secret'
      process.env.JWT_SECRET = 'legacy-secret'

      const { service, mfaService } = createServiceContext()
      const initiated = await initiateMfaChallenge(service, mfaService)
      const verified = await service.verify(
        initiated.sessionId!,
        'totp',
        { code: '123456' },
        { targetIdentifier: 'security.sudo.manage' },
      )

      process.env.OM_SECURITY_SUDO_SECRET = 'rotated-primary-secret'
      await expect(
        service.validateToken(verified.sudoToken, 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).resolves.toBe(false)
    })

    test('AUTH_JWT_SECRET wins over AUTH_SECRET and JWT_SECRET when OM_SECURITY_SUDO_SECRET is unset', async () => {
      delete process.env.OM_SECURITY_SUDO_SECRET
      process.env.AUTH_JWT_SECRET = 'auth-jwt-secret'
      process.env.AUTH_SECRET = 'auth-secret'
      process.env.JWT_SECRET = 'legacy-secret'

      const { service, mfaService } = createServiceContext()
      const initiated = await initiateMfaChallenge(service, mfaService)
      const verified = await service.verify(
        initiated.sessionId!,
        'totp',
        { code: '123456' },
        { targetIdentifier: 'security.sudo.manage' },
      )

      process.env.AUTH_JWT_SECRET = 'rotated-auth-jwt-secret'
      await expect(
        service.validateToken(verified.sudoToken, 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).resolves.toBe(false)
    })

    test('AUTH_SECRET wins over JWT_SECRET when neither OM_SECURITY_SUDO_SECRET nor AUTH_JWT_SECRET is set', async () => {
      delete process.env.OM_SECURITY_SUDO_SECRET
      delete process.env.AUTH_JWT_SECRET
      process.env.AUTH_SECRET = 'auth-secret'
      process.env.JWT_SECRET = 'legacy-secret'

      const { service, mfaService } = createServiceContext()
      const initiated = await initiateMfaChallenge(service, mfaService)
      const verified = await service.verify(
        initiated.sessionId!,
        'totp',
        { code: '123456' },
        { targetIdentifier: 'security.sudo.manage' },
      )

      process.env.AUTH_SECRET = 'rotated-auth-secret'
      await expect(
        service.validateToken(verified.sudoToken, 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).resolves.toBe(false)
    })

    test('JWT_SECRET-only deployment can round-trip a sudo token', async () => {
      delete process.env.OM_SECURITY_SUDO_SECRET
      delete process.env.AUTH_JWT_SECRET
      delete process.env.AUTH_SECRET
      process.env.JWT_SECRET = 'legacy-only-secret'

      const { service, mfaService } = createServiceContext()
      const initiated = await initiateMfaChallenge(service, mfaService)
      const verified = await service.verify(
        initiated.sessionId!,
        'totp',
        { code: '123456' },
        { targetIdentifier: 'security.sudo.manage' },
      )

      await expect(
        service.validateToken(verified.sudoToken, 'security.sudo.manage', {
          expectedUserId: 'user-1',
          tenantId: 'tenant-1',
          organizationId: 'org-1',
        }),
      ).resolves.toBe(true)
    })
  })
})
