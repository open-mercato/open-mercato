import { buildRunListFilter, canAccessRunScope, hasAccessToAllOrganizations, resolveTargetTenantId, type DataExitAccessContext } from '../lib/access'

const TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222'
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const TENANT_ORGS = [ORG_A, ORG_B]

function ctx(overrides: Partial<DataExitAccessContext> = {}): DataExitAccessContext {
  return { tenantId: TENANT, isSuperAdmin: false, allowedOrganizationIds: null, ...overrides }
}

describe('canAccessRunScope', () => {
  it('hides another tenant run from a non-superadmin', () => {
    expect(canAccessRunScope({ tenantId: OTHER_TENANT, organizationId: ORG_A }, ctx(), TENANT_ORGS)).toBe(false)
  })

  it('hides an organization run outside the caller organization access', () => {
    expect(
      canAccessRunScope({ tenantId: TENANT, organizationId: ORG_B }, ctx({ allowedOrganizationIds: [ORG_A] }), TENANT_ORGS),
    ).toBe(false)
  })

  it('shows an organization run inside the caller organization access', () => {
    expect(
      canAccessRunScope({ tenantId: TENANT, organizationId: ORG_A }, ctx({ allowedOrganizationIds: [ORG_A] }), TENANT_ORGS),
    ).toBe(true)
  })

  it('requires access to every organization for a tenant-scope run', () => {
    expect(canAccessRunScope({ tenantId: TENANT }, ctx({ allowedOrganizationIds: [ORG_A] }), TENANT_ORGS)).toBe(false)
    expect(canAccessRunScope({ tenantId: TENANT }, ctx({ allowedOrganizationIds: TENANT_ORGS }), TENANT_ORGS)).toBe(true)
    expect(canAccessRunScope({ tenantId: TENANT }, ctx(), TENANT_ORGS)).toBe(true)
  })

  it('fails closed for an explicit empty allowlist even when there are no organizations', () => {
    expect(hasAccessToAllOrganizations(ctx({ allowedOrganizationIds: [] }), [])).toBe(false)
  })

  it('lets superadmin see every run', () => {
    expect(canAccessRunScope({ tenantId: OTHER_TENANT }, ctx({ isSuperAdmin: true, tenantId: null }), [])).toBe(true)
  })
})

describe('buildRunListFilter', () => {
  it('pins non-superadmin lists to the caller tenant and organizations', () => {
    expect(buildRunListFilter(ctx({ allowedOrganizationIds: [ORG_A] }), TENANT_ORGS)).toEqual({
      tenantId: TENANT,
      organizationId: { $in: [ORG_A] },
    })
  })

  it('returns a tenant filter for callers with access to all organizations', () => {
    expect(buildRunListFilter(ctx(), TENANT_ORGS)).toEqual({
      tenantId: TENANT,
      $or: [{ organizationId: null }, { organizationId: { $in: TENANT_ORGS } }],
    })
  })

  it('returns null when the caller has no tenant or no organizations', () => {
    expect(buildRunListFilter(ctx({ tenantId: null }), TENANT_ORGS)).toBeNull()
    expect(buildRunListFilter(ctx({ allowedOrganizationIds: [] }), TENANT_ORGS)).toBeNull()
  })

  it('returns an unrestricted filter for superadmin', () => {
    expect(buildRunListFilter(ctx({ isSuperAdmin: true }), TENANT_ORGS)).toEqual({})
  })
})

describe('resolveTargetTenantId', () => {
  it('pins non-superadmin callers to their own tenant', () => {
    expect(resolveTargetTenantId(OTHER_TENANT, ctx())).toBeNull()
    expect(resolveTargetTenantId(undefined, ctx())).toBe(TENANT)
  })

  it('lets superadmin pick another tenant', () => {
    expect(resolveTargetTenantId(OTHER_TENANT, ctx({ isSuperAdmin: true }))).toBe(OTHER_TENANT)
  })
})
