/** @jest-environment node */

const mockResolveOrganizationScopeForRequest = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) =>
    mockResolveOrganizationScopeForRequest(...args),
}))

import {
  resolveOAuthActiveOrganizationId,
  resolveValidatedOrganizationScopeForOAuth,
} from '../oauth-org-scope'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '11111111-1111-4111-8111-111111111199'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

const container = {
  resolve: jest.fn(() => undefined),
} as never

function makeRequest(cookie?: string): Request {
  return new Request('https://app.example.test/api/communication_channels/oauth/gmail/status', {
    headers: cookie ? { cookie } : undefined,
  })
}

describe('oauth-org-scope', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns the validated selected organization without falling back to home auth.orgId', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: OTHER_ORG_ID,
      filterIds: [OTHER_ORG_ID],
      allowedIds: [HOME_ORG_ID, OTHER_ORG_ID],
      tenantId: TENANT_ID,
    })

    const validated = await resolveValidatedOrganizationScopeForOAuth({
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      request: makeRequest(`om_selected_org=${OTHER_ORG_ID}`),
    })

    expect(validated.rejected).toBe(false)
    expect(validated.empty).toBe(false)
    expect(validated.isAllOrganizations).toBe(false)
    expect(validated.isUnrestrictedAllOrganizations).toBe(false)
    expect(validated.organizationId).toBe(OTHER_ORG_ID)
    expect(resolveOAuthActiveOrganizationId(validated, 'email')).toBe(OTHER_ORG_ID)
    expect(resolveOAuthActiveOrganizationId(validated, 'calendar')).toBe(OTHER_ORG_ID)
  })

  it('keeps messaging OAuth in null scope under unrestricted All organizations even when auth.orgId is populated', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    const validated = await resolveValidatedOrganizationScopeForOAuth({
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      request: makeRequest('om_selected_org=__all__'),
    })

    expect(validated.rejected).toBe(false)
    expect(validated.empty).toBe(false)
    expect(validated.isAllOrganizations).toBe(true)
    expect(validated.isUnrestrictedAllOrganizations).toBe(true)
    expect(resolveOAuthActiveOrganizationId(validated, 'email')).toBeNull()
    expect(resolveOAuthActiveOrganizationId(validated, 'calendar')).toBe(HOME_ORG_ID)
  })

  it('never falls back to home auth.orgId for restricted multi-org callers when selectedId is null', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [HOME_ORG_ID, OTHER_ORG_ID],
      allowedIds: [HOME_ORG_ID, OTHER_ORG_ID],
      tenantId: TENANT_ID,
    })

    const validated = await resolveValidatedOrganizationScopeForOAuth({
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      request: makeRequest(),
    })

    expect(validated.rejected).toBe(false)
    expect(validated.empty).toBe(false)
    expect(validated.isAllOrganizations).toBe(true)
    expect(validated.isUnrestrictedAllOrganizations).toBe(false)
    expect(validated.organizationId).toBeNull()
    expect(resolveOAuthActiveOrganizationId(validated, 'email')).toBeNull()
    expect(resolveOAuthActiveOrganizationId(validated, 'calendar')).toBeNull()
  })

  it('marks explicitly empty organization scopes as empty', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_ID,
    })

    const validated = await resolveValidatedOrganizationScopeForOAuth({
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      request: makeRequest(),
    })

    expect(validated.empty).toBe(true)
    expect(validated.rejected).toBe(false)
    expect(validated.organizationId).toBeNull()
    expect(validated.isUnrestrictedAllOrganizations).toBe(false)
  })

  it.each([
    { label: 'selectionRejected', scope: { selectedId: null, filterIds: [], allowedIds: [HOME_ORG_ID], tenantId: TENANT_ID, selectionRejected: true } },
    { label: 'missing scope tenantId', scope: { selectedId: HOME_ORG_ID, filterIds: [HOME_ORG_ID], allowedIds: [HOME_ORG_ID], tenantId: null } },
    { label: 'mismatched scope tenantId', scope: { selectedId: HOME_ORG_ID, filterIds: [HOME_ORG_ID], allowedIds: [HOME_ORG_ID], tenantId: OTHER_TENANT_ID } },
    { label: 'selectedId outside allowedIds', scope: { selectedId: OTHER_ORG_ID, filterIds: [HOME_ORG_ID], allowedIds: [HOME_ORG_ID], tenantId: TENANT_ID } },
  ])('fails closed as rejected on $label', async ({ scope }) => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue(scope)

    const validated = await resolveValidatedOrganizationScopeForOAuth({
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      request: makeRequest(),
    })

    expect(validated.rejected).toBe(true)
    expect(validated.organizationId).toBeNull()
    expect(validated.isOrganizationPermitted(HOME_ORG_ID)).toBe(false)
  })

  it('treats whitespace-only selectedId as no concrete selection and fails closed for restricted scopes', async () => {
    mockResolveOrganizationScopeForRequest.mockResolvedValue({
      selectedId: '   ',
      filterIds: [HOME_ORG_ID],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
    })

    const validated = await resolveValidatedOrganizationScopeForOAuth({
      container,
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      request: makeRequest(),
    })

    expect(validated.rejected).toBe(false)
    expect(validated.isAllOrganizations).toBe(true)
    expect(validated.isUnrestrictedAllOrganizations).toBe(false)
    expect(validated.organizationId).toBeNull()
  })
})
