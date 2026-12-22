/** @jest-environment node */
const mockGetCustomerAuthFromRequest = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockApprovalService = { getApproval: jest.fn() }
const mockEm = { requestScoped: true }

jest.mock('@open-mercato/core/modules/customer_accounts/lib/customerAuth', () => ({
  getCustomerAuthFromRequest: (...args: unknown[]) => mockGetCustomerAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/security/enabledModulesRegistry', () => ({
  ...jest.requireActual('@open-mercato/shared/security/enabledModulesRegistry'),
  hasEnabledModulesRegistry: jest.fn(() => false),
  isModuleEnabled: jest.fn(() => true),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (key: string) => {
      if (key === 'customerRbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
      if (key === 'em') return mockEm
      if (key === 'customerPurchaseApprovalService') return mockApprovalService
      throw new Error(`[internal] unexpected key ${key}`)
    },
  })),
}))

import { hasEnabledModulesRegistry, isModuleEnabled } from '@open-mercato/shared/security/enabledModulesRegistry'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import type { EntityManager } from '@mikro-orm/postgresql'
import { CustomerRbacService } from '@open-mercato/core/modules/customer_accounts/services/customerRbacService'
import { PORTAL_APPROVAL_VIEW_FEATURE, resolvePortalApprovalContext } from '../portalApprovalAuth'
import { PORTAL_APPROVAL_DECIDE_FEATURE } from '../approvalPortalAudience'

const translate = (key: string, fallback?: string) => fallback ?? key
const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const COMPANY_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

function customerAuth(overrides: Record<string, unknown> = {}) {
  return {
    sub: USER_ID,
    type: 'customer',
    tenantId: TENANT_ID,
    orgId: ORG_ID,
    customerEntityId: COMPANY_ID,
    resolvedFeatures: [],
    isPortalAdmin: false,
    ...overrides,
  }
}

function request() {
  return new Request('https://shop.example.com/api/customer_groups/portal/approvals')
}

beforeEach(() => {
  jest.clearAllMocks()
  ;(hasEnabledModulesRegistry as jest.Mock).mockReturnValue(false)
  ;(isModuleEnabled as jest.Mock).mockReturnValue(true)
})

describe('resolvePortalApprovalContext', () => {
  it('answers 401 without a customer session', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(null)
    const result = await resolvePortalApprovalContext(request(), PORTAL_APPROVAL_VIEW_FEATURE, translate, await createRequestContainer())
    expect(result).toBeInstanceOf(Response)
    expect((result as Response).status).toBe(401)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
  })

  it('answers 401 without reading a session when customer_accounts is disabled', async () => {
    ;(hasEnabledModulesRegistry as jest.Mock).mockReturnValue(true)
    ;(isModuleEnabled as jest.Mock).mockReturnValue(false)
    mockGetCustomerAuthFromRequest.mockResolvedValue(customerAuth())
    const result = await resolvePortalApprovalContext(request(), PORTAL_APPROVAL_VIEW_FEATURE, translate, await createRequestContainer())
    expect((result as Response).status).toBe(401)
    expect(isModuleEnabled).toHaveBeenCalledWith('customer_accounts')
    expect(mockGetCustomerAuthFromRequest).not.toHaveBeenCalled()
  })

  it('answers 403 without the required portal feature', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(customerAuth())
    mockUserHasAllFeatures.mockResolvedValue(false)
    const result = await resolvePortalApprovalContext(request(), PORTAL_APPROVAL_DECIDE_FEATURE, translate, await createRequestContainer())
    expect((result as Response).status).toBe(403)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(USER_ID, [PORTAL_APPROVAL_DECIDE_FEATURE], {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  })

  it('answers 403 noCompanyAssociation for a user without a company', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(customerAuth({ customerEntityId: null }))
    mockUserHasAllFeatures.mockResolvedValue(true)
    const result = (await resolvePortalApprovalContext(request(), PORTAL_APPROVAL_VIEW_FEATURE, translate, await createRequestContainer())) as Response
    expect(result.status).toBe(403)
    await expect(result.json()).resolves.toEqual({ error: 'Your account is not linked to a company.' })
  })

  it('builds the principal from the session and asks the RBAC service whether the caller can decide', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(customerAuth())
    mockUserHasAllFeatures.mockImplementation(async (_userId: string, features: string[]) =>
      !features.includes(PORTAL_APPROVAL_DECIDE_FEATURE),
    )
    const result = await resolvePortalApprovalContext(request(), PORTAL_APPROVAL_VIEW_FEATURE, translate, await createRequestContainer())
    expect(result).not.toBeInstanceOf(Response)
    if (result instanceof Response) return
    expect(result.principal).toEqual({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      customerEntityId: COMPANY_ID,
      customerUserId: USER_ID,
      canDecide: false,
    })
    expect(result.approvalService).toBe(mockApprovalService)
    expect(result.em).toBe(mockEm)
  })

  it.each([
    ['a wildcard grant', { isPortalAdmin: false, features: ['customer_groups.portal.*'] }],
    ['a portal admin without explicit features', { isPortalAdmin: true, features: [] }],
  ])('lets %s decide, because the RBAC service resolves wildcards and portal admins', async (_label, acl) => {
    const rbac = new CustomerRbacService({} as EntityManager)
    jest.spyOn(rbac, 'loadAcl').mockResolvedValue(acl)
    mockUserHasAllFeatures.mockImplementation((userId: string, features: string[], scope: { tenantId: string; organizationId: string }) =>
      rbac.userHasAllFeatures(userId, features, scope),
    )
    mockGetCustomerAuthFromRequest.mockResolvedValue(customerAuth({ resolvedFeatures: [], isPortalAdmin: acl.isPortalAdmin }))
    const result = await resolvePortalApprovalContext(request(), PORTAL_APPROVAL_VIEW_FEATURE, translate, await createRequestContainer())
    expect(result).not.toBeInstanceOf(Response)
    if (!(result instanceof Response)) expect(result.principal.canDecide).toBe(true)
  })

  it('refuses a session whose resolvedFeatures list the feature when the RBAC service does not grant it', async () => {
    mockGetCustomerAuthFromRequest.mockResolvedValue(customerAuth({ resolvedFeatures: [PORTAL_APPROVAL_VIEW_FEATURE] }))
    mockUserHasAllFeatures.mockResolvedValue(false)
    const result = await resolvePortalApprovalContext(request(), PORTAL_APPROVAL_VIEW_FEATURE, translate, await createRequestContainer())
    expect((result as Response).status).toBe(403)
  })
})
