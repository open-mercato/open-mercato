/**
 * @jest-environment node
 */
import * as moduleOverrides from '@open-mercato/shared/modules/overrides'
import {
  roleWidgetSettingsSchema,
  userWidgetSettingsSchema,
} from '@open-mercato/core/modules/dashboards/data/validators'
import {
  canAssignWidgetsInScope,
  resolveWidgetAssignmentReadScope,
  resolveWidgetAssignmentRecordScope,
  resolveWidgetAssignmentTargetAccess,
} from '@open-mercato/core/modules/dashboards/lib/widgetAssignmentScope'

describe('dashboards role/user widget settings schema — mass-assign scope', () => {
  // Zod v4 .uuid() requires versioned UUID (v1-v8 variant bits).
  const validRoleId = '11111111-1111-4111-8111-111111111111'
  const validUserId = '22222222-2222-4222-8222-222222222222'
  const foreignTenant = '33333333-3333-4333-8333-333333333333'
  const foreignOrg = '44444444-4444-4444-8444-444444444444'

  test('roleWidgetSettingsSchema strips tenantId/organizationId from body', () => {
    const result = roleWidgetSettingsSchema.safeParse({
      roleId: validRoleId,
      tenantId: foreignTenant,
      organizationId: foreignOrg,
      widgetIds: ['widget-a'],
    })
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data).not.toHaveProperty('tenantId')
    expect(result.data).not.toHaveProperty('organizationId')
    expect(result.data.widgetIds).toEqual(['widget-a'])
  })

  test('userWidgetSettingsSchema strips tenantId/organizationId from body', () => {
    const result = userWidgetSettingsSchema.safeParse({
      userId: validUserId,
      tenantId: foreignTenant,
      organizationId: foreignOrg,
      mode: 'override',
      widgetIds: ['widget-b'],
    })
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data).not.toHaveProperty('tenantId')
    expect(result.data).not.toHaveProperty('organizationId')
    expect(result.data.mode).toBe('override')
  })

  test('userWidgetSettingsSchema defaults mode to inherit', () => {
    const result = userWidgetSettingsSchema.safeParse({
      userId: validUserId,
      widgetIds: [],
    })
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.data.mode).toBe('inherit')
  })
})

describe('resolveWidgetAssignmentReadScope — GET scope hardening', () => {
  const callerTenant = '55555555-5555-4555-8555-555555555555'
  const callerOrg = '66666666-6666-4666-8666-666666666666'
  const foreignTenant = '77777777-7777-4777-8777-777777777777'
  const foreignOrg = '88888888-8888-4888-8888-888888888888'

  test('non-superadmin: query tenantId/organizationId are ignored, scope pinned to auth', () => {
    const scope = resolveWidgetAssignmentReadScope({
      auth: { tenantId: callerTenant, orgId: callerOrg },
      isSuperAdmin: false,
      queryTenantId: foreignTenant,
      queryOrganizationId: foreignOrg,
    })
    expect(scope).toEqual({ tenantId: callerTenant, organizationId: callerOrg })
  })

  test('non-superadmin with null auth org: scope is null, not query value', () => {
    const scope = resolveWidgetAssignmentReadScope({
      auth: { tenantId: callerTenant, orgId: null },
      isSuperAdmin: false,
      queryTenantId: foreignTenant,
      queryOrganizationId: foreignOrg,
    })
    expect(scope).toEqual({ tenantId: callerTenant, organizationId: null })
  })

  test('superadmin: query override is accepted', () => {
    const scope = resolveWidgetAssignmentReadScope({
      auth: { tenantId: callerTenant, orgId: callerOrg },
      isSuperAdmin: true,
      queryTenantId: foreignTenant,
      queryOrganizationId: foreignOrg,
    })
    expect(scope).toEqual({ tenantId: foreignTenant, organizationId: foreignOrg })
  })

  test('superadmin without query falls back to auth scope', () => {
    const scope = resolveWidgetAssignmentReadScope({
      auth: { tenantId: callerTenant, orgId: callerOrg },
      isSuperAdmin: true,
      queryTenantId: null,
      queryOrganizationId: null,
    })
    expect(scope).toEqual({ tenantId: callerTenant, organizationId: callerOrg })
  })

  test('superadmin with empty-string query falls back to auth scope', () => {
    const scope = resolveWidgetAssignmentReadScope({
      auth: { tenantId: callerTenant, orgId: callerOrg },
      isSuperAdmin: true,
      queryTenantId: '',
      queryOrganizationId: '',
    })
    expect(scope).toEqual({ tenantId: callerTenant, organizationId: callerOrg })
  })

  test('non-superadmin uses authorizedOrganizationId over raw home auth.orgId and still ignores query overrides', () => {
    const selectedOrg = '99999999-9999-4999-8999-999999999999'
    const scope = resolveWidgetAssignmentReadScope({
      auth: { tenantId: callerTenant, orgId: callerOrg },
      isSuperAdmin: false,
      queryTenantId: foreignTenant,
      queryOrganizationId: foreignOrg,
      authorizedOrganizationId: selectedOrg,
    })
    expect(scope).toEqual({ tenantId: callerTenant, organizationId: selectedOrg })
  })

  test('non-superadmin respects an explicit null authorizedOrganizationId instead of falling back to auth.orgId', () => {
    const scope = resolveWidgetAssignmentReadScope({
      auth: { tenantId: callerTenant, orgId: callerOrg },
      isSuperAdmin: false,
      authorizedOrganizationId: null,
    })
    expect(scope).toEqual({ tenantId: callerTenant, organizationId: null })
  })

  test('superadmin without query override falls back to authorizedOrganizationId', () => {
    const selectedOrg = '99999999-9999-4999-8999-999999999999'
    const scope = resolveWidgetAssignmentReadScope({
      auth: { tenantId: callerTenant, orgId: callerOrg },
      isSuperAdmin: true,
      authorizedOrganizationId: selectedOrg,
    })
    expect(scope).toEqual({ tenantId: callerTenant, organizationId: selectedOrg })
  })
})

