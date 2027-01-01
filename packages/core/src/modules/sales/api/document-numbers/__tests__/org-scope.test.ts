import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import {
  isSelectionRejectedByFeatureScope,
  resolveOrganizationScopeForRequest,
} from '@open-mercato/core/modules/directory/utils/organizationScope'
import { POST } from '../route'

const mockResolveAncestorIds = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockGenerate = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'organizationHierarchyService') return { resolveAncestorIds: mockResolveAncestorIds }
      if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
      if (token === 'salesDocumentNumberGenerator') return { generate: mockGenerate }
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

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const FOREIGN_TENANT_ID = '99999999-9999-4999-8999-999999999999'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444'

function makeRequest(bodyOverrides: Record<string, unknown> = {}, cookie?: string) {
  return new Request('http://localhost/api/sales/document-numbers', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({
      kind: 'order',
      ...bodyOverrides,
    }),
  })
}

describe('POST /api/sales/document-numbers authorized organization scope', () => {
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
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockResolveAncestorIds.mockResolvedValue([])
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockGenerate.mockResolvedValue({ number: 'ORD-001', format: 'ORD-{seq}', sequence: 1 })
  })

  it.each([
    ['null auth', null],
    ['missing sub', { sub: '', tenantId: TENANT_ID, orgId: HOME_ORG_ID }],
    ['missing tenantId for non-superadmin', { sub: 'user-1', tenantId: null, orgId: HOME_ORG_ID }],
  ])('returns 401 for %s', async (_label, authValue) => {
    jest.mocked(getAuthFromRequest).mockResolvedValue(authValue as never)

    const response = await POST(makeRequest())

    expect(response.status).toBe(401)
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required when no single organization is resolved (never falls back to auth.orgId)', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      allowedIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const response = await POST(makeRequest())

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'organization_scope_required' })
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('returns 400 organization_scope_required on explicit __all__ cookie', async () => {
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
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it.each([
    ['empty allowedIds', { selectedId: null, filterIds: [], allowedIds: [], tenantId: TENANT_ID }],
    ['empty filterIds', { selectedId: SELECTED_ORG_ID, filterIds: [], allowedIds: [SELECTED_ORG_ID], tenantId: TENANT_ID }],
    ['selectedId outside allowedIds', { selectedId: OTHER_ORG_ID, filterIds: [OTHER_ORG_ID], allowedIds: [SELECTED_ORG_ID], tenantId: TENANT_ID }],
    ['cross-tenant scope for non-superadmin', { selectedId: SELECTED_ORG_ID, filterIds: [SELECTED_ORG_ID], allowedIds: [SELECTED_ORG_ID], tenantId: FOREIGN_TENANT_ID }],
  ])('returns 403 for %s', async (_label, scopeValue) => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue(scopeValue)

    const response = await POST(makeRequest())

    expect(response.status).toBe(403)
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('returns 403 when selection is rejected by feature scope', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })
    jest.mocked(isSelectionRejectedByFeatureScope).mockReturnValue(true)

    const response = await POST(makeRequest({}, `om_selected_org=${SELECTED_ORG_ID}`))

    expect(response.status).toBe(403)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('returns 422 organization_selection_invalid on stale selection without clearing cookie on POST', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const response = await POST(makeRequest({}, `om_selected_org=${OTHER_ORG_ID}`))

    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ code: 'organization_selection_invalid' })
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it.each([
    ['unauthorized body organizationId (home org not in allowedIds)', { organizationId: HOME_ORG_ID }, 403],
    ['unauthorized body organization_id', { organization_id: HOME_ORG_ID }, 403],
    ['mismatched body tenantId', { tenantId: FOREIGN_TENANT_ID }, 403],
    ['mismatched body tenant_id', { tenant_id: FOREIGN_TENANT_ID }, 403],
    ['non-string organizationId', { organizationId: 99 }, 400],
    ['blank organizationId', { organizationId: '   ' }, 400],
    ['non-string tenantId', { tenantId: [] }, 400],
    ['conflicting organizationId and organization_id', { organizationId: SELECTED_ORG_ID, organization_id: HOME_ORG_ID }, 400],
  ])('rejects body with %s (%i)', async (_label, bodyOverrides, expectedStatus) => {
    const response = await POST(makeRequest(bodyOverrides))

    expect(response.status).toBe(expectedStatus)
    expect(mockResolveAncestorIds).not.toHaveBeenCalled()
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('rejects snake_case organization_id targeting another allowed organization when camelCase organizationId is omitted or null', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    const omittedRes = await POST(makeRequest({ organization_id: OTHER_ORG_ID }))
    expect(omittedRes.status).toBe(403)

    const nullCamelRes = await POST(makeRequest({ organizationId: null, organization_id: OTHER_ORG_ID }))
    expect(nullCamelRes.status).toBe(403)

    expect(mockResolveAncestorIds).not.toHaveBeenCalled()
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('rejects snake_case tenant_id targeting another tenant when camelCase tenantId is null even for superadmin', async () => {
    jest.mocked(getAuthFromRequest).mockResolvedValue({
      sub: 'super-1',
      tenantId: TENANT_ID,
      orgId: HOME_ORG_ID,
      isSuperAdmin: true,
    })
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    const response = await POST(makeRequest({ tenantId: null, tenant_id: FOREIGN_TENANT_ID }))

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'You are not allowed to target this tenant.' })
    expect(mockResolveAncestorIds).not.toHaveBeenCalled()
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('preserves the tenant_forbidden error message when a non-superadmin targets a foreign tenantId alongside a foreign organizationId', async () => {
    const response = await POST(makeRequest({ tenantId: FOREIGN_TENANT_ID, organizationId: OTHER_ORG_ID }))

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'You are not allowed to target this tenant.' })
    expect(mockResolveAncestorIds).not.toHaveBeenCalled()
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('preserves the tenant_forbidden error message when a non-superadmin targets a foreign tenantId', async () => {
    const response = await POST(makeRequest({ tenantId: FOREIGN_TENANT_ID }))

    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({ error: 'You are not allowed to target this tenant.' })
    expect(mockResolveAncestorIds).not.toHaveBeenCalled()
    expect(mockGenerate).not.toHaveBeenCalled()
  })

  it('generates number in the authorized selected organization rather than raw auth.orgId', async () => {
    jest.mocked(resolveOrganizationScopeForRequest).mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: null,
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const response = await POST(makeRequest())

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ number: 'ORD-001', format: 'ORD-{seq}', sequence: 1 })
    expect(mockResolveAncestorIds).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
    })
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      'user-1',
      ['sales.orders.manage', 'sales.documents.number.edit'],
      { tenantId: TENANT_ID, organizationId: SELECTED_ORG_ID },
    )
    expect(mockGenerate).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, organizationId: SELECTED_ORG_ID }),
    )
  })
})
