import { resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { User } from '@open-mercato/core/modules/auth/data/entities'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  assertActorCanAccessSecurityUserTarget,
  resolveActorAllowedOrganizationIds,
  type SecurityUsersRequestContext,
} from '../_shared'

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

const tenantId = '33333333-3333-4333-8333-333333333333'
const orgA = '55555555-5555-4555-8555-555555555555'
const orgB = '66666666-6666-4666-8666-666666666666'
const orgBChild = '77777777-7777-4777-8777-777777777777'
const targetUserId = '88888888-8888-4888-8888-888888888888'

function buildContext(options: {
  featureOrganizations: string[] | null
  targetUser?: { id: string; tenantId: string | null; organizationId: string | null } | null
}) {
  const organizations = [
    { id: orgA, ancestorIds: [] },
    { id: orgB, ancestorIds: [] },
    { id: orgBChild, ancestorIds: [orgB] },
  ]
  const loadAcl = jest.fn(async () => ({
    isSuperAdmin: false,
    features: ['security.admin.manage'],
    // Combined ACL appears unrestricted due to a companion employee role.
    organizations: null,
  }))
  const resolveFeatureOrganizationAccess = jest.fn(async () => {
    if (options.featureOrganizations === null) {
      return {
        unrestricted: true,
        filterOrganizationIds: (candidates: readonly { id: string }[]) => candidates.map((candidate) => candidate.id),
      }
    }
    const allowed = options.featureOrganizations
    return {
      unrestricted: false,
      filterOrganizationIds: (candidates: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
        candidates
          .filter((candidate) => [candidate.id, ...(candidate.ancestorIds ?? [])].some((id) => allowed.includes(id)))
          .map((candidate) => candidate.id),
    }
  })
  const em = {
    find: jest.fn(async (entity: unknown) => {
      if (entity === Organization) return organizations
      return []
    }),
    findOne: jest.fn(async (entity: unknown, where: { id?: string; tenant?: string }) => {
      if (entity === User) return options.targetUser === undefined ? null : options.targetUser
      if (entity === Organization) {
        if (where.tenant && where.tenant !== tenantId) return null
        return organizations.find((org) => org.id === where.id) ?? null
      }
      return null
    }),
  }
  const context = {
    auth: { sub: 'admin-1', tenantId, orgId: orgB },
    container: {
      resolve: jest.fn((name: string) => {
        if (name === 'rbacService') return { loadAcl, resolveFeatureOrganizationAccess }
        if (name === 'em') return em
        throw new Error(`Unexpected dependency: ${name}`)
      }),
    },
    commandContext: {},
    mfaAdminService: {},
  } as unknown as SecurityUsersRequestContext
  return { context, loadAcl, resolveFeatureOrganizationAccess, em }
}

describe('security users per-feature organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedResolveIsSuperAdmin.mockResolvedValue(false)
  })

  test('resolveActorAllowedOrganizationIds narrows to security.admin.manage organizations despite an unrestricted companion role', async () => {
    const { context, loadAcl, resolveFeatureOrganizationAccess } = buildContext({ featureOrganizations: [orgB] })

    const allowed = await resolveActorAllowedOrganizationIds(context, false)

    expect(allowed).toEqual([orgB, orgBChild])
    expect(resolveFeatureOrganizationAccess).toHaveBeenCalledWith('admin-1', ['security.admin.manage'], { tenantId })
    expect(loadAcl).not.toHaveBeenCalled()
  })

  test('resolveActorAllowedOrganizationIds returns null for unrestricted security.admin.manage or superadmin', async () => {
    const { context: unrestricted } = buildContext({ featureOrganizations: null })
    await expect(resolveActorAllowedOrganizationIds(unrestricted, false)).resolves.toBeNull()

    const { context: superAdminCtx, resolveFeatureOrganizationAccess } = buildContext({ featureOrganizations: [orgB] })
    await expect(resolveActorAllowedOrganizationIds(superAdminCtx, true)).resolves.toBeNull()
    expect(resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  })

  test('assertActorCanAccessSecurityUserTarget rejects other-org and orgless users for an org-B-limited admin with an unrestricted role', async () => {
    const { context: orgATarget } = buildContext({
      featureOrganizations: [orgB],
      targetUser: { id: targetUserId, tenantId, organizationId: orgA },
    })
    await expect(assertActorCanAccessSecurityUserTarget(orgATarget, targetUserId))
      .rejects.toMatchObject({ status: 403 })

    const { context: orglessTarget } = buildContext({
      featureOrganizations: [orgB],
      targetUser: { id: targetUserId, tenantId, organizationId: null },
    })
    await expect(assertActorCanAccessSecurityUserTarget(orglessTarget, targetUserId))
      .rejects.toMatchObject({ status: 403 })
  })

  test('assertActorCanAccessSecurityUserTarget allows own-org, descendant-org, and unrestricted targets', async () => {
    const { context: ownOrg } = buildContext({
      featureOrganizations: [orgB],
      targetUser: { id: targetUserId, tenantId, organizationId: orgB },
    })
    await expect(assertActorCanAccessSecurityUserTarget(ownOrg, targetUserId)).resolves.toBeUndefined()

    const { context: descendantOrg } = buildContext({
      featureOrganizations: [orgB],
      targetUser: { id: targetUserId, tenantId, organizationId: orgBChild },
    })
    await expect(assertActorCanAccessSecurityUserTarget(descendantOrg, targetUserId)).resolves.toBeUndefined()

    const { context: unrestricted } = buildContext({
      featureOrganizations: null,
      targetUser: { id: targetUserId, tenantId, organizationId: orgA },
    })
    await expect(assertActorCanAccessSecurityUserTarget(unrestricted, targetUserId)).resolves.toBeUndefined()
  })
})
