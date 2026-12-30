import type { EntityManager } from '@mikro-orm/postgresql'
import type { RbacService } from '@open-mercato/core/modules/auth/services/rbacService'
import { Organization } from '@open-mercato/core/modules/directory/data/entities'
import {
  authorizeAuditReplayWithEntityManager,
  isAuditReplayOrganizationAllowed,
  isAuditReplayScopeAuthorized,
} from '../replayAuthorization'

const actorId = '11111111-1111-4111-8111-111111111111'

describe('audit replay scope membership', () => {
  it.each([
    { filterIds: ['parent', 'child'], allowedIds: ['parent'], expected: false },
    { filterIds: ['parent'], allowedIds: ['parent', 'child'], expected: false },
    { filterIds: [], allowedIds: null, expected: false },
    { filterIds: null, allowedIds: [], expected: false },
    { filterIds: ['parent', 'child'], allowedIds: null, expected: true },
    { filterIds: null, allowedIds: ['parent', 'child'], expected: true },
  ])('requires both finite scope sets: %j', ({ filterIds, allowedIds, expected }) => {
    expect(isAuditReplayOrganizationAllowed({
      scope: { filterIds, allowedIds }, organizationId: 'parent',
      targetOrganizationId: 'child', canReplayTenant: true,
    })).toBe(expected)
  })

  it.each([
    { organizationId: null, canReplayTenant: false, expected: false },
    { organizationId: null, canReplayTenant: true, expected: true },
    { organizationId: 'parent', canReplayTenant: true, expected: false },
    { organizationId: 'child', canReplayTenant: false, expected: true },
  ])('preserves unresolved-scope behavior: %j', ({ organizationId, canReplayTenant, expected }) => {
    expect(isAuditReplayOrganizationAllowed({
      scope: { filterIds: null, allowedIds: null }, organizationId,
      targetOrganizationId: 'child', canReplayTenant,
    })).toBe(expected)
  })

  it.each([
    { label: 'null target with restricted allowedIds', scope: { filterIds: ['parent'], allowedIds: ['parent'] }, targetOrganizationId: null, isTenantWide: false, personalNullOrgSelfReplay: false, expected: false },
    { label: 'null target with unrestricted allowedIds and concrete filter (#2398)', scope: { filterIds: ['org-home'], allowedIds: null }, targetOrganizationId: null, isTenantWide: false, personalNullOrgSelfReplay: false, expected: true },
    { label: 'tenantWide with restricted allowedIds', scope: { filterIds: ['org-1'], allowedIds: ['org-1'] }, targetOrganizationId: 'org-1', isTenantWide: true, personalNullOrgSelfReplay: false, expected: false },
    { label: 'tenantWide with unrestricted allowedIds', scope: { filterIds: ['org-1'], allowedIds: null }, targetOrganizationId: 'org-1', isTenantWide: true, personalNullOrgSelfReplay: false, expected: true },
    { label: 'personalNullOrgSelfReplay with restricted allowedIds (I2)', scope: { filterIds: ['org-1'], allowedIds: ['org-1'] }, targetOrganizationId: null, isTenantWide: false, personalNullOrgSelfReplay: true, expected: true },
    { label: 'personalNullOrgSelfReplay with empty scope', scope: { filterIds: [], allowedIds: [] }, targetOrganizationId: null, isTenantWide: false, personalNullOrgSelfReplay: true, expected: false },
  ])('enforces null-org and tenantWide rules: $label', ({ scope, targetOrganizationId, isTenantWide, personalNullOrgSelfReplay, expected }) => {
    expect(isAuditReplayOrganizationAllowed({
      scope,
      organizationId: 'org-1',
      targetOrganizationId,
      canReplayTenant: false,
      isTenantWide,
      personalNullOrgSelfReplay,
    })).toBe(expected)
  })
})

