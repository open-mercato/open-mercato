import type { EntityManager } from '@mikro-orm/postgresql'
import { Organization, Tenant } from '@open-mercato/core/modules/directory/data/entities'
import { enforceTenantSelection, resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
<<<<<<< HEAD
import { EnforcementScope } from '../../../data/entities'
import { assertActorOwnsEnforcementScope, type EnforcementRequestContext } from '../_shared'
=======
import { findWithDecryption } from '@open-mercato/shared/lib/encryption/find'
import { EnforcementAudience, EnforcementScope, type MfaEnforcementPolicy } from '../../../data/entities'
import { resolveEnforcementAudienceAccess } from '../_access'
import {
  assertActorOwnsEnforcementScope,
  attachPolicyScopeNames,
  type EnforcementRequestContext,
} from '../_shared'

jest.mock('@open-mercato/shared/lib/encryption/find', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/encryption/find')
  return {
    ...actual,
    findWithDecryption: jest.fn((em: EntityManager, entity: unknown, where: unknown, options: unknown) =>
      em.find(entity as never, where as never, options as never)),
  }
})
>>>>>>> 794905fc35 (fix(security): validate sudo rule organization belongs to tenant (#14667) (#14722))

jest.mock('@open-mercato/core/modules/auth/lib/tenantAccess', () => ({
  enforceTenantSelection: jest.fn(async () => undefined),
  resolveIsSuperAdmin: jest.fn(async () => false),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

const mockedResolveIsSuperAdmin = resolveIsSuperAdmin as jest.MockedFunction<typeof resolveIsSuperAdmin>
const mockedEnforceTenantSelection = enforceTenantSelection as jest.MockedFunction<typeof enforceTenantSelection>

const tenantId = '33333333-3333-4333-8333-333333333333'
const orgA = '55555555-5555-4555-8555-555555555555'
const orgB = '66666666-6666-4666-8666-666666666666'

function buildContext(organizations: string[] | null) {
  const loadAcl = jest.fn(async () => ({ isSuperAdmin: false, features: [], organizations }))
  const context = {
    auth: { sub: 'admin-1', tenantId, orgId: orgA },
    container: { resolve: jest.fn(() => ({ loadAcl })) },
    commandContext: {},
    enforcementService: {},
  } as unknown as EnforcementRequestContext
  return { context, loadAcl }
}

describe('assertActorOwnsEnforcementScope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedResolveIsSuperAdmin.mockResolvedValue(false)
  })

  test('an organization-restricted admin cannot write a tenant-wide policy', async () => {
    const { context } = buildContext([orgA])

    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.TENANT, tenantId))
      .rejects.toMatchObject({ status: 403 })
    expect(mockedEnforceTenantSelection).toHaveBeenCalledWith(expect.anything(), tenantId)
  })

  test.each([null, ['__all__']])('an admin with organizations %j may write a tenant-wide policy', async (organizations) => {
    const { context } = buildContext(organizations)

    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.TENANT, tenantId)).resolves.toBeUndefined()
  })

  test('a super admin may write a tenant-wide policy without an ACL lookup', async () => {
    mockedResolveIsSuperAdmin.mockResolvedValue(true)
    const { context, loadAcl } = buildContext([orgA])

    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.TENANT, tenantId)).resolves.toBeUndefined()
    expect(loadAcl).not.toHaveBeenCalled()
  })

  test('an organization-restricted admin keeps access to its own organization policy only', async () => {
    const { context } = buildContext([orgA])

    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.ORGANISATION, `${tenantId}:${orgA}`))
      .resolves.toBeUndefined()
    await expect(assertActorOwnsEnforcementScope(context, EnforcementScope.ORGANISATION, `${tenantId}:${orgB}`))
      .rejects.toMatchObject({ status: 403 })
  })
})

