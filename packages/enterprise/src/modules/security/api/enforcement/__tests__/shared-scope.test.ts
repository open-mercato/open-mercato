import { enforceTenantSelection, resolveIsSuperAdmin } from '@open-mercato/core/modules/auth/lib/tenantAccess'
import { EnforcementScope } from '../../../data/entities'
import { assertActorOwnsEnforcementScope, type EnforcementRequestContext } from '../_shared'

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