function createReplayHarness(action: 'undo' | 'redo') {
  const find = jest.fn().mockResolvedValue([
    { id: 'parent', descendantIds: ['child'] },
  ])
  const findOne = jest.fn().mockResolvedValue(null)
  const em = { find, findOne } as unknown as EntityManager
  const loadAclWithEntityManager = jest.fn().mockResolvedValue({
    isSuperAdmin: false, features: [`audit_logs.${action}_self`], organizations: ['parent'],
  })
  const userHasAllFeaturesWithEntityManager = jest.fn().mockImplementation(
    async (_em: EntityManager, _userId: string, features: string[]) => features[0] === `audit_logs.${action}_self`,
  )
  const resolveFeatureOrganizationAccessWithEntityManager = jest.fn().mockResolvedValue({
    unrestricted: false,
    filterOrganizationIds: () => [],
  })
  const rbac = {
    loadAclWithEntityManager,
    userHasAllFeaturesWithEntityManager,
    resolveFeatureOrganizationAccessWithEntityManager,
  } as unknown as RbacService
  const input: Parameters<typeof authorizeAuditReplayWithEntityManager>[3] = {
    auth: { sub: actorId, tenantId: 'tenant', orgId: 'parent' },
    organizationId: 'parent', selfFeature: `audit_logs.${action}_self`,
    tenantFeature: `audit_logs.${action}_tenant`, unavailableMessage: 'Unavailable',
  }
  const log = { actorUserId: actorId, tenantId: 'tenant', organizationId: 'child' as string | null }
  const authorize = () => authorizeAuditReplayWithEntityManager(em, rbac, log, input)
  return {
    authorize,
    em,
    find,
    findOne,
    loadAclWithEntityManager,
    userHasAllFeaturesWithEntityManager,
    resolveFeatureOrganizationAccessWithEntityManager,
    input,
    log,
  }
}

