import type { EntityManager } from '@mikro-orm/postgresql'
import { findOneWithDecryption, findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { MfaRecoveryCode, MfaVerificationState, UserMfaMethod } from '../../data/entities'
import { emitSecurityEvent } from '../../events'
import { MfaAdminService, MfaAdminServiceError } from '../MfaAdminService'

jest.mock('../../events', () => ({
  emitSecurityEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findWithDecryption: jest.fn(),
  findOneWithDecryption: jest.fn(async (em: any, _entity: unknown, where: any) => {
    return em.findOne(_entity, where)
  }),
}))

type MockMethod = {
  id: string
  principalType?: string
  tenantId?: string
  userId: string
  type: string
  label?: string | null
  isActive: boolean
  lastUsedAt?: Date | null
  updatedAt: Date
  deletedAt: Date | null
  createdAt: Date
}

type MockRecoveryCode = {
  principalType?: string
  tenantId?: string
  userId: string
  isUsed: boolean
  usedAt?: Date | null
}

type MockUser = {
  id: string
  tenantId: string | null
  organizationId: string | null
  email: string
  deletedAt: Date | null
}

function matchesPrincipalQuery(
  item: { principalType?: string; tenantId?: string },
  query: Record<string, unknown>,
): boolean {
  if (query.principalType !== undefined && (item.principalType ?? 'user') !== query.principalType) return false
  if (typeof query.tenantId === 'string' && item.tenantId !== query.tenantId) return false
  return true
}

function createContext({ hasVerificationState = true } = {}) {
  const methods: MockMethod[] = []
  const recoveryCodes: MockRecoveryCode[] = []
  const verificationState = { id: 'state-1', userId: 'user-1', tenantId: 'tenant-1' }
  const users = new Map<string, MockUser>([
    [
      'user-1',
      {
        id: 'user-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        email: 'user@example.com',
        deletedAt: null,
      },
    ],
  ])

  const em = {
    find: jest.fn(async (_entity: unknown, query: Record<string, unknown>) => {
      if ('isActive' in query) {
        const userIdQuery = query.userId
        const userIds =
          typeof userIdQuery === 'string'
            ? [userIdQuery]
            : (
                userIdQuery as { $in?: string[] } | undefined
              )?.$in ?? []
        return methods.filter(
          (item) =>
            userIds.includes(item.userId) &&
            matchesPrincipalQuery(item, query) &&
            item.isActive === query.isActive &&
            item.deletedAt === (query.deletedAt as Date | null),
        )
      }
      return recoveryCodes.filter(
        (item) => item.userId === query.userId && matchesPrincipalQuery(item, query) && item.isUsed === query.isUsed,
      )
    }),
    findOne: jest.fn(async (entity: unknown, query: Record<string, unknown>) => {
      if (entity === MfaVerificationState) {
        return hasVerificationState && query.userId === 'user-1' && query.tenantId === 'tenant-1'
          ? verificationState
          : null
      }
      if (typeof query.id !== 'string') return null
      const candidate = users.get(query.id)
      if (!candidate) return null
      if (query.deletedAt !== null) return null
      if (typeof query.tenantId === 'string' && candidate.tenantId !== query.tenantId) {
        return null
      }
      return candidate
    }),
    count: jest.fn(async (_entity: unknown, query: Record<string, unknown>) => {
      if ('isActive' in query) {
        return methods.filter(
          (item) =>
            item.userId === query.userId &&
            item.isActive === query.isActive &&
            item.deletedAt === (query.deletedAt as Date | null),
        ).length
      }
      return recoveryCodes.filter(
        (item) => item.userId === query.userId && item.isUsed === query.isUsed,
      ).length
    }),
    remove: jest.fn(),
    flush: jest.fn().mockResolvedValue(undefined),
    nativeUpdate: jest.fn(async () => 2),
    execute: jest.fn().mockResolvedValue([]),
  }
  const transactional = jest.fn(async <Result>(work: (transaction: typeof em) => Promise<Result>) => work(em))

  const mfaEnforcementService = {
    checkUserCompliance: jest.fn(async () => ({ compliant: true, enforced: false as const })),
  }

  const service = new MfaAdminService(
    Object.assign(em, { transactional }) as unknown as EntityManager,
    mfaEnforcementService as never,
  )

  return { service, em, users, methods, recoveryCodes, verificationState, mfaEnforcementService }
}

const mockedFindWithDecryption = findWithDecryption as jest.MockedFunction<typeof findWithDecryption>
const mockedFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const mockedEmitSecurityEvent = emitSecurityEvent as jest.MockedFunction<typeof emitSecurityEvent>

describe('MfaAdminService', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  function seedTwoMethodsAndCodes(methods: MockMethod[], recoveryCodes: MockRecoveryCode[]) {
    methods.push(
      {
        id: 'method-1',
        userId: 'user-1',
        type: 'totp',
        label: 'Phone',
        isActive: true,
        lastUsedAt: null,
        updatedAt: new Date(),
        deletedAt: null,
        createdAt: new Date(),
      },
      {
        id: 'method-2',
        userId: 'user-1',
        type: 'passkey',
        label: 'YubiKey',
        isActive: true,
        lastUsedAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        createdAt: new Date(),
      },
    )
    recoveryCodes.push(
      { userId: 'user-1', isUsed: false, usedAt: null },
      { userId: 'user-1', isUsed: false, usedAt: null },
    )
  }

  test('resetUserMfa clears verification state with the selected user’s methods and recovery codes', async () => {
    const { service, em, methods, recoveryCodes, verificationState } = createContext()
    seedTwoMethodsAndCodes(methods, recoveryCodes)

    await service.resetUserMfa('admin-1', 'user-1', 'security incident', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      isSuperAdmin: false,
    })

    expect(methods.every((method) => method.isActive === false)).toBe(true)
    expect(methods.every((method) => method.deletedAt instanceof Date)).toBe(true)
    expect(recoveryCodes.every((code) => code.isUsed === true)).toBe(true)
    expect(em.execute).toHaveBeenCalledWith(
      'select pg_advisory_xact_lock(hashtextextended(?::text, 0))',
      ['security:mfa:tenant-1:user-1'],
    )
    expect(em.execute.mock.invocationCallOrder[0]).toBeLessThan(em.remove.mock.invocationCallOrder[0])
    expect(em.remove).toHaveBeenCalledWith(verificationState)
    expect(em.remove.mock.invocationCallOrder[0]).toBeLessThan(em.flush.mock.invocationCallOrder[0])
    expect(em.flush.mock.invocationCallOrder[0]).toBeLessThan(mockedEmitSecurityEvent.mock.invocationCallOrder[0])
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.mfa.reset',
      expect.objectContaining({
        adminId: 'admin-1',
        targetUserId: 'user-1',
        reason: 'security incident',
      }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  test('resetUserMfa still revokes methods and codes when there is no verification state', async () => {
    const { service, em, methods, recoveryCodes } = createContext({ hasVerificationState: false })
    seedTwoMethodsAndCodes(methods, recoveryCodes)

    await service.resetUserMfa('admin-1', 'user-1', 'security incident', { tenantId: 'tenant-1' })

    expect(em.remove).not.toHaveBeenCalled()
    expect(methods.every((method) => method.isActive === false)).toBe(true)
    expect(recoveryCodes.every((code) => code.isUsed === true)).toBe(true)
  })

  test('resetUserMfa does not publish an event if the reset fails to flush', async () => {
    const { service, em } = createContext()
    em.flush.mockRejectedValueOnce(new Error('[internal] Test flush failure'))

    await expect(
      service.resetUserMfa('admin-1', 'user-1', 'security incident', { tenantId: 'tenant-1' }),
    ).rejects.toThrow('Test flush failure')

    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('resetUserMfa rejects cross-tenant non-superadmin with 404 and performs no mutations or events', async () => {
    const { service, em, methods, recoveryCodes } = createContext()
    seedTwoMethodsAndCodes(methods, recoveryCodes)

    await expect(
      service.resetUserMfa('admin-2', 'user-1', 'investigation', {
        tenantId: 'tenant-2',
        organizationId: 'org-2',
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({
      name: 'MfaAdminServiceError',
      statusCode: 404,
      message: 'User not found',
    } satisfies Partial<MfaAdminServiceError>)

    expect(methods.every((method) => method.isActive === true)).toBe(true)
    expect(methods.every((method) => method.deletedAt === null)).toBe(true)
    expect(recoveryCodes.every((code) => code.isUsed === false)).toBe(true)
    expect(em.findOne).not.toHaveBeenCalledWith(MfaVerificationState, expect.anything())
    expect(em.execute).not.toHaveBeenCalled()
    expect(em.remove).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('resetUserMfa allows a superadmin in any tenant to reset MFA', async () => {
    const { service, em, methods, recoveryCodes, verificationState } = createContext()
    seedTwoMethodsAndCodes(methods, recoveryCodes)

    await service.resetUserMfa('root-1', 'user-1', 'incident', {
      tenantId: 'tenant-2',
      organizationId: null,
      isSuperAdmin: true,
    })

    expect(methods.every((method) => method.isActive === false)).toBe(true)
    expect(methods.every((method) => method.deletedAt instanceof Date)).toBe(true)
    expect(recoveryCodes.every((code) => code.isUsed === true)).toBe(true)
    expect(em.findOne).toHaveBeenCalledWith(MfaVerificationState, { userId: 'user-1', principalType: 'user', tenantId: 'tenant-1' })
    expect(em.remove).toHaveBeenCalledWith(verificationState)
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.mfa.reset',
      expect.objectContaining({ adminId: 'root-1', targetUserId: 'user-1' }),
      { tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  test('resetUserMfa rejects cross-organization non-superadmin within the same tenant', async () => {
    const { service, em, methods, recoveryCodes } = createContext()
    seedTwoMethodsAndCodes(methods, recoveryCodes)

    await expect(
      service.resetUserMfa('admin-3', 'user-1', 'investigation', {
        tenantId: 'tenant-1',
        organizationId: 'org-2',
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({
      name: 'MfaAdminServiceError',
      statusCode: 404,
    } satisfies Partial<MfaAdminServiceError>)

    expect(methods.every((method) => method.isActive === true)).toBe(true)
    expect(recoveryCodes.every((code) => code.isUsed === false)).toBe(true)
    expect(em.findOne).not.toHaveBeenCalledWith(MfaVerificationState, expect.anything())
    expect(em.remove).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('resetUserMfa deprecated no-scope call is treated as non-superadmin and rejects with 404', async () => {
    const { service, methods, recoveryCodes } = createContext()
    seedTwoMethodsAndCodes(methods, recoveryCodes)

    await expect(
      service.resetUserMfa('admin-1', 'user-1', 'security incident'),
    ).rejects.toMatchObject({
      name: 'MfaAdminServiceError',
      statusCode: 404,
      message: 'User not found',
    } satisfies Partial<MfaAdminServiceError>)

    expect(methods.every((method) => method.isActive === true)).toBe(true)
    expect(recoveryCodes.every((code) => code.isUsed === false)).toBe(true)
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('getUserMfaStatus returns status summary including compliance', async () => {
    const { service, methods, recoveryCodes, mfaEnforcementService } = createContext()
    methods.push({
      id: 'method-1',
      userId: 'user-1',
      type: 'totp',
      label: 'Phone',
      isActive: true,
      lastUsedAt: new Date('2026-03-01T10:00:00.000Z'),
      updatedAt: new Date(),
      deletedAt: null,
      createdAt: new Date(),
    })
    recoveryCodes.push(
      { userId: 'user-1', isUsed: false, usedAt: null },
      { userId: 'user-1', isUsed: false, usedAt: null },
    )
    mfaEnforcementService.checkUserCompliance.mockResolvedValueOnce({
      compliant: false,
      enforced: true,
      deadline: new Date('2026-03-20T00:00:00.000Z'),
    })

    const status = await service.getUserMfaStatus('user-1')

    expect(status.enrolled).toBe(true)
    expect(status.recoveryCodesRemaining).toBe(2)
    expect(status.compliant).toBe(false)
    expect(status.methods).toHaveLength(1)
    expect(status.methods[0].type).toBe('totp')
    expect(status.methods[0].label).toBe('Phone')
  })

  test('bulkComplianceCheck returns compliance data for all tenant users (same-tenant non-superadmin)', async () => {
    const { service, methods, users, mfaEnforcementService } = createContext()
    users.set('user-2', {
      id: 'user-2',
      tenantId: 'tenant-1',
      organizationId: 'org-2',
      email: 'two@example.com',
      deletedAt: null,
    })
    mockedFindWithDecryption.mockResolvedValue([
      {
        id: 'user-1',
        email: 'one@example.com',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        lastLoginAt: new Date('2026-03-08T09:15:00.000Z'),
      },
      {
        id: 'user-2',
        email: 'two@example.com',
        tenantId: 'tenant-1',
        organizationId: 'org-2',
      },
    ] as never)
    methods.push({
      id: 'method-1',
      userId: 'user-1',
      type: 'totp',
      label: null,
      isActive: true,
      lastUsedAt: null,
      updatedAt: new Date(),
      deletedAt: null,
      createdAt: new Date(),
    })
    mfaEnforcementService.checkUserCompliance.mockResolvedValueOnce({ compliant: true, enforced: true })
    mfaEnforcementService.checkUserCompliance.mockResolvedValueOnce({ compliant: false, enforced: true })

    const result = await service.bulkComplianceCheck('tenant-1', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      isSuperAdmin: false,
    })

    expect(mockedFindWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockedFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-1', deletedAt: null }),
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: null }),
    )
    expect(result).toEqual([
      {
        userId: 'user-1',
        email: 'one@example.com',
        enrolled: true,
        methodCount: 1,
        compliant: true,
        enforced: true,
        deadline: null,
        lastLoginAt: new Date('2026-03-08T09:15:00.000Z'),
      },
      {
        userId: 'user-2',
        email: 'two@example.com',
        enrolled: false,
        methodCount: 0,
        compliant: false,
        enforced: true,
        deadline: null,
      },
    ])
  })

  test('bulkComplianceCheck rejects cross-tenant non-superadmin with 404 and never decrypts', async () => {
    const { service, mfaEnforcementService } = createContext()

    await expect(
      service.bulkComplianceCheck('tenant-2', {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({
      name: 'MfaAdminServiceError',
      statusCode: 404,
      message: 'Tenant not found',
    } satisfies Partial<MfaAdminServiceError>)

    expect(mockedFindWithDecryption).not.toHaveBeenCalled()
    expect(mfaEnforcementService.checkUserCompliance).not.toHaveBeenCalled()
  })

  test('bulkComplianceCheck allows a superadmin to query any tenant', async () => {
    const { service, mfaEnforcementService } = createContext()
    mockedFindWithDecryption.mockResolvedValue([
      {
        id: 'user-x',
        email: 'x@example.com',
        tenantId: 'tenant-other',
        organizationId: null,
      },
    ] as never)
    mfaEnforcementService.checkUserCompliance.mockResolvedValueOnce({ compliant: true, enforced: false })

    const result = await service.bulkComplianceCheck('tenant-other', {
      tenantId: 'tenant-root',
      organizationId: null,
      isSuperAdmin: true,
    })

    expect(mockedFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-other', deletedAt: null }),
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-other', organizationId: null }),
    )
    expect(result).toHaveLength(1)
    expect(result[0].userId).toBe('user-x')
    expect(result[0].email).toBe('x@example.com')
  })

  test('bulkComplianceCheck limits an org-restricted admin to users of their organizations', async () => {
    const { service } = createContext()
    mockedFindWithDecryption.mockResolvedValue([] as never)

    await service.bulkComplianceCheck('tenant-1', {
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      isSuperAdmin: false,
      allowedOrganizationIds: ['org-1'],
    })

    expect(mockedFindWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ tenantId: 'tenant-1', organizationId: { $in: ['org-1'] } }),
      expect.anything(),
      expect.anything(),
    )
  })

  test('bulkComplianceCheck returns nothing for an admin with no organization access', async () => {
    const { service } = createContext()

    const result = await service.bulkComplianceCheck('tenant-1', {
      tenantId: 'tenant-1',
      isSuperAdmin: false,
      allowedOrganizationIds: [],
    })

    expect(result).toEqual([])
    expect(mockedFindWithDecryption).not.toHaveBeenCalled()
  })

  test('bulkComplianceCheck ignores an organization restriction for a superadmin', async () => {
    const { service } = createContext()
    mockedFindWithDecryption.mockResolvedValue([] as never)

    await service.bulkComplianceCheck('tenant-1', {
      tenantId: 'tenant-1',
      isSuperAdmin: true,
      allowedOrganizationIds: ['org-1'],
    })

    const where = mockedFindWithDecryption.mock.calls[0][2] as Record<string, unknown>
    expect(where).not.toHaveProperty('organizationId')
  })

  test('bulkComplianceCheck deprecated no-scope call is treated as non-superadmin and rejects with 404', async () => {
    const { service, mfaEnforcementService } = createContext()

    await expect(service.bulkComplianceCheck('tenant-1')).rejects.toMatchObject({
      name: 'MfaAdminServiceError',
      statusCode: 404,
      message: 'Tenant not found',
    } satisfies Partial<MfaAdminServiceError>)

    expect(mockedFindWithDecryption).not.toHaveBeenCalled()
    expect(mfaEnforcementService.checkUserCompliance).not.toHaveBeenCalled()
  })

  test('bulkComplianceCheck rejects scope without tenantId for non-superadmin with 404', async () => {
    const { service, mfaEnforcementService } = createContext()

    await expect(
      service.bulkComplianceCheck('tenant-1', {
        tenantId: null,
        organizationId: null,
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({
      name: 'MfaAdminServiceError',
      statusCode: 404,
      message: 'Tenant not found',
    } satisfies Partial<MfaAdminServiceError>)

    expect(mockedFindWithDecryption).not.toHaveBeenCalled()
    expect(mfaEnforcementService.checkUserCompliance).not.toHaveBeenCalled()
  })

  test('resetUserMfa requires a non-empty reason', async () => {
    const { service } = createContext()
    await expect(service.resetUserMfa('admin-1', 'user-1', '   ')).rejects.toMatchObject({
      name: 'MfaAdminServiceError',
      statusCode: 400,
      message: 'Reset reason is required',
    } satisfies Partial<MfaAdminServiceError>)
  })

  test('bulkComplianceCheck requires tenantId', async () => {
    const { service } = createContext()
    await expect(service.bulkComplianceCheck('')).rejects.toMatchObject({
      name: 'MfaAdminServiceError',
      statusCode: 400,
      message: 'Tenant ID is required',
    } satisfies Partial<MfaAdminServiceError>)
  })

  test('getUserMfaStatus rejects a foreign-tenant target for a non-superadmin actor with 404', async () => {
    const { service } = createContext()
    await expect(
      service.getUserMfaStatus('user-1', { tenantId: 'tenant-2', isSuperAdmin: false }),
    ).rejects.toMatchObject({
      name: 'MfaAdminServiceError',
      statusCode: 404,
      message: 'User not found',
    } satisfies Partial<MfaAdminServiceError>)
  })

  test('getUserMfaStatus allows a same-tenant target for a non-superadmin actor', async () => {
    const { service } = createContext()
    const status = await service.getUserMfaStatus('user-1', { tenantId: 'tenant-1', isSuperAdmin: false })
    expect(status.enrolled).toBe(false)
  })

  test('getUserMfaStatus allows a superadmin actor regardless of tenant', async () => {
    const { service } = createContext()
    const status = await service.getUserMfaStatus('user-1', { tenantId: 'tenant-2', isSuperAdmin: true })
    expect(status.enrolled).toBe(false)
  })

  test('resetUserMfa rejects a foreign-tenant target for a non-superadmin actor with 404', async () => {
    const { service } = createContext()
    await expect(
      service.resetUserMfa('admin-1', 'user-1', 'security incident', { tenantId: 'tenant-2', isSuperAdmin: false }),
    ).rejects.toMatchObject({
      name: 'MfaAdminServiceError',
      statusCode: 404,
      message: 'User not found',
    } satisfies Partial<MfaAdminServiceError>)
  })


  describe('resetPrincipalMfa', () => {
    const customerPrincipal = { type: 'customer_user' as const, id: 'shared-id' }

    function seedSharedIdFactors(methods: MockMethod[], recoveryCodes: MockRecoveryCode[]) {
      const base = { type: 'totp', isActive: true, updatedAt: new Date(), deletedAt: null, createdAt: new Date() }
      methods.push(
        { ...base, id: 'customer-method', principalType: 'customer_user', tenantId: 'tenant-1', userId: 'shared-id' },
        { ...base, id: 'user-method', principalType: 'user', tenantId: 'tenant-1', userId: 'shared-id' },
      )
      recoveryCodes.push(
        { principalType: 'customer_user', tenantId: 'tenant-1', userId: 'shared-id', isUsed: false },
        { principalType: 'user', tenantId: 'tenant-1', userId: 'shared-id', isUsed: false },
      )
    }

    test('deactivates only the customer principal factors and invalidates its open challenges', async () => {
      const { service, em, methods, recoveryCodes } = createContext()
      seedSharedIdFactors(methods, recoveryCodes)
      const readFactors = (_manager: EntityManager, entity: unknown, where: object) =>
        em.find(entity, { ...where })
      mockedFindWithDecryption.mockImplementationOnce(readFactors).mockImplementationOnce(readFactors)

      const result = await service.resetPrincipalMfa(customerPrincipal, {
        reason: ' lost device ',
        actorId: 'admin-1',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      })

      expect(result).toEqual({ methodCount: 1, recoveryCodesInvalidated: 1, challengesInvalidated: 2 })
      const principalFilter = { userId: 'shared-id', principalType: 'customer_user', tenantId: 'tenant-1' }
      const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
      expect(mockedFindWithDecryption).toHaveBeenCalledTimes(2)
      expect(mockedFindWithDecryption).toHaveBeenCalledWith(
        em, UserMfaMethod, { ...principalFilter, isActive: true, deletedAt: null }, undefined, scope,
      )
      expect(mockedFindWithDecryption).toHaveBeenCalledWith(
        em, MfaRecoveryCode, { ...principalFilter, isUsed: false }, undefined, scope,
      )
      expect(methods.find((method) => method.id === 'customer-method')?.isActive).toBe(false)
      expect(methods.find((method) => method.id === 'user-method')?.isActive).toBe(true)
      expect(recoveryCodes.find((code) => code.principalType === 'user')?.isUsed).toBe(false)
      expect(recoveryCodes.find((code) => code.principalType === 'customer_user')?.isUsed).toBe(true)
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          userId: 'shared-id',
          principalType: 'customer_user',
          tenantId: 'tenant-1',
          verifiedAt: null,
        }),
        { expiresAt: expect.any(Date) },
      )
      expect(em.nativeUpdate).toHaveBeenCalledWith(
        expect.anything(),
        {
          userId: 'shared-id',
          principalType: 'customer_user',
          tenantId: 'tenant-1',
        },
        expect.objectContaining({
          attempts: 0,
          lockedUntil: null,
          resetAt: expect.any(Date),
          updatedAt: expect.any(Date),
        }),
      )
      expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.reset', expect.objectContaining({
        adminId: 'admin-1',
        targetUserId: 'shared-id',
        principalType: 'customer_user',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        reason: 'lost device',
      }), scope)
    })

    test('rejects a blank reason without touching factors', async () => {
      const { service, em, methods, recoveryCodes } = createContext()
      seedSharedIdFactors(methods, recoveryCodes)

      await expect(service.resetPrincipalMfa(customerPrincipal, {
        reason: '  ',
        actorId: 'admin-1',
        tenantId: 'tenant-1',
      })).rejects.toMatchObject({ statusCode: 400 })
      expect(methods.every((method) => method.isActive)).toBe(true)
      expect(em.nativeUpdate).not.toHaveBeenCalled()
    })

    test('resetUserMfa leaves a customer principal sharing the id untouched and clears staff verification lockout', async () => {
      const { service, em, methods, recoveryCodes, verificationState } = createContext()
      seedSharedIdFactors(methods, recoveryCodes)
      for (const method of methods) method.userId = 'user-1'
      for (const code of recoveryCodes) code.userId = 'user-1'

      await service.resetUserMfa('admin-1', 'user-1', 'lost device', { tenantId: null, isSuperAdmin: true })

      expect(methods.find((method) => method.id === 'customer-method')?.isActive).toBe(true)
      expect(methods.find((method) => method.id === 'user-method')?.isActive).toBe(false)
      expect(em.execute).toHaveBeenCalledWith(
        'select pg_advisory_xact_lock(hashtextextended(?::text, 0))',
        ['security:mfa:tenant-1:user-1'],
      )
      expect(em.findOne).toHaveBeenCalledWith(MfaVerificationState, {
        userId: 'user-1',
        principalType: 'user',
        tenantId: 'tenant-1',
      })
      expect(em.remove).toHaveBeenCalledWith(verificationState)
      expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.mfa.reset', expect.objectContaining({
        principalType: 'user',
        methodCount: 1,
      }), { tenantId: 'tenant-1', organizationId: 'org-1' })
    })

    test('resetUserMfa enforces allowedOrganizationIds across matching, foreign, orgless, and unrestricted scopes', async () => {
      const { service, users } = createContext()
      users.set('user-orgless', {
        id: 'user-orgless',
        email: 'orgless@example.com',
        tenantId: 'tenant-1',
        organizationId: null,
        deletedAt: null,
      })

      await expect(service.resetUserMfa('admin-1', 'user-1', 'blocked', {
        tenantId: 'tenant-1',
        organizationId: null,
        isSuperAdmin: false,
        allowedOrganizationIds: ['org-2'],
      })).rejects.toMatchObject({ statusCode: 404 })

      await expect(service.resetUserMfa('admin-1', 'user-orgless', 'blocked', {
        tenantId: 'tenant-1',
        organizationId: null,
        isSuperAdmin: false,
        allowedOrganizationIds: ['org-1'],
      })).rejects.toMatchObject({ statusCode: 404 })

      await expect(service.resetUserMfa('admin-1', 'user-1', 'allowed restricted', {
        tenantId: 'tenant-1',
        organizationId: null,
        isSuperAdmin: false,
        allowedOrganizationIds: ['org-1'],
      })).resolves.toBeUndefined()

      await expect(service.resetUserMfa('admin-1', 'user-orgless', 'allowed unrestricted', {
        tenantId: 'tenant-1',
        organizationId: null,
        isSuperAdmin: false,
        allowedOrganizationIds: null,
      })).resolves.toBeUndefined()
    })
  })
})