describe('attachPolicyScopeNames', () => {
  const foreignTenantId = '88888888-8888-4888-8888-888888888888'
  const foreignOrgId = '99999999-9999-4999-8999-999999999999'
  const deletedTenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const orgOfDeletedTenantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const now = new Date('2026-01-01T00:00:00.000Z')

  function makePolicy(overrides: Partial<MfaEnforcementPolicy>): MfaEnforcementPolicy {
    return {
      id: '11111111-1111-4111-8111-111111111111',
      audience: EnforcementAudience.BACKOFFICE,
      scope: EnforcementScope.ORGANISATION,
      tenantId,
      organizationId: orgA,
      isEnforced: true,
      allowedMethods: null,
      enforcementDeadline: null,
      enforcedBy: 'admin-1',
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      ...overrides,
    } as MfaEnforcementPolicy
  }

  test('uses findWithDecryption with exact tenant-org pairs and does not leak foreign or deleted-tenant organization names', async () => {
    const tenantsDb = [
      { id: tenantId, name: 'Tenant One', deletedAt: null },
      { id: foreignTenantId, name: 'Tenant Two', deletedAt: null },
      { id: deletedTenantId, name: 'Deleted Tenant', deletedAt: now },
    ]
    const orgsDb = [
      { id: orgA, name: 'Own Org A', tenant: { id: tenantId }, deletedAt: null },
      { id: foreignOrgId, name: 'Secret Foreign Org', tenant: { id: foreignTenantId }, deletedAt: null },
      { id: orgOfDeletedTenantId, name: 'Deleted Tenant Org', tenant: { id: deletedTenantId }, deletedAt: null },
    ]
    const find = jest.fn(async (entity: unknown, where: Record<string, unknown>) => {
      if (entity === Tenant) {
        const ids = (where.id as { $in?: string[] } | undefined)?.$in ?? []
        return tenantsDb.filter((tenant) => ids.includes(tenant.id) && tenant.deletedAt === where.deletedAt)
      }
      if (entity === Organization) {
        const pairs = (where.$or as Array<{ id: string; tenant: { id: string; deletedAt: null } }> | undefined) ?? []
        return orgsDb.filter((org) => {
          if (org.deletedAt !== where.deletedAt) return false
          const parentTenant = tenantsDb.find((tenant) => tenant.id === org.tenant.id)
          return pairs.some((pair) => (
            pair.id === org.id
            && pair.tenant.id === org.tenant.id
            && (parentTenant?.deletedAt ?? null) === pair.tenant.deletedAt
          ))
        })
      }
      return []
    })
    const container = {
      resolve: (name: string) => {
        if (name === 'em') return { find }
        throw new Error(`Unexpected dependency: ${name}`)
      },
    } as unknown as EnforcementRequestContext['container']

    const singleTenant = await attachPolicyScopeNames(container, [
      makePolicy({ id: '11111111-1111-4111-8111-111111111111', tenantId, organizationId: orgA }),
      makePolicy({ id: '11111111-1111-4111-8111-111111111112', tenantId, organizationId: foreignOrgId }),
    ])

    expect(findWithDecryption).toHaveBeenCalledWith(
      expect.anything(),
      Organization,
      {
        deletedAt: null,
        $or: [
          { id: orgA, tenant: { id: tenantId, deletedAt: null } },
          { id: foreignOrgId, tenant: { id: tenantId, deletedAt: null } },
        ],
      },
      undefined,
      { tenantId, organizationId: null },
    )
    expect(singleTenant[0]).toMatchObject({ tenantName: 'Tenant One', organizationName: 'Own Org A' })
    expect(singleTenant[1]).toMatchObject({ tenantName: 'Tenant One', organizationName: foreignOrgId })

    const multiTenant = await attachPolicyScopeNames(container, [
      makePolicy({ id: '11111111-1111-4111-8111-111111111112', tenantId, organizationId: foreignOrgId }),
      makePolicy({ id: '11111111-1111-4111-8111-111111111113', tenantId: foreignTenantId, organizationId: foreignOrgId }),
      makePolicy({ id: '11111111-1111-4111-8111-111111111114', tenantId: deletedTenantId, organizationId: orgOfDeletedTenantId }),
      makePolicy({ id: '11111111-1111-4111-8111-111111111115', tenantId: null, organizationId: foreignOrgId }),
    ])
    expect(multiTenant[0]).toMatchObject({ tenantName: 'Tenant One', organizationName: foreignOrgId })
    expect(multiTenant[1]).toMatchObject({ tenantName: 'Tenant Two', organizationName: 'Secret Foreign Org' })
    expect(multiTenant[2]).toMatchObject({ tenantName: deletedTenantId, organizationName: orgOfDeletedTenantId })
    expect(multiTenant[3]).toMatchObject({ tenantName: null, organizationName: foreignOrgId })
  })
})