describe.each(['undo', 'redo'] as const)('%s replay organization authorization (#7370)', (action) => {
  it('resolves the parent ACL and descendants with the exact transaction EntityManager', async () => {
    const harness = createReplayHarness(action)

    await expect(harness.authorize()).resolves.toBeUndefined()

    expect(harness.loadAclWithEntityManager).toHaveBeenCalledWith(harness.em, actorId, {
      tenantId: 'tenant', organizationId: 'parent',
    })
    expect(harness.find).toHaveBeenCalledWith(Organization, {
      tenant: 'tenant', id: { $in: ['parent'] }, deletedAt: null,
    })
  })

  it.each([false, true])('denies a sibling despite tenant replay permission = %s', async (tenantPermission) => {
    const harness = createReplayHarness(action)
    harness.log.organizationId = 'sibling'
    harness.userHasAllFeaturesWithEntityManager.mockImplementation(
      async (_em: EntityManager, _userId: string, features: string[]) => features[0] === harness.input.selfFeature || tenantPermission,
    )
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it('denies a different actor without tenant replay permission', async () => {
    const harness = createReplayHarness(action)
    harness.log.actorUserId = '22222222-2222-4222-8222-222222222222'
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it('allows another actor in an authorized child with current tenant replay permission', async () => {
    const harness = createReplayHarness(action)
    harness.log.actorUserId = '22222222-2222-4222-8222-222222222222'
    harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
    await expect(harness.authorize()).resolves.toBeUndefined()
  })

  it('denies another tenant even with tenant replay permission', async () => {
    const harness = createReplayHarness(action)
    harness.log.tenantId = 'other-tenant'
    harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it.each([null, undefined, ''])('denies an unresolved caller tenant (%s)', async (tenantId) => {
    const harness = createReplayHarness(action)
    Object.assign(harness.input.auth, { tenantId })
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it('denies an unresolved caller organization without tenant replay permission', async () => {
    const harness = createReplayHarness(action)
    Object.assign(harness.input, { organizationId: null })
    Object.assign(harness.input.auth, { orgId: null })
    harness.loadAclWithEntityManager.mockResolvedValue({ isSuperAdmin: false, features: [], organizations: null })
    harness.find.mockResolvedValue([])
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it('denies access revoked after request preflight', async () => {
    const harness = createReplayHarness(action)
    harness.loadAclWithEntityManager.mockResolvedValue({ isSuperAdmin: false, features: [], organizations: [] })
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it('denies a child reparented outside the authorized subtree before replay', async () => {
    const harness = createReplayHarness(action)
    harness.find.mockResolvedValue([{ id: 'parent', descendantIds: [] }])
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it('denies a revoked self feature even when the tenant feature remains', async () => {
    const harness = createReplayHarness(action)
    harness.userHasAllFeaturesWithEntityManager.mockImplementation(
      async (_em: EntityManager, _userId: string, features: string[]) => features[0] === harness.input.tenantFeature,
    )
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it('denies an org-restricted caller on a tenant-level row without an organization (supersedes #7370 null-org exemption)', async () => {
    const harness = createReplayHarness(action)
    harness.log.organizationId = null
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it('denies a caller whose audit feature comes from an org-restricted role', async () => {
    const harness = createReplayHarness(action)
    harness.log.organizationId = null
    harness.loadAclWithEntityManager.mockResolvedValue({
      isSuperAdmin: false,
      features: [`audit_logs.${action}_self`, `audit_logs.${action}_tenant`],
      organizations: null,
    })
    harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
    harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
      unrestricted: false,
      filterOrganizationIds: () => ['parent'],
    })

    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
    expect(harness.resolveFeatureOrganizationAccessWithEntityManager).toHaveBeenCalledWith(
      harness.em,
      actorId,
      [`audit_logs.${action}_self`],
      { tenantId: 'tenant' },
    )
  })

  it('denies replaying another actor when the tenant feature is org-restricted', async () => {
    const harness = createReplayHarness(action)
    harness.log.actorUserId = '22222222-2222-4222-8222-222222222222'
    harness.log.organizationId = null
    harness.loadAclWithEntityManager.mockResolvedValue({
      isSuperAdmin: false,
      features: [`audit_logs.${action}_self`, `audit_logs.${action}_tenant`],
      organizations: null,
    })
    harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
    harness.resolveFeatureOrganizationAccessWithEntityManager.mockImplementation(
      async (_em: EntityManager, _userId: string, features: readonly string[]) => ({
        unrestricted: features[0] === `audit_logs.${action}_self`,
        filterOrganizationIds: () => ['parent'],
      }),
    )

    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
    expect(harness.resolveFeatureOrganizationAccessWithEntityManager).toHaveBeenCalledWith(
      harness.em,
      actorId,
      [`audit_logs.${action}_tenant`],
      { tenantId: 'tenant' },
    )
  })

  it('denies an org-restricted caller on a tenantWide command', async () => {
    const harness = createReplayHarness(action)
    harness.log.organizationId = 'parent'
    harness.input.isTenantWide = true
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it('allows an unrestricted tenant admin with a concrete org selected on null-org and tenantWide rows (#2398)', async () => {
    const harness = createReplayHarness(action)
    harness.log.organizationId = null
    harness.loadAclWithEntityManager.mockResolvedValue({
      isSuperAdmin: false,
      features: [`audit_logs.${action}_self`, `audit_logs.${action}_tenant`],
      organizations: null,
    })
    harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
    harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
      unrestricted: true,
      filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id),
    })

    await expect(harness.authorize()).resolves.toBeUndefined()
  })

  it('allows a tenant-less global superadmin on a global row (I1) and denies them on a tenant row (#2685)', async () => {
    const harness = createReplayHarness(action)
    harness.input.auth = { sub: actorId, tenantId: null, orgId: null, isSuperAdmin: true }
    harness.input.organizationId = null
    harness.log.tenantId = null
    harness.log.organizationId = null
    harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
    harness.loadAclWithEntityManager.mockResolvedValue({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })

    await expect(harness.authorize()).resolves.toBeUndefined()
    expect(harness.resolveFeatureOrganizationAccessWithEntityManager).not.toHaveBeenCalled()
    expect(harness.loadAclWithEntityManager).toHaveBeenCalledWith(harness.em, actorId, {
      tenantId: null,
      organizationId: null,
      tenantWide: true,
    })

    // Non-superadmin tenant-less caller on global row is denied
    harness.loadAclWithEntityManager.mockResolvedValue({
      isSuperAdmin: false,
      features: [`audit_logs.${action}_self`],
      organizations: null,
    })
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })

    // Tenant-less superadmin on tenant-scoped row remains denied (#2685)
    harness.loadAclWithEntityManager.mockResolvedValue({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })
    harness.log.tenantId = 'tenant'
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  it('allows org-restricted owner self-replay on personal null-org calendar channel (I2) while denying non-owner and non-calendar null-org rows', async () => {
    const harness = createReplayHarness(action)
    harness.log.organizationId = null
    harness.input.personalNullOrgSelfReplay = true
    harness.input.isTenantWide = false

    await expect(harness.authorize()).resolves.toBeUndefined()

    // Non-owner even with tenant feature cannot use personalNullOrgSelfReplay
    harness.log.actorUserId = '22222222-2222-4222-8222-222222222222'
    harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })

    // Non-calendar null-org row (personalNullOrgSelfReplay: false) is denied for org-restricted owner
    harness.log.actorUserId = actorId
    harness.input.personalNullOrgSelfReplay = false
    await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
  })

  describe('directory.organizations.* unified includeDeletedOrganization rule', () => {
    const TENANT_UUID = '11111111-1111-4111-8111-111111111110'
    const ORG_HOME_UUID = '11111111-1111-4111-8111-111111111112'
    const ORG_PARENT_UUID = '11111111-1111-4111-8111-111111111113'
    const ORG_SIBLING_UUID = '11111111-1111-4111-8111-111111111114'
    const ORG_DELETED_OTHER_UUID = '11111111-1111-4111-8111-111111111115'
    const ORG_DELETED_CHILD_UUID = '11111111-1111-4111-8111-111111111116'
    const ORG_DELETED_OUTSIDE_UUID = '11111111-1111-4111-8111-111111111117'
    const ORG_LIVE_OUTSIDE_UUID = '11111111-1111-4111-8111-111111111118'
    const ORG_SIBLING_DELETED_CHILD_UUID = '11111111-1111-4111-8111-111111111119'
    const ORG_OUTSIDE_UUID = '11111111-1111-4111-8111-111111111120'
    const ORG_OUTSIDE_PARENT_UUID = '11111111-1111-4111-8111-111111111121'
    const ORG_OTHER_UUID = '11111111-1111-4111-8111-111111111122'

    it('case 1: allows superadmin with concrete org selected to replay soft-deleted organization', async () => {
      const harness = createReplayHarness(action)
      harness.log.tenantId = TENANT_UUID
      harness.input.auth = { sub: actorId, tenantId: TENANT_UUID, orgId: ORG_HOME_UUID, isSuperAdmin: true }
      harness.input.organizationId = ORG_HOME_UUID
      harness.input.targetOrganizationId = ORG_DELETED_OTHER_UUID
      harness.input.includeDeletedOrganization = true
      harness.log.organizationId = null
      harness.find.mockResolvedValue([{ id: ORG_HOME_UUID, descendantIds: [] }])
      harness.loadAclWithEntityManager.mockResolvedValue({ isSuperAdmin: true, features: ['*'], organizations: null })
      harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: true,
        filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id),
      })

      await expect(harness.authorize()).resolves.toBeUndefined()
    })

    it('case 2: allows unrestricted tenant admin with unrelated org selected (#2398)', async () => {
      const harness = createReplayHarness(action)
      harness.log.tenantId = TENANT_UUID
      harness.input.auth = { sub: actorId, tenantId: TENANT_UUID, orgId: ORG_HOME_UUID }
      harness.input.organizationId = ORG_HOME_UUID
      harness.input.targetOrganizationId = ORG_SIBLING_UUID
      harness.input.includeDeletedOrganization = true
      harness.log.organizationId = null
      harness.find.mockResolvedValue([{ id: ORG_HOME_UUID, descendantIds: [] }])
      harness.loadAclWithEntityManager.mockResolvedValue({
        isSuperAdmin: false,
        features: [`audit_logs.${action}_self`, `audit_logs.${action}_tenant`],
        organizations: null,
      })
      harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: true,
        filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id),
      })

      await expect(harness.authorize()).resolves.toBeUndefined()
    })

    it('case 3a: allows org-restricted manager via recordedParentOrganizationId for soft-deleted child when audit feature covers parent, and denies mixed-role bypass', async () => {
      const harness = createReplayHarness(action)
      harness.input.auth = { sub: actorId, tenantId: TENANT_UUID, orgId: ORG_PARENT_UUID }
      harness.input.organizationId = ORG_PARENT_UUID
      harness.log.tenantId = TENANT_UUID
      harness.log.organizationId = null
      harness.find.mockResolvedValue([{ id: ORG_PARENT_UUID, descendantIds: [] }])
      harness.loadAclWithEntityManager.mockResolvedValue({
        isSuperAdmin: false, features: [`audit_logs.${action}_self`], organizations: [ORG_PARENT_UUID],
      })
      harness.input.targetOrganizationId = ORG_DELETED_CHILD_UUID
      harness.input.includeDeletedOrganization = true
      harness.input.recordedParentOrganizationId = ORG_PARENT_UUID
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: (orgs: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
          orgs.filter((org) => org.id === ORG_PARENT_UUID || org.ancestorIds?.includes(ORG_PARENT_UUID)).map((org) => org.id),
      })
      harness.findOne.mockResolvedValue({
        id: ORG_DELETED_CHILD_UUID,
        deletedAt: new Date('2026-12-26T10:00:00.000Z'),
        ancestorIds: [],
      })

      await expect(harness.authorize()).resolves.toBeUndefined()

      // Org-pinned API key confined strictly to ORG_PARENT_UUID (no descendant access) must be denied
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: (orgs: readonly { id: string }[]) =>
          orgs.filter((org) => org.id === ORG_PARENT_UUID).map((org) => org.id),
      })
      await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })

      // Soft-deleted org moved to another branch (ancestorIds = [ORG_OTHER_UUID]) must reject stale recordedParentOrganizationId
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: (orgs: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
          orgs.filter((org) => org.id === ORG_PARENT_UUID || org.ancestorIds?.includes(ORG_PARENT_UUID)).map((org) => org.id),
      })
      harness.findOne.mockResolvedValue({
        id: ORG_DELETED_CHILD_UUID,
        deletedAt: new Date('2026-12-26T10:00:00.000Z'),
        ancestorIds: [ORG_OTHER_UUID],
      })
      await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })

      // Mixed-role bypass: parent is in allowedIds from another role, but audit replay feature is only granted on an unrelated org
      harness.findOne.mockResolvedValue({
        id: ORG_DELETED_CHILD_UUID,
        deletedAt: new Date('2026-12-26T10:00:00.000Z'),
        ancestorIds: [],
      })
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: (orgs: readonly { id: string }[]) =>
          orgs.filter((org) => org.id === ORG_OTHER_UUID).map((org) => org.id),
      })
      await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
    })

    it('case 3b: allows org-restricted manager via direct or ancestor grant in filterOrganizationIds', async () => {
      const harness = createReplayHarness(action)
      harness.input.auth = { sub: actorId, tenantId: TENANT_UUID, orgId: ORG_PARENT_UUID }
      harness.input.organizationId = ORG_PARENT_UUID
      harness.log.tenantId = TENANT_UUID
      harness.log.organizationId = null
      harness.find.mockResolvedValue([{ id: ORG_PARENT_UUID, descendantIds: [] }])
      harness.loadAclWithEntityManager.mockResolvedValue({
        isSuperAdmin: false, features: [`audit_logs.${action}_self`], organizations: [ORG_PARENT_UUID],
      })
      harness.input.targetOrganizationId = ORG_DELETED_CHILD_UUID
      harness.input.includeDeletedOrganization = true
      harness.input.recordedParentOrganizationId = null
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: (orgs: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
          orgs.filter((org) => org.ancestorIds?.includes(ORG_PARENT_UUID)).map((org) => org.id),
      })
      harness.findOne.mockResolvedValue({
        id: ORG_DELETED_CHILD_UUID,
        deletedAt: new Date('2026-12-26T10:00:00.000Z'),
        ancestorIds: [ORG_PARENT_UUID],
      })

      await expect(harness.authorize()).resolves.toBeUndefined()
    })

    it('case 4: denies org-restricted manager for out-of-scope deleted org, live out-of-scope org, and root-org create', async () => {
      const harness = createReplayHarness(action)
      harness.input.auth = { sub: actorId, tenantId: TENANT_UUID, orgId: ORG_PARENT_UUID }
      harness.input.organizationId = ORG_PARENT_UUID
      harness.log.tenantId = TENANT_UUID
      harness.log.organizationId = null
      harness.find.mockResolvedValue([{ id: ORG_PARENT_UUID, descendantIds: [] }])
      harness.loadAclWithEntityManager.mockResolvedValue({
        isSuperAdmin: false, features: [`audit_logs.${action}_self`], organizations: [ORG_PARENT_UUID],
      })
      harness.input.targetOrganizationId = ORG_DELETED_OUTSIDE_UUID
      harness.input.includeDeletedOrganization = true
      harness.input.recordedParentOrganizationId = ORG_SIBLING_UUID
      harness.findOne.mockResolvedValue({
        id: ORG_DELETED_OUTSIDE_UUID,
        deletedAt: new Date('2026-12-26T10:00:00.000Z'),
        ancestorIds: [ORG_SIBLING_UUID],
      })
      await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })

      // Live out-of-scope org must not pass the deleted-org fallback
      harness.findOne.mockResolvedValue({
        id: ORG_LIVE_OUTSIDE_UUID,
        deletedAt: null,
        ancestorIds: [ORG_PARENT_UUID],
      })
      harness.input.targetOrganizationId = ORG_LIVE_OUTSIDE_UUID
      harness.input.recordedParentOrganizationId = ORG_PARENT_UUID
      await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })

      // Root-org create (isTenantWide: true, targetOrganizationId: null) is denied for org-restricted manager
      harness.input.targetOrganizationId = null
      harness.input.isTenantWide = true
      harness.input.recordedParentOrganizationId = null
      await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
    })

    it('case 5: allows org-restricted manager to replay a live sibling org in allowedIds when home filterIds only holds primary org, while blocking mixed-role bypass', async () => {
      const harness = createReplayHarness(action)
      harness.log.tenantId = TENANT_UUID
      harness.log.organizationId = null
      harness.input.auth = { sub: actorId, tenantId: TENANT_UUID, orgId: ORG_PARENT_UUID }
      harness.input.organizationId = ORG_PARENT_UUID
      harness.input.targetOrganizationId = ORG_SIBLING_UUID
      harness.input.includeDeletedOrganization = true
      harness.find.mockResolvedValue([
        { id: ORG_PARENT_UUID, descendantIds: [] },
        { id: ORG_SIBLING_UUID, descendantIds: [] },
      ])
      harness.loadAclWithEntityManager.mockResolvedValue({
        isSuperAdmin: false,
        features: [`audit_logs.${action}_self`],
        organizations: [ORG_PARENT_UUID, ORG_SIBLING_UUID],
      })
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: (orgs: readonly { id: string }[]) =>
          orgs.filter((org) => org.id === ORG_PARENT_UUID || org.id === ORG_SIBLING_UUID).map((org) => org.id),
      })

      await expect(harness.authorize()).resolves.toBeUndefined()

      // Mixed-role bypass: allowedIds contains sibling from another role, but audit replay feature is only granted on parent
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: (orgs: readonly { id: string }[]) =>
          orgs.filter((org) => org.id === ORG_PARENT_UUID).map((org) => org.id),
      })
      harness.findOne.mockResolvedValue({
        id: ORG_SIBLING_UUID,
        deletedAt: null,
        ancestorIds: [],
      })
      await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
    })

    it('case 6: allows mixed-role actor with unrestricted base org scope (allowedIds: null) and org-restricted audit feature on non-home live and deleted child orgs', async () => {
      const harness = createReplayHarness(action)
      harness.log.tenantId = TENANT_UUID
      harness.log.organizationId = null
      harness.input.auth = { sub: actorId, tenantId: TENANT_UUID, orgId: ORG_PARENT_UUID }
      harness.input.organizationId = ORG_PARENT_UUID
      harness.input.targetOrganizationId = ORG_SIBLING_UUID
      harness.input.includeDeletedOrganization = true
      harness.find.mockResolvedValue([{ id: ORG_PARENT_UUID, descendantIds: [] }])
      harness.loadAclWithEntityManager.mockResolvedValue({
        isSuperAdmin: false,
        features: [`audit_logs.${action}_self`, 'directory.organizations.view'],
        organizations: null,
      })
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: false,
        filterOrganizationIds: (orgs: readonly { id: string; ancestorIds?: readonly string[] | null }[]) =>
          orgs
            .filter((org) => org.id === ORG_PARENT_UUID || org.id === ORG_SIBLING_UUID || org.ancestorIds?.includes(ORG_SIBLING_UUID))
            .map((org) => org.id),
      })

      await expect(harness.authorize()).resolves.toBeUndefined()

      // Soft-deleted child under sibling also passes
      harness.input.targetOrganizationId = ORG_SIBLING_DELETED_CHILD_UUID
      harness.input.recordedParentOrganizationId = ORG_SIBLING_UUID
      harness.findOne.mockResolvedValue({
        id: ORG_SIBLING_DELETED_CHILD_UUID,
        deletedAt: new Date('2026-12-26T10:00:00.000Z'),
        ancestorIds: [ORG_SIBLING_UUID],
      })
      await expect(harness.authorize()).resolves.toBeUndefined()

      // Out-of-feature org remains denied
      harness.input.targetOrganizationId = ORG_OUTSIDE_UUID
      harness.input.recordedParentOrganizationId = ORG_OUTSIDE_PARENT_UUID
      harness.findOne.mockResolvedValue({
        id: ORG_OUTSIDE_UUID,
        deletedAt: null,
        ancestorIds: [],
      })
      await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
    })

    it('denies mixed-role cross-organization org-scoped replay when undo_tenant/redo_tenant is granted only on org-A and target is org-B', async () => {
      const harness = createReplayHarness(action)
      harness.log.actorUserId = 'other-actor'
      harness.log.organizationId = 'org-b'
      harness.input.organizationId = null
      harness.input.targetOrganizationId = 'org-b'
      harness.input.isTenantWide = false
      harness.input.includeDeletedOrganization = false
      harness.userHasAllFeaturesWithEntityManager.mockImplementation(
        async (_em: unknown, _sub: string, features: string[], scope: { organizationId: string | null }) => {
          // organizationId: null unions roles across orgs (returns true),
          // but on org-b the caller only holds selfFeature, NOT tenantFeature.
          if (scope.organizationId === null) return true
          if (scope.organizationId === 'org-a') return true
          if (scope.organizationId === 'org-b') {
            return features.every((f) => f === `audit_logs.${action}_self`)
          }
          return false
        },
      )

      await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
    })

    it('does not let personalNullOrgSelfReplay bypass org checks when targetOrganizationId is non-null', () => {
      expect(
        isAuditReplayOrganizationAllowed({
          scope: { filterIds: ['org-a'], allowedIds: ['org-a'] },
          organizationId: 'org-a',
          targetOrganizationId: 'org-b',
          canReplayTenant: false,
          isTenantWide: false,
          personalNullOrgSelfReplay: true,
        }),
      ).toBe(false)
    })

    it('rejects a null-log.tenantId row when resolvedScope targetTenantId belongs to another tenant (M2)', async () => {
      const harness = createReplayHarness(action)
      harness.log.tenantId = null
      harness.log.organizationId = null
      harness.input.targetTenantId = 'other-tenant'
      harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
      harness.loadAclWithEntityManager.mockResolvedValue({
        isSuperAdmin: true,
        features: ['*'],
        organizations: null,
      })

      await expect(harness.authorize()).rejects.toMatchObject({ status: 400 })
      await expect(
        isAuditReplayScopeAuthorized({
          em: harness.em,
          rbac: {
            loadAclWithEntityManager: harness.loadAclWithEntityManager,
            userHasAllFeaturesWithEntityManager: harness.userHasAllFeaturesWithEntityManager,
            resolveFeatureOrganizationAccessWithEntityManager: harness.resolveFeatureOrganizationAccessWithEntityManager,
          },
          auth: harness.input.auth,
          log: harness.log,
          scope: { filterIds: ['parent'], allowedIds: null },
          organizationId: 'parent',
          canReplayTenant: true,
          selfFeature: harness.input.selfFeature,
          tenantFeature: harness.input.tenantFeature,
          targetTenantId: 'other-tenant',
          targetOrganizationId: null,
          isTenantWide: true,
          useEntityManager: true,
        }),
      ).resolves.toBe(false)
    })

    it('requires live global superadmin when resolvedScope targetTenantId is null even if log.tenantId was backfilled (M2)', async () => {
      const harness = createReplayHarness(action)
      harness.log.tenantId = 'tenant'
      harness.log.organizationId = 'parent'
      harness.input.targetTenantId = null
      harness.input.targetOrganizationId = 'parent'
      harness.input.isTenantWide = false
      harness.userHasAllFeaturesWithEntityManager.mockResolvedValue(true)
      harness.loadAclWithEntityManager.mockResolvedValue({
        isSuperAdmin: false,
        features: [`audit_logs.${action}_self`, `audit_logs.${action}_tenant`],
        organizations: null,
      })
      harness.resolveFeatureOrganizationAccessWithEntityManager.mockResolvedValue({
        unrestricted: true,
        filterOrganizationIds: (orgs: readonly { id: string }[]) => orgs.map((org) => org.id),
      })

      // Non-superadmin must be denied with 403 on a same-tenant backfilled log targeting a global/instance resource
      await expect(harness.authorize()).rejects.toMatchObject({ status: 403 })
      expect(harness.loadAclWithEntityManager).toHaveBeenCalledWith(harness.em, actorId, {
        tenantId: null,
        organizationId: null,
        tenantWide: true,
      })

      // Live global superadmin succeeds
      harness.loadAclWithEntityManager.mockResolvedValue({
        isSuperAdmin: true,
        features: ['*'],
        organizations: null,
      })
      await expect(harness.authorize()).resolves.toBeUndefined()
    })
  })
})