describe('canAssignWidgetsInScope — org-scoped and tenant-wide write guard', () => {
  const tenantId = '55555555-5555-4555-8555-555555555555'
  const orgB = '66666666-6666-4666-8666-666666666666'
  const feature = 'dashboards.admin.assign-widgets'

  test('allows superadmin on tenant-wide and null-tenant scopes', async () => {
    const rbac = { resolveFeatureOrganizationAccess: jest.fn() }
    await expect(canAssignWidgetsInScope({
      rbac,
      userId: 'user-1',
      feature,
      scope: { tenantId: null, organizationId: null },
      isSuperAdmin: true,
    })).resolves.toBe(true)
    expect(rbac.resolveFeatureOrganizationAccess).not.toHaveBeenCalled()
  })

  test('denies even a superadmin when the feature is removed via ACL overrides', async () => {
    const spy = jest.spyOn(moduleOverrides, 'composeAclFeatureOverrides').mockReturnValue({
      [feature]: null,
    })
    try {
      await expect(canAssignWidgetsInScope({
        rbac: {},
        userId: 'user-1',
        feature,
        scope: { tenantId, organizationId: null },
        isSuperAdmin: true,
      })).resolves.toBe(false)

      await expect(canAssignWidgetsInScope({
        rbac: { loadAcl: jest.fn(async () => ({ isSuperAdmin: true, features: ['*'], organizations: null })) },
        userId: 'user-1',
        feature,
        scope: { tenantId, organizationId: orgB },
      })).resolves.toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  test('denies org-restricted non-superadmin on tenant-wide (organizationId: null) scope', async () => {
    const rbac = {
      resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: false })),
      userHasAllFeatures: jest.fn(async () => true),
    }
    await expect(canAssignWidgetsInScope({
      rbac,
      userId: 'user-1',
      feature,
      scope: { tenantId, organizationId: null },
      isSuperAdmin: false,
    })).resolves.toBe(false)
    expect(rbac.resolveFeatureOrganizationAccess).toHaveBeenCalledWith('user-1', [feature], { tenantId })
    expect(rbac.userHasAllFeatures).not.toHaveBeenCalled()
  })

  test('allows tenant-wide non-superadmin on organizationId: null when feature access is unrestricted', async () => {
    const rbac = {
      resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: true })),
    }
    await expect(canAssignWidgetsInScope({
      rbac,
      userId: 'user-1',
      feature,
      scope: { tenantId, organizationId: null },
      isSuperAdmin: false,
    })).resolves.toBe(true)
  })

  test('fails closed on organizationId: null when resolveFeatureOrganizationAccess is unavailable or tenantId is null', async () => {
    await expect(canAssignWidgetsInScope({
      rbac: { loadAcl: jest.fn(async () => ({ isSuperAdmin: false, features: [feature] })) },
      userId: 'user-1',
      feature,
      scope: { tenantId, organizationId: null },
    })).resolves.toBe(false)

    await expect(canAssignWidgetsInScope({
      rbac: { resolveFeatureOrganizationAccess: jest.fn(async () => ({ unrestricted: true })) },
      userId: 'user-1',
      feature,
      scope: { tenantId: null, organizationId: null },
    })).resolves.toBe(false)
  })

  test('delegates concrete organization checks to userHasAllFeatures when available', async () => {
    const rbac = {
      userHasAllFeatures: jest.fn(async () => true),
    }
    await expect(canAssignWidgetsInScope({
      rbac,
      userId: 'user-1',
      feature,
      scope: { tenantId, organizationId: orgB },
    })).resolves.toBe(true)
    expect(rbac.userHasAllFeatures).toHaveBeenCalledWith('user-1', [feature], { tenantId, organizationId: orgB })
  })

  test('falls back to acl organization allowlist when userHasAllFeatures is absent', async () => {
    const otherOrg = '88888888-8888-4888-8888-888888888888'
    await expect(canAssignWidgetsInScope({
      rbac: {},
      userId: 'user-1',
      feature,
      scope: { tenantId, organizationId: orgB },
      acl: { isSuperAdmin: false, features: [feature], organizations: [otherOrg] },
    })).resolves.toBe(false)

    await expect(canAssignWidgetsInScope({
      rbac: {},
      userId: 'user-1',
      feature,
      scope: { tenantId, organizationId: orgB },
      acl: { isSuperAdmin: false, features: [feature], organizations: [orgB] },
    })).resolves.toBe(true)
  })
})

