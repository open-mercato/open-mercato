import type { EntityManager } from '@mikro-orm/postgresql'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { findOneWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import {
  EnforcementAudience,
  EnforcementScope,
  MfaEnforcementPolicy,
  UserMfaMethod,
} from '../../data/entities'
import { emitSecurityEvent } from '../../events'
import { MfaEnforcementService, MfaEnforcementServiceError } from '../MfaEnforcementService'

jest.mock('../../events', () => ({
  emitSecurityEvent: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: jest.fn(),
}))

type PolicyRow = {
  id: string
  audience?: EnforcementAudience
  scope: EnforcementScope
  tenantId: string | null
  organizationId: string | null
  isEnforced: boolean
  allowedMethods: string[] | null
  enforcementDeadline: Date | null
  enforcedBy: string
  createdAt: Date
  updatedAt: Date
  deletedAt: Date | null
}

type UserRow = {
  id: string
  tenantId: string | null
  organizationId: string | null
  deletedAt: Date | null
}

type MethodRow = {
  id: string
  principalType?: string
  tenantId?: string
  userId: string
  type: string
  isActive: boolean
  deletedAt: Date | null
}

function matchesAudience(item: PolicyRow, audienceFilter: unknown): boolean {
  if (audienceFilter === undefined) return true
  const audience = item.audience ?? EnforcementAudience.BACKOFFICE
  if (typeof audienceFilter === 'object' && audienceFilter !== null) {
    const inFilter = (audienceFilter as { $in?: EnforcementAudience[] }).$in
    return Array.isArray(inFilter) ? inFilter.includes(audience) : true
  }
  return audience === audienceFilter
}

function matchesPolicyQuery(item: PolicyRow, query: Record<string, unknown>): boolean {
  return Object.entries(query).every(([field, value]) => {
    if (field === '$or') {
      return (value as Record<string, unknown>[]).some((branch) => matchesPolicyQuery(item, branch))
    }
    if (field === 'audience') {
      return matchesAudience(item, value)
    }
    if (value && typeof value === 'object' && '$in' in value && Array.isArray((value as { $in?: unknown[] }).$in)) {
      return (value as { $in: unknown[] }).$in.includes(item[field as keyof PolicyRow])
    }
    return value === undefined || item[field as keyof PolicyRow] === value
  })
}

function createContext() {
  const policies: PolicyRow[] = []
  const users: UserRow[] = []
  const methods: MethodRow[] = []

  const em = {
    execute: jest.fn(),
    create: jest.fn((entity: unknown, data: Record<string, unknown>) => {
      if (entity === MfaEnforcementPolicy) {
        return {
          id: `policy-${policies.length + 1}`,
          audience: (data.audience as EnforcementAudience | undefined) ?? EnforcementAudience.BACKOFFICE,
          scope: data.scope as EnforcementScope,
          tenantId: (data.tenantId as string | null | undefined) ?? null,
          organizationId: (data.organizationId as string | null | undefined) ?? null,
          isEnforced: Boolean(data.isEnforced),
          allowedMethods: (data.allowedMethods as string[] | null | undefined) ?? null,
          enforcementDeadline: (data.enforcementDeadline as Date | null | undefined) ?? null,
          enforcedBy: String(data.enforcedBy),
          createdAt: data.createdAt as Date,
          updatedAt: data.updatedAt as Date,
          deletedAt: null,
        }
      }
      throw new Error('Unexpected create entity')
    }),
    persist: jest.fn((row: PolicyRow) => {
      policies.push(row)
    }),
    flush: jest.fn().mockResolvedValue(undefined),
    findOne: jest.fn(async (entity: unknown, query: Record<string, unknown>) => {
      if (entity !== MfaEnforcementPolicy) return null
      if ('id' in query) {
        return (
          policies.find(
            (item) => item.id === query.id
              && item.deletedAt === (query.deletedAt as Date | null)
              && matchesAudience(item, query.audience),
          ) ?? null
        )
      }
      return (
        policies.find((item) => {
          if (!matchesAudience(item, query.audience)) return false
          if (item.scope !== query.scope) return false
          if (item.tenantId !== ((query.tenantId as string | null | undefined) ?? null)) return false
          if (item.organizationId !== ((query.organizationId as string | null | undefined) ?? null)) return false
          if (item.deletedAt !== ((query.deletedAt as Date | null | undefined) ?? null)) return false
          return true
        }) ?? null
      )
    }),
    find: jest.fn(async (entity: unknown, query: Record<string, unknown>) => {
      if (entity === User) {
        return users.filter((row) => {
          if (row.deletedAt !== ((query.deletedAt as Date | null | undefined) ?? null)) return false
          if (query.tenantId !== undefined && row.tenantId !== query.tenantId) return false
          if (query.organizationId !== undefined && row.organizationId !== query.organizationId) return false
          return true
        })
      }

      if (entity === UserMfaMethod) {
        return methods.filter((row) => {
          if (query.principalType !== undefined && (row.principalType ?? 'user') !== query.principalType) return false
          if (row.isActive !== query.isActive) return false
          if (row.deletedAt !== ((query.deletedAt as Date | null | undefined) ?? null)) return false

          if (typeof query.userId === 'string' && row.userId !== query.userId) return false
          if (typeof query.userId === 'object' && query.userId !== null) {
            const idFilter = query.userId as { $in?: string[] }
            if (idFilter.$in && !idFilter.$in.includes(row.userId)) return false
          }

          if (query.type) {
            const typeFilter = query.type as { $in?: string[] }
            if (typeFilter.$in && !typeFilter.$in.includes(row.type)) return false
          }
          return true
        })
      }

      if (entity === MfaEnforcementPolicy) {
        return policies.filter((row) => matchesPolicyQuery(row, query))
      }

      return []
    }),
    count: jest.fn(async (entity: unknown, query: Record<string, unknown>) => {
      if (entity !== UserMfaMethod) return 0
      return methods.filter((row) => {
        if (row.userId !== query.userId) return false
        if (query.principalType !== undefined && (row.principalType ?? 'user') !== query.principalType) return false
        if (query.tenantId !== undefined && row.tenantId !== query.tenantId) return false
        if (row.isActive !== query.isActive) return false
        if (row.deletedAt !== ((query.deletedAt as Date | null | undefined) ?? null)) return false
        if (query.type) {
          const typeFilter = query.type as { $in?: string[] }
          if (typeFilter.$in && !typeFilter.$in.includes(row.type)) return false
        }
        return true
      }).length
    }),
  }

  const service = new MfaEnforcementService(em as unknown as EntityManager)
  return { service, em, policies, users, methods }
}

const mockedFindOneWithDecryption = findOneWithDecryption as jest.MockedFunction<typeof findOneWithDecryption>
const findUserWithDecryption = jest.fn<Promise<User | null>, []>()
const mockedEmitSecurityEvent = emitSecurityEvent as jest.MockedFunction<typeof emitSecurityEvent>

describe('MfaEnforcementService', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    findUserWithDecryption.mockReset()
    mockedFindOneWithDecryption.mockImplementation((em, entity, where, options) =>
      entity === User ? findUserWithDecryption() : em.findOne(entity, where, options),
    )
  })

  test('isEnforced does not let an organisation exemption relax broader mandates', async () => {
    const { service, policies } = createContext()
    policies.push(
      {
        id: 'platform',
        scope: EnforcementScope.PLATFORM,
        tenantId: null,
        organizationId: null,
        isEnforced: true,
        allowedMethods: null,
        enforcementDeadline: null,
        enforcedBy: 'admin-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        id: 'tenant',
        scope: EnforcementScope.TENANT,
        tenantId: 'tenant-1',
        organizationId: null,
        isEnforced: true,
        allowedMethods: null,
        enforcementDeadline: null,
        enforcedBy: 'admin-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      },
      {
        id: 'org',
        scope: EnforcementScope.ORGANISATION,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isEnforced: false,
        allowedMethods: null,
        enforcementDeadline: null,
        enforcedBy: 'admin-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      },
    )

    const result = await service.isEnforced('tenant-1', 'org-1')

    expect(result.enforced).toBe(true)
    expect(result.policy?.id).toBe('tenant')
  })

  test('isEnforced still reports the most specific policy when nothing is enforced', async () => {
    const { service, policies } = createContext()
    const row = (id: string, scope: EnforcementScope, organizationId: string | null) => ({
      id,
      scope,
      tenantId: 'tenant-1',
      organizationId,
      isEnforced: false,
      allowedMethods: null,
      enforcementDeadline: null,
      enforcedBy: 'admin-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    })
    policies.push(row('tenant', EnforcementScope.TENANT, null), row('org', EnforcementScope.ORGANISATION, 'org-1'))

    await expect(service.isEnforced('tenant-1', 'org-1')).resolves.toMatchObject({ enforced: false, policy: { id: 'org' } })
  })

  test('effective policy narrows allowed methods and keeps the strictest deadline across scopes', async () => {
    const { service, policies } = createContext()
    const early = new Date('2026-01-01T00:00:00Z')
    const late = new Date('2027-01-01T00:00:00Z')
    const row = (
      id: string,
      scope: EnforcementScope,
      fields: Partial<PolicyRow>,
    ): PolicyRow => ({
      id,
      scope,
      tenantId: scope === EnforcementScope.PLATFORM ? null : 'tenant-1',
      organizationId: scope === EnforcementScope.ORGANISATION ? 'org-1' : null,
      isEnforced: true,
      allowedMethods: null,
      enforcementDeadline: null,
      enforcedBy: 'admin-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      ...fields,
    })
    policies.push(
      row('tenant', EnforcementScope.TENANT, { allowedMethods: ['totp', 'passkey'], enforcementDeadline: early }),
      row('org', EnforcementScope.ORGANISATION, { allowedMethods: ['passkey', 'otp_email'], enforcementDeadline: late }),
    )
    findUserWithDecryption.mockResolvedValue({ id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1' } as User)

    const effective = await service.getEffectivePolicyForUser('user-1')
    expect(effective).toMatchObject({ id: 'org', isEnforced: true, allowedMethods: ['passkey'], enforcementDeadline: early })
    expect(policies[1]).toMatchObject({ allowedMethods: ['passkey', 'otp_email'], enforcementDeadline: late })

    policies[1].allowedMethods = ['otp_email']
    await expect(service.getEffectivePolicyForUser('user-1')).resolves.toMatchObject({
      allowedMethods: ['totp', 'passkey'],
    })
  })

  test('createPolicy creates new row and emits created event (same-tenant non-superadmin)', async () => {
    const { service, policies } = createContext()

    const policy = await service.createPolicy(
      {
        scope: EnforcementScope.TENANT,
        tenantId: '00000000-0000-4000-8000-000000000001',
        isEnforced: true,
        allowedMethods: ['totp', 'passkey'],
      },
      'admin-1',
      {
        tenantId: '00000000-0000-4000-8000-000000000001',
        organizationId: null,
        isSuperAdmin: false,
      },
    )

    expect(policy.id).toBe('policy-1')
    expect(policies).toHaveLength(1)
    expect(policies[0].scope).toBe(EnforcementScope.TENANT)
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.enforcement.created',
      expect.objectContaining({ adminId: 'admin-1', policyId: 'policy-1' }),
    )
  })

  test('createPolicy updates existing scope policy and emits updated event (same-tenant non-superadmin)', async () => {
    const { service, policies } = createContext()
    policies.push({
      id: 'policy-1',
      scope: EnforcementScope.TENANT,
      tenantId: 'tenant-1',
      organizationId: null,
      isEnforced: true,
      allowedMethods: ['totp'],
      enforcementDeadline: null,
      enforcedBy: 'admin-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    })

    const result = await service.createPolicy(
      {
        scope: EnforcementScope.TENANT,
        tenantId: 'tenant-1',
        isEnforced: false,
        allowedMethods: ['passkey'],
      },
      'admin-2',
      { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false },
    )

    expect(result.id).toBe('policy-1')
    expect(result.isEnforced).toBe(false)
    expect(result.allowedMethods).toEqual(['passkey'])
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.enforcement.updated',
      expect.objectContaining({ adminId: 'admin-2', policyId: 'policy-1' }),
    )
  })

  test('createPolicy allows non-superadmin ORGANISATION scope when organizationId matches', async () => {
    const { service, policies } = createContext()

    const policy = await service.createPolicy(
      {
        scope: EnforcementScope.ORGANISATION,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isEnforced: true,
      },
      'admin-1',
      { tenantId: 'tenant-1', organizationId: 'org-1', isSuperAdmin: false },
    )

    expect(policy.id).toBe('policy-1')
    expect(policies).toHaveLength(1)
    expect(policies[0].scope).toBe(EnforcementScope.ORGANISATION)
    expect(policies[0].organizationId).toBe('org-1')
  })

  test('createPolicy rejects non-superadmin PLATFORM attempt with 403 and persists nothing', async () => {
    const { service, policies, em } = createContext()

    await expect(
      service.createPolicy(
        { scope: EnforcementScope.PLATFORM, isEnforced: false },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(policies).toHaveLength(0)
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('createPolicy rejects non-superadmin cross-tenant TENANT scope with 403 and persists nothing', async () => {
    const { service, policies, em } = createContext()

    await expect(
      service.createPolicy(
        {
          scope: EnforcementScope.TENANT,
          tenantId: 'tenant-2',
          isEnforced: true,
        },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(policies).toHaveLength(0)
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('createPolicy rejects non-superadmin ORGANISATION with mismatched organizationId with 403', async () => {
    const { service, policies, em } = createContext()

    await expect(
      service.createPolicy(
        {
          scope: EnforcementScope.ORGANISATION,
          tenantId: 'tenant-1',
          organizationId: 'org-2',
          isEnforced: true,
        },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: 'org-1', isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(policies).toHaveLength(0)
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('createPolicy rejects non-superadmin scope without tenantId with 403', async () => {
    const { service, policies, em } = createContext()

    await expect(
      service.createPolicy(
        {
          scope: EnforcementScope.TENANT,
          tenantId: 'tenant-1',
          isEnforced: true,
        },
        'admin-1',
        { tenantId: null, organizationId: null, isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(policies).toHaveLength(0)
    expect(em.persist).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('createPolicy allows superadmin to create PLATFORM scope', async () => {
    const { service, policies } = createContext()

    const policy = await service.createPolicy(
      { scope: EnforcementScope.PLATFORM, isEnforced: false },
      'root-1',
      { tenantId: null, organizationId: null, isSuperAdmin: true },
    )

    expect(policy.id).toBe('policy-1')
    expect(policies).toHaveLength(1)
    expect(policies[0].scope).toBe(EnforcementScope.PLATFORM)
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.enforcement.created',
      expect.objectContaining({ adminId: 'root-1', policyId: 'policy-1' }),
    )
  })

  test('createPolicy allows superadmin to create policy for any tenant', async () => {
    const { service, policies } = createContext()

    const policy = await service.createPolicy(
      {
        scope: EnforcementScope.TENANT,
        tenantId: 'tenant-2',
        isEnforced: true,
      },
      'root-1',
      { tenantId: 'tenant-root', organizationId: null, isSuperAdmin: true },
    )

    expect(policy.id).toBe('policy-1')
    expect(policies).toHaveLength(1)
    expect(policies[0].tenantId).toBe('tenant-2')
  })

  test('createPolicy deprecated no-scope overload rejects with 403 and persists nothing', async () => {
    const { service, policies, em } = createContext()

    await expect(
      service.createPolicy(
        {
          scope: EnforcementScope.TENANT,
          tenantId: 'tenant-1',
          isEnforced: true,
        },
        'admin-1',
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(policies).toHaveLength(0)
    expect(em.persist).not.toHaveBeenCalled()
    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  function seedTenantPolicy(
    policies: PolicyRow[],
    overrides: Partial<PolicyRow> = {},
  ): PolicyRow {
    const row: PolicyRow = {
      id: 'policy-1',
      scope: EnforcementScope.TENANT,
      tenantId: 'tenant-1',
      organizationId: null,
      isEnforced: true,
      allowedMethods: ['totp'],
      enforcementDeadline: null,
      enforcedBy: 'admin-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
      ...overrides,
    }
    policies.push(row)
    return row
  }

  function snapshotPolicy(row: PolicyRow): Omit<PolicyRow, 'createdAt' | 'updatedAt'> {
    const { createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = row
    return { ...rest }
  }

  test('updatePolicy updates own-tenant TENANT policy and emits updated event (same-tenant non-superadmin)', async () => {
    const { service, policies } = createContext()
    const seeded = seedTenantPolicy(policies)

    const result = await service.updatePolicy(
      seeded.id,
      { isEnforced: false, allowedMethods: ['passkey'] },
      'admin-2',
      { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false },
    )

    expect(result.id).toBe(seeded.id)
    expect(result.isEnforced).toBe(false)
    expect(result.allowedMethods).toEqual(['passkey'])
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.enforcement.updated',
      expect.objectContaining({ adminId: 'admin-2', policyId: seeded.id }),
    )
  })

  test('updatePolicy rejects non-superadmin updating cross-tenant policy with 403 and persists nothing', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies, { tenantId: 'tenant-2' })
    const before = snapshotPolicy(seeded)

    await expect(
      service.updatePolicy(
        seeded.id,
        { isEnforced: false },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('updatePolicy rejects non-superadmin escalation to PLATFORM with 403 and persists nothing', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies)
    const before = snapshotPolicy(seeded)

    await expect(
      service.updatePolicy(
        seeded.id,
        { scope: EnforcementScope.PLATFORM },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('updatePolicy rejects non-superadmin reassigning tenantId with 403', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies)
    const before = snapshotPolicy(seeded)

    await expect(
      service.updatePolicy(
        seeded.id,
        { tenantId: 'tenant-2' },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('updatePolicy rejects non-superadmin updating ORGANISATION policy for different org with 403', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies, {
      scope: EnforcementScope.ORGANISATION,
      organizationId: 'org-2',
    })
    const before = snapshotPolicy(seeded)

    await expect(
      service.updatePolicy(
        seeded.id,
        { isEnforced: false },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: 'org-1', isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('updatePolicy rejects non-superadmin attempting to move ORGANISATION policy to a different org with 403', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies, {
      scope: EnforcementScope.ORGANISATION,
      organizationId: 'org-1',
    })
    const before = snapshotPolicy(seeded)

    await expect(
      service.updatePolicy(
        seeded.id,
        { organizationId: 'org-2' },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: 'org-1', isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('updatePolicy rejects non-superadmin updating PLATFORM-scoped policy with 403', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies, {
      scope: EnforcementScope.PLATFORM,
      tenantId: null,
      organizationId: null,
    })
    const before = snapshotPolicy(seeded)

    await expect(
      service.updatePolicy(
        seeded.id,
        { isEnforced: false },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('updatePolicy allows superadmin to update any tenant policy', async () => {
    const { service, policies } = createContext()
    const seeded = seedTenantPolicy(policies, { tenantId: 'tenant-2' })

    const result = await service.updatePolicy(
      seeded.id,
      { isEnforced: false },
      'root-1',
      { tenantId: 'tenant-root', organizationId: null, isSuperAdmin: true },
    )

    expect(result.isEnforced).toBe(false)
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.enforcement.updated',
      expect.objectContaining({ adminId: 'root-1', policyId: seeded.id }),
    )
  })

  test('updatePolicy allows superadmin to promote TENANT to PLATFORM', async () => {
    const { service, policies } = createContext()
    const seeded = seedTenantPolicy(policies)

    const result = await service.updatePolicy(
      seeded.id,
      { scope: EnforcementScope.PLATFORM, tenantId: null },
      'root-1',
      { tenantId: null, organizationId: null, isSuperAdmin: true },
    )

    expect(result.scope).toBe(EnforcementScope.PLATFORM)
    expect(result.tenantId).toBeNull()
    expect(mockedEmitSecurityEvent).toHaveBeenCalledWith(
      'security.enforcement.updated',
      expect.objectContaining({ adminId: 'root-1', policyId: seeded.id }),
    )
  })

  test('updatePolicy deprecated no-scope overload rejects with 403 and persists nothing', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies)
    const before = snapshotPolicy(seeded)

    await expect(
      service.updatePolicy(seeded.id, { isEnforced: false }, 'admin-1'),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('updatePolicy rejects non-superadmin scope without tenantId with 403', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies)
    const before = snapshotPolicy(seeded)

    await expect(
      service.updatePolicy(
        seeded.id,
        { isEnforced: false },
        'admin-1',
        { tenantId: null, organizationId: null, isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('deletePolicy soft-deletes own-tenant TENANT policy (same-tenant non-superadmin)', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies)

    await service.deletePolicy(seeded.id, {
      tenantId: 'tenant-1',
      organizationId: null,
      isSuperAdmin: false,
    })

    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(policies[0].deletedAt).toBeInstanceOf(Date)
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
  })

  test('deletePolicy rejects non-superadmin deleting cross-tenant policy with 403 and persists nothing', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies, { tenantId: 'tenant-2' })
    const before = snapshotPolicy(seeded)

    await expect(
      service.deletePolicy(seeded.id, {
        tenantId: 'tenant-1',
        organizationId: null,
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('deletePolicy rejects non-superadmin deleting PLATFORM-scope policy with 403 and persists nothing', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies, {
      scope: EnforcementScope.PLATFORM,
      tenantId: null,
      organizationId: null,
    })
    const before = snapshotPolicy(seeded)

    await expect(
      service.deletePolicy(seeded.id, {
        tenantId: 'tenant-1',
        organizationId: null,
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('deletePolicy rejects non-superadmin deleting ORGANISATION policy for different org with 403', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies, {
      scope: EnforcementScope.ORGANISATION,
      tenantId: 'tenant-1',
      organizationId: 'org-2',
    })
    const before = snapshotPolicy(seeded)

    await expect(
      service.deletePolicy(seeded.id, {
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('deletePolicy allows superadmin to delete any tenant policy', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies, { tenantId: 'tenant-2' })

    await service.deletePolicy(seeded.id, {
      tenantId: 'tenant-root',
      organizationId: null,
      isSuperAdmin: true,
    })

    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(policies[0].deletedAt).toBeInstanceOf(Date)
  })

  test('deletePolicy allows superadmin to delete PLATFORM policy', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies, {
      scope: EnforcementScope.PLATFORM,
      tenantId: null,
      organizationId: null,
    })

    await service.deletePolicy(seeded.id, {
      tenantId: null,
      organizationId: null,
      isSuperAdmin: true,
    })

    expect(em.flush).toHaveBeenCalledTimes(1)
    expect(policies[0].deletedAt).toBeInstanceOf(Date)
    expect(seeded.id).toBe(policies[0].id)
  })

  test('deletePolicy deprecated no-scope overload rejects with 403 and persists nothing', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies)
    const before = snapshotPolicy(seeded)

    await expect(service.deletePolicy(seeded.id)).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(mockedEmitSecurityEvent).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('deletePolicy rejects non-superadmin scope without tenantId with 403', async () => {
    const { service, policies, em } = createContext()
    const seeded = seedTenantPolicy(policies)
    const before = snapshotPolicy(seeded)

    await expect(
      service.deletePolicy(seeded.id, {
        tenantId: null,
        organizationId: null,
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 403,
      message: 'Insufficient scope for enforcement policy',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
    expect(snapshotPolicy(policies[0])).toEqual(before)
  })

  test('deletePolicy returns 404 when policy not found', async () => {
    const { service, em } = createContext()

    await expect(
      service.deletePolicy('missing-policy-id', {
        tenantId: 'tenant-1',
        organizationId: null,
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({
      name: 'MfaEnforcementServiceError',
      statusCode: 404,
      message: 'Enforcement policy not found',
    } satisfies Partial<MfaEnforcementServiceError>)

    expect(em.flush).not.toHaveBeenCalled()
  })

  test('getComplianceReport returns overdue unenrolled users after deadline', async () => {
    const { service, policies, users, methods } = createContext()
    policies.push({
      id: 'policy-1',
      scope: EnforcementScope.TENANT,
      tenantId: 'tenant-1',
      organizationId: null,
      isEnforced: true,
      allowedMethods: ['totp'],
      enforcementDeadline: new Date(Date.now() - 60_000),
      enforcedBy: 'admin-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    })
    users.push(
      { id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
      { id: 'user-2', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null },
    )
    methods.push({
      id: 'method-1',
      userId: 'user-1',
      type: 'totp',
      isActive: true,
      deletedAt: null,
    })

    const report = await service.getComplianceReport(EnforcementScope.TENANT, 'tenant-1')

    expect(report).toEqual({
      total: 2,
      enrolled: 1,
      pending: 0,
      overdue: 1,
    })
  })

  test('getComplianceReport rejects platform scope for a non-superadmin without querying users', async () => {
    const { service, em } = createContext()

    await expect(
      service.getComplianceReport(EnforcementScope.PLATFORM, undefined, {
        tenantId: 'tenant-1',
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({ statusCode: 403 })

    expect(em.find).not.toHaveBeenCalledWith(User, expect.anything())
  })

  test('getComplianceReport rejects a foreign tenant for a non-superadmin without querying users', async () => {
    const { service, em } = createContext()

    await expect(
      service.getComplianceReport(EnforcementScope.TENANT, 'tenant-2', {
        tenantId: 'tenant-1',
        isSuperAdmin: false,
      }),
    ).rejects.toMatchObject({ statusCode: 403 })

    expect(em.find).not.toHaveBeenCalledWith(User, expect.anything())
  })

  test('getComplianceReport allows a superadmin to query platform scope', async () => {
    const { service, users } = createContext()
    users.push({ id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null })

    const report = await service.getComplianceReport(EnforcementScope.PLATFORM, undefined, {
      tenantId: 'tenant-9',
      isSuperAdmin: true,
    })

    expect(report.total).toBe(1)
  })

  test('listPolicies constrains a non-superadmin to its own tenant', async () => {
    const { service, em } = createContext()

    await service.listPolicies(undefined, { tenantId: 'tenant-1', isSuperAdmin: false })

    expect(em.find).toHaveBeenCalledWith(
      MfaEnforcementPolicy,
      expect.objectContaining({ tenantId: 'tenant-1' }),
      expect.anything(),
    )
  })

  test('listPolicies does not constrain a superadmin', async () => {
    const { service, em } = createContext()

    await service.listPolicies(undefined, { tenantId: 'tenant-1', isSuperAdmin: true })

    const call = em.find.mock.calls.find((entry) => entry[0] === MfaEnforcementPolicy)
    expect(call?.[1]).not.toHaveProperty('tenantId')
  })

  test('listPolicies restricts a non-superadmin with allowedOrganizationIds to allowed orgs plus tenant-wide rows', async () => {
    const { service, policies } = createContext()
    const now = new Date()
    policies.push(
      {
        id: 'tenant-wide',
        audience: EnforcementAudience.BACKOFFICE,
        scope: EnforcementScope.TENANT,
        tenantId: 'tenant-1',
        organizationId: null,
        isEnforced: true,
        allowedMethods: null,
        enforcementDeadline: null,
        enforcedBy: 'admin-1',
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
      {
        id: 'org-1-policy',
        audience: EnforcementAudience.BACKOFFICE,
        scope: EnforcementScope.ORGANISATION,
        tenantId: 'tenant-1',
        organizationId: 'org-1',
        isEnforced: true,
        allowedMethods: null,
        enforcementDeadline: null,
        enforcedBy: 'admin-1',
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
      {
        id: 'org-2-policy',
        audience: EnforcementAudience.BACKOFFICE,
        scope: EnforcementScope.ORGANISATION,
        tenantId: 'tenant-1',
        organizationId: 'org-2',
        isEnforced: true,
        allowedMethods: null,
        enforcementDeadline: null,
        enforcedBy: 'admin-1',
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
      {
        id: 'other-tenant-policy',
        audience: EnforcementAudience.BACKOFFICE,
        scope: EnforcementScope.TENANT,
        tenantId: 'tenant-2',
        organizationId: null,
        isEnforced: true,
        allowedMethods: null,
        enforcementDeadline: null,
        enforcedBy: 'admin-2',
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    )

    const restricted = await service.listPolicies(undefined, {
      tenantId: 'tenant-1',
      isSuperAdmin: false,
      allowedOrganizationIds: ['org-1'],
    })
    expect(restricted.map((row) => row.id)).toEqual(['tenant-wide', 'org-1-policy'])

    const emptyAllowed = await service.listPolicies(undefined, {
      tenantId: 'tenant-1',
      isSuperAdmin: false,
      allowedOrganizationIds: [],
    })
    expect(emptyAllowed.map((row) => row.id)).toEqual(['tenant-wide'])

    const unrestricted = await service.listPolicies(undefined, {
      tenantId: 'tenant-1',
      isSuperAdmin: false,
      allowedOrganizationIds: null,
    })
    expect(unrestricted.map((row) => row.id)).toEqual(['tenant-wide', 'org-1-policy', 'org-2-policy'])

    const tenantless = await service.listPolicies(undefined, {
      tenantId: null,
      isSuperAdmin: false,
      allowedOrganizationIds: ['org-1'],
    })
    expect(tenantless).toEqual([])
  })

  test('listPolicies applies organization restrictions independently per audience', async () => {
    const { service, policies } = createContext()
    const now = new Date()
    const makeRow = (id: string, audience: EnforcementAudience, organizationId: string | null) => ({
      id,
      audience,
      scope: organizationId ? EnforcementScope.ORGANISATION : EnforcementScope.TENANT,
      tenantId: 'tenant-1',
      organizationId,
      isEnforced: true,
      allowedMethods: null,
      enforcementDeadline: null,
      enforcedBy: 'admin-1',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    })
    policies.push(
      makeRow('backoffice-tenant', EnforcementAudience.BACKOFFICE, null),
      makeRow('backoffice-org-1', EnforcementAudience.BACKOFFICE, 'org-1'),
      makeRow('backoffice-org-2', EnforcementAudience.BACKOFFICE, 'org-2'),
      makeRow('portal-tenant', EnforcementAudience.PORTAL, null),
      makeRow('portal-org-1', EnforcementAudience.PORTAL, 'org-1'),
      makeRow('portal-org-2', EnforcementAudience.PORTAL, 'org-2'),
      makeRow('portal-org-3', EnforcementAudience.PORTAL, 'org-3'),
    )

    const mixedAudiences = await service.listPolicies(undefined, {
      tenantId: 'tenant-1',
      isSuperAdmin: false,
      allowedOrganizationIdsByAudience: {
        [EnforcementAudience.BACKOFFICE]: ['org-1'],
        [EnforcementAudience.PORTAL]: ['org-1', 'org-2'],
      },
    })
    expect(mixedAudiences.map((row) => row.id)).toEqual([
      'backoffice-tenant',
      'backoffice-org-1',
      'portal-tenant',
      'portal-org-1',
      'portal-org-2',
    ])

    const portalUnrestricted = await service.listPolicies(undefined, {
      tenantId: 'tenant-1',
      isSuperAdmin: false,
      allowedOrganizationIdsByAudience: {
        [EnforcementAudience.BACKOFFICE]: ['org-1'],
        [EnforcementAudience.PORTAL]: null,
      },
    })
    expect(portalUnrestricted.map((row) => row.id)).toEqual([
      'backoffice-tenant',
      'backoffice-org-1',
      'portal-tenant',
      'portal-org-1',
      'portal-org-2',
      'portal-org-3',
    ])

    const filteredPortal = await service.listPolicies(
      { audience: EnforcementAudience.PORTAL },
      {
        tenantId: 'tenant-1',
        isSuperAdmin: false,
        allowedOrganizationIdsByAudience: {
          [EnforcementAudience.PORTAL]: ['org-1'],
        },
      },
    )
    expect(filteredPortal.map((row) => row.id)).toEqual(['portal-tenant', 'portal-org-1'])

    const omittedAudienceFailsClosed = await service.listPolicies(undefined, {
      tenantId: 'tenant-1',
      isSuperAdmin: false,
      allowedOrganizationIdsByAudience: {
        [EnforcementAudience.PORTAL]: ['org-1'],
      },
    })
    expect(omittedAudienceFailsClosed.map((row) => row.id)).toEqual([
      'backoffice-tenant',
      'portal-tenant',
      'portal-org-1',
    ])
  })

  test('createPolicy rejects a foreign tenant scope for a non-superadmin', async () => {
    const { service, policies } = createContext()

    await expect(
      service.createPolicy(
        { scope: EnforcementScope.TENANT, tenantId: 'tenant-2', isEnforced: true },
        'admin-1',
        { tenantId: 'tenant-1', isSuperAdmin: false },
      ),
    ).rejects.toMatchObject({ statusCode: 403 })

    expect(policies).toHaveLength(0)
  })

  test('deletePolicy rejects when the actor does not own the policy scope', async () => {
    const { service, policies } = createContext()
    policies.push({
      id: 'policy-1',
      scope: EnforcementScope.TENANT,
      tenantId: 'tenant-2',
      organizationId: null,
      isEnforced: true,
      allowedMethods: null,
      enforcementDeadline: null,
      enforcedBy: 'admin-1',
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    })

    await expect(
      service.deletePolicy('policy-1', { tenantId: 'tenant-1', isSuperAdmin: false }),
    ).rejects.toMatchObject({ statusCode: 403 })

    expect(policies[0].deletedAt).toBeNull()
  })

  test('getComplianceReport allows a non-superadmin to query its own tenant', async () => {
    const { service, users } = createContext()
    users.push({ id: 'user-1', tenantId: 'tenant-1', organizationId: 'org-1', deletedAt: null })

    const report = await service.getComplianceReport(EnforcementScope.TENANT, 'tenant-1', {
      tenantId: 'tenant-1',
      isSuperAdmin: false,
    })

    expect(report.total).toBe(1)
  })

  test('a tenantless account has no enrollment policy and missing accounts remain errors', async () => {
    const { service } = createContext()
    findUserWithDecryption.mockResolvedValueOnce({ id: 'platform-staff', tenantId: null } as User)
    findUserWithDecryption.mockResolvedValueOnce(null)

    await expect(service.getEffectivePolicyForUser('platform-staff')).resolves.toBeNull()
    await expect(service.getEffectivePolicyForUser('missing-user')).rejects.toMatchObject({ statusCode: 404 })
  })

  test('checkUserCompliance returns the stored enforcement decision in one statement', async () => {
    const { service, em } = createContext()
    const deadline = new Date('2026-11-15T00:00:00Z')
    em.execute.mockResolvedValueOnce([{
      policies: [{ scope: EnforcementScope.TENANT, isEnforced: true, allowedMethods: null, deadlineMs: deadline.getTime() }],
      method_types: [],
    }])

    await expect(service.checkUserCompliance('user-1')).resolves.toEqual({ compliant: false, enforced: true, deadline })
    expect(em.execute).toHaveBeenCalledTimes(1)
    expect(mockedFindOneWithDecryption).not.toHaveBeenCalled()
  })

  describe('audience isolation', () => {
    function policyRow(overrides: Partial<PolicyRow> & Pick<PolicyRow, 'id' | 'scope'>): PolicyRow {
      return {
        tenantId: null,
        organizationId: null,
        isEnforced: true,
        allowedMethods: null,
        enforcementDeadline: null,
        enforcedBy: 'admin-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        ...overrides,
      }
    }

    test('resolveEffectivePolicy ignores portal policies for the backoffice audience and vice versa', async () => {
      const { service, em, policies } = createContext()
      policies.push(
        policyRow({ id: 'portal-tenant', audience: EnforcementAudience.PORTAL, scope: EnforcementScope.TENANT, tenantId: 'tenant-1' }),
        policyRow({ id: 'backoffice-platform', audience: EnforcementAudience.BACKOFFICE, scope: EnforcementScope.PLATFORM }),
      )

      await expect(service.resolveEffectivePolicy('tenant-1', 'org-1')).resolves.toMatchObject({ id: 'backoffice-platform' })
      await expect(service.resolveEffectivePolicy('tenant-1', 'org-1', EnforcementAudience.BACKOFFICE))
        .resolves.toMatchObject({ id: 'backoffice-platform' })
      await expect(service.resolveEffectivePolicy('tenant-1', 'org-1', EnforcementAudience.PORTAL))
        .resolves.toMatchObject({ id: 'portal-tenant' })
      expect(mockedFindOneWithDecryption).toHaveBeenCalledWith(
        em,
        MfaEnforcementPolicy,
        {
          audience: EnforcementAudience.PORTAL,
          scope: EnforcementScope.ORGANISATION,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          deletedAt: null,
        },
        { orderBy: { updatedAt: 'desc' } },
        { tenantId: 'tenant-1', organizationId: 'org-1' },
      )
      await expect(service.isEnforced('tenant-2')).resolves.toMatchObject({ enforced: true, policy: { id: 'backoffice-platform' } })
    })

    test('portal resolution returns null when only backoffice policies exist', async () => {
      const { service, policies } = createContext()
      policies.push(policyRow({ id: 'backoffice-tenant', scope: EnforcementScope.TENANT, tenantId: 'tenant-1' }))

      await expect(service.resolveEffectivePolicy('tenant-1', null, EnforcementAudience.PORTAL)).resolves.toBeNull()
    })

    test('a disabled portal tenant policy cannot cancel platform enforcement', async () => {
      const { service, policies } = createContext()
      policies.push(
        policyRow({ id: 'portal-platform', audience: EnforcementAudience.PORTAL, scope: EnforcementScope.PLATFORM, isEnforced: true }),
        policyRow({
          id: 'portal-tenant',
          audience: EnforcementAudience.PORTAL,
          scope: EnforcementScope.TENANT,
          tenantId: 'tenant-1',
          isEnforced: false,
        }),
      )

      await expect(service.resolveEffectivePolicy('tenant-1', 'org-1', EnforcementAudience.PORTAL))
        .resolves.toMatchObject({ id: 'portal-platform', isEnforced: true })
      await expect(service.isEnforced('tenant-1', 'org-1', EnforcementAudience.PORTAL))
        .resolves.toMatchObject({ enforced: true, policy: { id: 'portal-platform' } })
    })

    test('a disabled portal organisation policy cannot cancel tenant enforcement', async () => {
      const { service, policies } = createContext()
      policies.push(
        policyRow({
          id: 'portal-tenant',
          audience: EnforcementAudience.PORTAL,
          scope: EnforcementScope.TENANT,
          tenantId: 'tenant-1',
          isEnforced: true,
        }),
        policyRow({
          id: 'portal-org',
          audience: EnforcementAudience.PORTAL,
          scope: EnforcementScope.ORGANISATION,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          isEnforced: false,
        }),
      )

      await expect(service.resolveEffectivePolicy('tenant-1', 'org-1', EnforcementAudience.PORTAL))
        .resolves.toMatchObject({ id: 'portal-tenant', isEnforced: true })
    })

    test('portal resolution still reports the most specific policy when nothing is enforced', async () => {
      const { service, policies } = createContext()
      policies.push(
        policyRow({
          id: 'portal-tenant',
          audience: EnforcementAudience.PORTAL,
          scope: EnforcementScope.TENANT,
          tenantId: 'tenant-1',
          isEnforced: false,
        }),
        policyRow({
          id: 'portal-org',
          audience: EnforcementAudience.PORTAL,
          scope: EnforcementScope.ORGANISATION,
          tenantId: 'tenant-1',
          organizationId: 'org-1',
          isEnforced: false,
        }),
      )

      await expect(service.resolveEffectivePolicy('tenant-1', 'org-1', EnforcementAudience.PORTAL))
        .resolves.toMatchObject({ id: 'portal-org', isEnforced: false })
    })

    test('getEffectivePolicyForUser never sees a portal policy', async () => {
      const { service, policies } = createContext()
      policies.push(policyRow({ id: 'portal-tenant', audience: EnforcementAudience.PORTAL, scope: EnforcementScope.TENANT, tenantId: 'tenant-1' }))
      findUserWithDecryption.mockResolvedValueOnce({ id: 'user-1', tenantId: 'tenant-1', organizationId: null } as User)

      await expect(service.getEffectivePolicyForUser('user-1')).resolves.toBeNull()
    })

    test('createPolicy uniqueness is per audience and defaults new rows to backoffice', async () => {
      const { service, policies } = createContext()
      policies.push(policyRow({ id: 'portal-tenant', audience: EnforcementAudience.PORTAL, scope: EnforcementScope.TENANT, tenantId: 'tenant-1' }))

      const created = await service.createPolicy(
        { scope: EnforcementScope.TENANT, tenantId: 'tenant-1', isEnforced: true },
        'admin-1',
        { tenantId: 'tenant-1', isSuperAdmin: false },
      )

      expect(created.id).not.toBe('portal-tenant')
      expect(created.audience).toBe(EnforcementAudience.BACKOFFICE)
      expect(policies).toHaveLength(2)
      expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.enforcement.created', expect.objectContaining({
        audience: EnforcementAudience.BACKOFFICE,
      }))
    })

    test('listPolicies spans every audience unless filtered', async () => {
      const { service, em } = createContext()

      await service.listPolicies(undefined, { tenantId: 'tenant-1', isSuperAdmin: true })
      await service.listPolicies({ audience: EnforcementAudience.PORTAL }, { tenantId: 'tenant-1', isSuperAdmin: true })

      const policyCalls = em.find.mock.calls.filter((entry) => entry[0] === MfaEnforcementPolicy)
      expect(policyCalls[0]?.[1]).toMatchObject({
        audience: { $in: [EnforcementAudience.BACKOFFICE, EnforcementAudience.PORTAL] },
      })
      expect(policyCalls[1]?.[1]).toMatchObject({ audience: EnforcementAudience.PORTAL })
    })

    test('by-id lookups find policies of both audiences and honour an explicit audience', async () => {
      const { service, policies } = createContext()
      policies.push(policyRow({ id: 'portal-tenant', audience: EnforcementAudience.PORTAL, scope: EnforcementScope.TENANT, tenantId: 'tenant-1' }))

      await expect(service.getPolicyById('portal-tenant')).resolves.toMatchObject({ id: 'portal-tenant' })
      await expect(service.getPolicyById('portal-tenant', EnforcementAudience.PORTAL)).resolves.toMatchObject({ id: 'portal-tenant' })
      await expect(service.getPolicyById('portal-tenant', EnforcementAudience.BACKOFFICE)).resolves.toBeNull()
    })

    test('deletePolicy soft-deletes a portal policy within the actor tenant', async () => {
      const { service, policies } = createContext()
      policies.push(policyRow({ id: 'portal-tenant', audience: EnforcementAudience.PORTAL, scope: EnforcementScope.TENANT, tenantId: 'tenant-1' }))

      await service.deletePolicy('portal-tenant', { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false })

      expect(policies[0].deletedAt).toBeInstanceOf(Date)
    })

    test('deletePolicy keeps rejecting a foreign-tenant portal policy', async () => {
      const { service, policies } = createContext()
      policies.push(policyRow({ id: 'portal-tenant', audience: EnforcementAudience.PORTAL, scope: EnforcementScope.TENANT, tenantId: 'tenant-2' }))

      await expect(
        service.deletePolicy('portal-tenant', { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false }),
      ).rejects.toMatchObject({ statusCode: 403 })
      expect(policies[0].deletedAt).toBeNull()
    })

    test('updatePolicy updates a portal policy and keeps it on the portal audience', async () => {
      const { service, policies } = createContext()
      policies.push(policyRow({ id: 'portal-tenant', audience: EnforcementAudience.PORTAL, scope: EnforcementScope.TENANT, tenantId: 'tenant-1' }))

      const updated = await service.updatePolicy(
        'portal-tenant',
        { isEnforced: false },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false },
      )

      expect(updated.isEnforced).toBe(false)
      expect(updated.audience).toBe(EnforcementAudience.PORTAL)
      expect(mockedEmitSecurityEvent).toHaveBeenCalledWith('security.enforcement.updated', expect.objectContaining({
        policyId: 'portal-tenant',
        audience: EnforcementAudience.PORTAL,
      }))
    })

    test('updatePolicy rejects changing the audience of an existing policy', async () => {
      const { service, policies, em } = createContext()
      policies.push(policyRow({ id: 'backoffice-tenant', scope: EnforcementScope.TENANT, tenantId: 'tenant-1' }))

      await expect(
        service.updatePolicy(
          'backoffice-tenant',
          { audience: EnforcementAudience.PORTAL },
          'admin-1',
          { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: true },
        ),
      ).rejects.toMatchObject({ statusCode: 400 })
      expect(em.flush).not.toHaveBeenCalled()
    })

    test('updatePolicy checks scope uniqueness within the policy audience only', async () => {
      const { service, policies } = createContext()
      policies.push(
        policyRow({ id: 'portal-tenant', audience: EnforcementAudience.PORTAL, scope: EnforcementScope.TENANT, tenantId: 'tenant-1' }),
        policyRow({ id: 'backoffice-org', scope: EnforcementScope.ORGANISATION, tenantId: 'tenant-1', organizationId: 'org-1' }),
      )

      const updated = await service.updatePolicy(
        'portal-tenant',
        { scope: EnforcementScope.ORGANISATION, tenantId: 'tenant-1', organizationId: 'org-1' },
        'admin-1',
        { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false },
      )

      expect(updated.scope).toBe(EnforcementScope.ORGANISATION)
    })

    test('getPortalComplianceReport counts customer users enrolled with an allowed customer method', async () => {
      const { service, policies, methods } = createContext()
      policies.push(policyRow({
        id: 'portal-tenant',
        audience: EnforcementAudience.PORTAL,
        scope: EnforcementScope.TENANT,
        tenantId: 'tenant-1',
        allowedMethods: ['totp'],
        enforcementDeadline: new Date(Date.now() + 86_400_000),
      }))
      methods.push(
        { id: 'm-1', principalType: 'customer_user', userId: 'customer-1', type: 'totp', isActive: true, deletedAt: null },
        { id: 'm-2', principalType: 'customer_user', userId: 'customer-2', type: 'passkey', isActive: true, deletedAt: null },
        { id: 'm-3', principalType: 'user', userId: 'customer-3', type: 'totp', isActive: true, deletedAt: null },
      )
      const listActiveCustomerUserIds = jest.fn(async () => ['customer-1', 'customer-2', 'customer-3'])

      const report = await service.getPortalComplianceReport(
        EnforcementScope.TENANT,
        'tenant-1',
        { isAvailable: () => true, listActiveCustomerUserIds },
        { tenantId: 'tenant-1', isSuperAdmin: false },
      )

      expect(listActiveCustomerUserIds).toHaveBeenCalledWith({ tenantId: 'tenant-1', organizationId: null })
      expect(report).toEqual({ total: 3, enrolled: 1, pending: 2, overdue: 0 })
    })

    test('getPortalComplianceReport returns zeros when customer accounts are unavailable', async () => {
      const { service } = createContext()

      await expect(
        service.getPortalComplianceReport(EnforcementScope.TENANT, 'tenant-1', null, { tenantId: 'tenant-1', isSuperAdmin: false }),
      ).resolves.toEqual({ total: 0, enrolled: 0, pending: 0, overdue: 0 })
      await expect(
        service.getPortalComplianceReport(
          EnforcementScope.TENANT,
          'tenant-1',
          { isAvailable: () => false, listActiveCustomerUserIds: jest.fn() },
        ),
      ).resolves.toEqual({ total: 0, enrolled: 0, pending: 0, overdue: 0 })
    })

    test('getPortalComplianceReport rejects a foreign tenant for a non-superadmin', async () => {
      const { service } = createContext()
      const listActiveCustomerUserIds = jest.fn(async () => [])

      await expect(
        service.getPortalComplianceReport(
          EnforcementScope.TENANT,
          'tenant-2',
          { isAvailable: () => true, listActiveCustomerUserIds },
          { tenantId: 'tenant-1', isSuperAdmin: false },
        ),
      ).rejects.toMatchObject({ statusCode: 403 })
      expect(listActiveCustomerUserIds).not.toHaveBeenCalled()
    })

    test('checkUserCompliance restricts the statement to user principals and backoffice policies', async () => {
      const { service, em } = createContext()
      em.execute.mockResolvedValueOnce([{ policies: [], method_types: [] }])

      await service.checkUserCompliance('user-1')

      const [sql, params] = em.execute.mock.calls[0] as [string, unknown[]]
      expect(sql).toContain('method.principal_type = ?')
      expect(sql).toContain('audience = ?')
      expect(params[0]).toBe(EnforcementAudience.BACKOFFICE)
      expect(params.at(-2)).toBe('user')
    })

    test('getComplianceReport only counts user-principal methods', async () => {
      const { service, users, methods } = createContext()
      users.push({ id: 'shared-id', tenantId: 'tenant-1', organizationId: null, deletedAt: null })
      methods.push({ id: 'method-1', principalType: 'customer_user', userId: 'shared-id', type: 'totp', isActive: true, deletedAt: null })

      const report = await service.getComplianceReport(EnforcementScope.TENANT, 'tenant-1')

      expect(report).toMatchObject({ total: 1, enrolled: 0 })
    })
  })

  describe('checkPrincipalCompliance', () => {
    const customerPrincipal = { type: 'customer_user' as const, id: 'customer-1' }

    test('delegates user principals to checkUserCompliance', async () => {
      const { service, em } = createContext()
      em.execute.mockResolvedValueOnce([{ policies: [], method_types: [] }])

      await expect(service.checkPrincipalCompliance('user-1')).resolves.toEqual({ compliant: true, enforced: false })
      expect(em.execute).toHaveBeenCalledTimes(1)
    })

    test('reports a customer as compliant when no portal policy is enforced', async () => {
      const { service, policies } = createContext()
      policies.push({
        id: 'backoffice-tenant',
        scope: EnforcementScope.TENANT,
        tenantId: 'tenant-1',
        organizationId: null,
        isEnforced: true,
        allowedMethods: null,
        enforcementDeadline: null,
        enforcedBy: 'admin-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      })

      await expect(service.checkPrincipalCompliance(customerPrincipal, { tenantId: 'tenant-1' }))
        .resolves.toEqual({ compliant: true, enforced: false })
    })

    test('counts only customer-principal methods allowed by the portal policy', async () => {
      const { service, policies, methods } = createContext()
      const deadline = new Date('2027-01-01T00:00:00Z')
      policies.push({
        id: 'portal-tenant',
        audience: EnforcementAudience.PORTAL,
        scope: EnforcementScope.TENANT,
        tenantId: 'tenant-1',
        organizationId: null,
        isEnforced: true,
        allowedMethods: ['totp'],
        enforcementDeadline: deadline,
        enforcedBy: 'admin-1',
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      })
      methods.push({ id: 'user-method', principalType: 'user', tenantId: 'tenant-1', userId: 'customer-1', type: 'totp', isActive: true, deletedAt: null })

      await expect(service.checkPrincipalCompliance(customerPrincipal, { tenantId: 'tenant-1', organizationId: 'org-1' }))
        .resolves.toEqual({ compliant: false, enforced: true, deadline })

      methods.push({ id: 'customer-method', principalType: 'customer_user', tenantId: 'tenant-1', userId: 'customer-1', type: 'totp', isActive: true, deletedAt: null })

      await expect(service.checkPrincipalCompliance(customerPrincipal, { tenantId: 'tenant-1', organizationId: 'org-1' }))
        .resolves.toEqual({ compliant: true, enforced: true, deadline })
    })

    test('requires a tenant for customer principals', async () => {
      const { service } = createContext()

      await expect(service.checkPrincipalCompliance(customerPrincipal)).rejects.toMatchObject({ statusCode: 400 })
    })
  })

  test('checkUserCompliance does not let a narrower exemption relax a broader mandate', async () => {
    const { service, em } = createContext()
    const deadline = new Date('2026-11-15T00:00:00Z')
    em.execute.mockResolvedValueOnce([{
      policies: [
        { scope: EnforcementScope.ORGANISATION, isEnforced: false, allowedMethods: null, deadlineMs: null },
        { scope: EnforcementScope.TENANT, isEnforced: true, allowedMethods: ['passkey'], deadlineMs: deadline.getTime() },
      ],
      method_types: ['totp'],
    }])
    await expect(service.checkUserCompliance('user-1')).resolves.toEqual({ compliant: false, enforced: true, deadline })

    em.execute.mockResolvedValueOnce([{
      policies: JSON.stringify([
        { scope: EnforcementScope.PLATFORM, isEnforced: true, allowedMethods: null, deadlineMs: null },
        { scope: EnforcementScope.TENANT, isEnforced: false, allowedMethods: null, deadlineMs: deadline.getTime() },
      ]),
      method_types: JSON.stringify(['totp']),
    }])
    await expect(service.checkUserCompliance('user-1')).resolves.toEqual({ compliant: true, enforced: true })

    em.execute.mockResolvedValueOnce([])
    await expect(service.checkUserCompliance('missing')).rejects.toMatchObject({ statusCode: 404 })
  })

  test('createPolicy and updatePolicy reject unsupported allowedMethods for the target audience', async () => {
    const { service } = createContext()
    const superAdminScope = { tenantId: 'tenant-1', organizationId: 'org-1', isSuperAdmin: true }

    await expect(service.createPolicy({
      audience: EnforcementAudience.PORTAL,
      scope: EnforcementScope.ORGANISATION,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      isEnforced: true,
      allowedMethods: ['otp_email'],
    }, 'admin-1', superAdminScope)).rejects.toMatchObject({ statusCode: 400 })

    const created = await service.createPolicy({
      audience: EnforcementAudience.PORTAL,
      scope: EnforcementScope.ORGANISATION,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      isEnforced: true,
      allowedMethods: ['totp'],
    }, 'admin-1', superAdminScope)

    await expect(service.updatePolicy(created.id, {
      allowedMethods: ['does_not_exist'],
    }, 'admin-1', superAdminScope)).rejects.toMatchObject({ statusCode: 400 })

    await expect(service.createPolicy({
      audience: EnforcementAudience.BACKOFFICE,
      scope: EnforcementScope.ORGANISATION,
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      isEnforced: true,
      allowedMethods: ['otp_email'],
    }, 'admin-1', superAdminScope)).resolves.toMatchObject({
      audience: EnforcementAudience.BACKOFFICE,
      allowedMethods: ['otp_email'],
    })
  })

  test('enforces allowedOrganizationIds across create, update, and delete policies', async () => {
    const { service } = createContext()
    const unrestricted = { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false, allowedOrganizationIds: null }
    const restrictedToOrgB = { tenantId: 'tenant-1', organizationId: null, isSuperAdmin: false, allowedOrganizationIds: ['org-b'] }

    await expect(service.createPolicy({
      scope: EnforcementScope.TENANT,
      tenantId: 'tenant-1',
      isEnforced: false,
    }, 'admin-restricted', restrictedToOrgB)).rejects.toMatchObject({ statusCode: 403 })

    await expect(service.createPolicy({
      scope: EnforcementScope.ORGANISATION,
      tenantId: 'tenant-1',
      organizationId: 'org-a',
      isEnforced: false,
    }, 'admin-restricted', restrictedToOrgB)).rejects.toMatchObject({ statusCode: 403 })

    const orgBPolicy = await service.createPolicy({
      scope: EnforcementScope.ORGANISATION,
      tenantId: 'tenant-1',
      organizationId: 'org-b',
      isEnforced: false,
    }, 'admin-restricted', restrictedToOrgB)

    await expect(service.updatePolicy(orgBPolicy.id, {
      scope: EnforcementScope.TENANT,
      tenantId: 'tenant-1',
    }, 'admin-restricted', restrictedToOrgB)).rejects.toMatchObject({ statusCode: 403 })

    await expect(service.updatePolicy(orgBPolicy.id, {
      organizationId: 'org-a',
    }, 'admin-restricted', restrictedToOrgB)).rejects.toMatchObject({ statusCode: 403 })

    const tenantPolicy = await service.createPolicy({
      scope: EnforcementScope.TENANT,
      tenantId: 'tenant-1',
      isEnforced: false,
    }, 'admin-unrestricted', unrestricted)

    const orgAPolicy = await service.createPolicy({
      scope: EnforcementScope.ORGANISATION,
      tenantId: 'tenant-1',
      organizationId: 'org-a',
      isEnforced: false,
    }, 'admin-unrestricted', unrestricted)

    await expect(service.updatePolicy(tenantPolicy.id, { isEnforced: true }, 'admin-restricted', restrictedToOrgB))
      .rejects.toMatchObject({ statusCode: 403 })
    await expect(service.deletePolicy(tenantPolicy.id, restrictedToOrgB))
      .rejects.toMatchObject({ statusCode: 403 })
    await expect(service.deletePolicy(orgAPolicy.id, restrictedToOrgB))
      .rejects.toMatchObject({ statusCode: 403 })

    await expect(service.updatePolicy(orgBPolicy.id, { isEnforced: true }, 'admin-restricted', restrictedToOrgB))
      .resolves.toMatchObject({ id: orgBPolicy.id, isEnforced: true })
    await expect(service.deletePolicy(orgBPolicy.id, restrictedToOrgB)).resolves.toBeUndefined()
    await expect(service.deletePolicy(orgAPolicy.id, unrestricted)).resolves.toBeUndefined()
    await expect(service.deletePolicy(tenantPolicy.id, unrestricted)).resolves.toBeUndefined()
  })
})
