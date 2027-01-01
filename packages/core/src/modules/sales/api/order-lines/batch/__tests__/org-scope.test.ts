import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { POST } from '../route'

const mockCommandBus = { execute: jest.fn() }
const mockRbacService = { getGrantedFeatures: jest.fn(async () => ['sales.orders.manage']) }

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'commandBus') return mockCommandBus
      if (token === 'rbacService') return mockRbacService
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: jest.fn(),
  isSelectionRejectedByFeatureScope: jest.fn(() => false),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback?: string) => fallback ?? _key,
  })),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-store', () => ({
  getAllMutationGuardInstances: jest.fn(() => []),
}))

jest.mock('@open-mercato/shared/lib/crud/mutation-guard-registry', () => {
  const actual = jest.requireActual('@open-mercato/shared/lib/crud/mutation-guard-registry')
  return { ...actual, bridgeLegacyGuard: jest.fn(() => null) }
})

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444'
const ORDER_ID = '55555555-5555-4555-8555-555555555555'
const LINE_ID = '66666666-6666-4666-8666-666666666666'

function makeRequest(bodyOverrides: Record<string, unknown> = {}, cookie?: string) {
  return new Request('http://localhost/api/sales/order-lines/batch', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({
      orderId: ORDER_ID,
      lines: [{ name: 'Line A', currencyCode: 'USD', quantity: 1, unitPriceNet: 10, unitPriceGross: 12 }],
      ...bodyOverrides,
    }),
  })
}

describe('POST /api/sales/order-lines/batch authorized organization scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(false)
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'user-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
    })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockCommandBus.execute.mockResolvedValue({ result: { orderId: ORDER_ID, lineIds: [LINE_ID] } })
  })

  it.each([
    ['null auth', null],
    ['missing sub', { sub: '', tenantId: TENANT_ID, orgId: HOME_ORG_ID }],
    ['missing tenantId for non-superadmin', { sub: 'user-1', tenantId: null, orgId: HOME_ORG_ID }],
  ])('returns 401 for %s', async (_label, authValue) => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(authValue as never)

    const response = await POST(makeRequest())

    expect(response.status).toBe(401)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when scope is unresolved without falling back to auth.orgId', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: null,
    })

    const response = await POST(makeRequest())

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when no single organization is selected (never falls back to auth.orgId)', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      allowedIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const response = await POST(makeRequest())

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required on explicit __all__ cookie even for superadmin', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'super-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    const response = await POST(makeRequest({}, 'om_selected_org=__all__'))

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['explicitly empty allowedIds', { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID }],
    ['explicitly empty filterIds', { selectedId: SELECTED_ORG_ID, filterIds: [], allowedIds: [SELECTED_ORG_ID], tenantId: TENANT_ID }],
    ['selectedId outside allowedIds', { selectedId: OTHER_ORG_ID, filterIds: [OTHER_ORG_ID], allowedIds: [SELECTED_ORG_ID], tenantId: TENANT_ID }],
    ['cross-tenant scope for non-superadmin', { selectedId: SELECTED_ORG_ID, filterIds: [SELECTED_ORG_ID], allowedIds: [SELECTED_ORG_ID], tenantId: FOREIGN_TENANT_ID }],
  ])('returns 403 for %s', async (_label, scopeValue) => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(scopeValue)

    const response = await POST(makeRequest())

    expect(response.status).toBe(403)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 403 when selection is rejected by feature scope', async () => {
    const scope = {
      selectedId: null,
      filterIds: [],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    }
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(scope)
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(true)

    const response = await POST(makeRequest({}, `om_selected_org=${SELECTED_ORG_ID}`))

    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid on stale selection without clearing cookie on POST', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const response = await POST(makeRequest({}, `om_selected_org=${OTHER_ORG_ID}`))

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it.each([
    ['mismatched organizationId (even if home/allowed org)', { organizationId: HOME_ORG_ID }, 403],
    ['mismatched organization_id', { organization_id: HOME_ORG_ID }, 403],
    ['mismatched tenantId', { tenantId: FOREIGN_TENANT_ID }, 403],
    ['mismatched tenant_id', { tenant_id: FOREIGN_TENANT_ID }, 403],
    ['non-string organizationId', { organizationId: 12345 }, 400],
    ['blank organizationId', { organizationId: '   ' }, 400],
    ['non-string tenantId', { tenantId: { id: TENANT_ID } }, 400],
    ['blank tenant_id', { tenant_id: '' }, 400],
  ])('rejects body with %s (%i)', async (_label, bodyOverrides, expectedStatus) => {
    const response = await POST(makeRequest(bodyOverrides))

    expect(response.status).toBe(expectedStatus)
    expect(mockCommandBus.execute).not.toHaveBeenCalled()
  })

  it('uses authorized selected organization and never falls back to raw auth.orgId', async () => {
    const response = await POST(makeRequest({ organizationId: `  ${SELECTED_ORG_ID}  ` }))

    expect(response.status).toBe(200)
    expect(mockCommandBus.execute).toHaveBeenCalledWith(
      'sales.orders.lines.upsert_many',
      expect.objectContaining({
        input: {
          body: expect.objectContaining({
            orderId: ORDER_ID,
            organizationId: SELECTED_ORG_ID,
            tenantId: TENANT_ID,
          }),
        },
        ctx: expect.objectContaining({
          selectedOrganizationId: SELECTED_ORG_ID,
          organizationIds: [SELECTED_ORG_ID],
          auth: expect.objectContaining({
            tenantId: TENANT_ID,
            orgId: SELECTED_ORG_ID,
          }),
        }),
      }),
    )
  })
})