describe('resolveWidgetAssignmentTargetAccess — null-tenant fail-open hardening', () => {
  const callerTenant = '55555555-5555-4555-8555-555555555555'
  const foreignTenant = '77777777-7777-4777-8777-777777777777'

  test('non-superadmin without a tenant scope is rejected, never allowed through', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: false,
      scopeTenantId: null,
      target: { tenantId: foreignTenant },
    })
    expect(access).toBe('forbidden')
  })

  test('non-superadmin without a tenant scope is rejected even for a tenant-less target', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: false,
      scopeTenantId: null,
      target: { tenantId: null },
    })
    expect(access).toBe('forbidden')
  })

  test('tenant-scoped caller cannot reach a target in another tenant', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: false,
      scopeTenantId: callerTenant,
      target: { tenantId: foreignTenant },
    })
    expect(access).toBe('not-found')
  })

  test('tenant-scoped caller reaches a target in its own tenant', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: false,
      scopeTenantId: callerTenant,
      target: { tenantId: callerTenant },
    })
    expect(access).toBe('allowed')
  })

  test('missing target is not-found rather than allowed', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: false,
      scopeTenantId: callerTenant,
      target: null,
    })
    expect(access).toBe('not-found')
  })

  test('superadmin without a tenant scope still reaches any tenant', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: true,
      scopeTenantId: null,
      target: { tenantId: foreignTenant },
    })
    expect(access).toBe('allowed')
  })

  test('superadmin pinned to a scope is still limited to that scope', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: true,
      scopeTenantId: callerTenant,
      target: { tenantId: foreignTenant },
    })
    expect(access).toBe('not-found')
  })
})

describe('resolveWidgetAssignmentTargetAccess — organization visibility', () => {
  const callerTenant = '55555555-5555-4555-8555-555555555555'
  const visibleOrg = '66666666-6666-4666-8666-666666666666'
  const hiddenOrg = '88888888-8888-4888-8888-888888888888'

  test('non-superadmin is forbidden from a target outside the allowed organizations', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: false,
      scopeTenantId: callerTenant,
      target: { tenantId: callerTenant, organizationId: hiddenOrg },
      allowedOrganizationIds: [visibleOrg],
    })
    expect(access).toBe('forbidden')
  })

  test('non-superadmin is forbidden from an organization-less target when visibility is restricted', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: false,
      scopeTenantId: callerTenant,
      target: { tenantId: callerTenant, organizationId: null },
      allowedOrganizationIds: [visibleOrg],
    })
    expect(access).toBe('forbidden')
  })

  test('non-superadmin reaches a target inside the allowed organizations', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: false,
      scopeTenantId: callerTenant,
      target: { tenantId: callerTenant, organizationId: visibleOrg },
      allowedOrganizationIds: [visibleOrg],
    })
    expect(access).toBe('allowed')
  })

  test('non-superadmin with an empty organization visibility list is forbidden', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: false,
      scopeTenantId: callerTenant,
      target: { tenantId: callerTenant, organizationId: visibleOrg },
      allowedOrganizationIds: [],
    })
    expect(access).toBe('forbidden')
  })

  test('unrestricted visibility keeps the tenant-only check', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: false,
      scopeTenantId: callerTenant,
      target: { tenantId: callerTenant, organizationId: hiddenOrg },
      allowedOrganizationIds: null,
    })
    expect(access).toBe('allowed')
  })

  test('superadmin ignores organization visibility', () => {
    const access = resolveWidgetAssignmentTargetAccess({
      isSuperAdmin: true,
      scopeTenantId: callerTenant,
      target: { tenantId: callerTenant, organizationId: hiddenOrg },
      allowedOrganizationIds: [visibleOrg],
    })
    expect(access).toBe('allowed')
  })
})

describe('resolveWidgetAssignmentRecordScope', () => {
  test('keys the record by the target user tenant and organization', () => {
    expect(resolveWidgetAssignmentRecordScope({
      tenantId: '55555555-5555-4555-8555-555555555555',
      organizationId: '66666666-6666-4666-8666-666666666666',
    })).toEqual({
      tenantId: '55555555-5555-4555-8555-555555555555',
      organizationId: '66666666-6666-4666-8666-666666666666',
    })
  })

  test('normalizes a missing tenant and organization to null', () => {
    expect(resolveWidgetAssignmentRecordScope({})).toEqual({ tenantId: null, organizationId: null })
  })
})
