/** @jest-environment node */

import { GET } from '../route'

const mockResolveOrgScope = jest.fn()
const mockResolveCredentials = jest.fn()
const mockBuildOAuthUrl = jest.fn()
const mockGetAdapter = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrgScope(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') {
        return {
          userHasAllFeatures: mockUserHasAllFeatures,
          resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess,
        }
      }
      if (token === 'integrationCredentialsService') return { resolve: mockResolveCredentials }
      return undefined
    },
  }),
}))

jest.mock('@open-mercato/shared/modules/integrations/types', () => ({
  getIntegration: () => ({ credentials: { fields: [{ key: 'clientSecret', required: true }] } }),
}))

jest.mock('../../../../../../lib/adapter-registry-singleton', () => ({
  getChannelAdapter: (provider: string) => mockGetAdapter(provider),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const HOME_ORG_ID = '22222222-2222-4222-8222-222222222222'
const SELECTED_ORG_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'

describe('GET /api/communication_channels/oauth/[provider]/status — selected organization scoping', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveCredentials.mockResolvedValue(null)
    mockGetAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      buildOAuthAuthorizeUrl: mockBuildOAuthUrl,
    })
  })

  it('uses validated selected organization for non-calendar status RBAC and credentials instead of home auth.orgId', async () => {
    mockResolveOrgScope.mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockResolveCredentials.mockImplementation(
      async (_integrationId: string, scope: { organizationId: string | null }) =>
        scope.organizationId === SELECTED_ORG_ID
          ? { clientId: 'org-b-client', clientSecret: 'org-b-secret' }
          : null,
    )

    const req = new Request('https://app.example.test/api/communication_channels/oauth/gmail/status', {
      headers: { cookie: `om_selected_org=${SELECTED_ORG_ID}` },
    })
    const res = await GET(req, {
      params: Promise.resolve({ provider: 'gmail' }),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ configured: true })
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      USER_ID,
      ['communication_channels.connect_user_channel'],
      { tenantId: TENANT_ID, organizationId: SELECTED_ORG_ID },
    )
    expect(mockResolveCredentials).toHaveBeenCalledWith('channel_gmail', {
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
      userId: null,
    })
  })

  it('does not leak home organization credentials when selected organization has no OAuth client configured', async () => {
    mockResolveOrgScope.mockResolvedValue({
      selectedId: SELECTED_ORG_ID,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockResolveCredentials.mockImplementation(
      async (_integrationId: string, scope: { organizationId: string | null }) =>
        scope.organizationId === HOME_ORG_ID
          ? { clientId: 'org-a-client', clientSecret: 'org-a-secret' }
          : null,
    )

    const req = new Request('https://app.example.test/api/communication_channels/oauth/gmail/status', {
      headers: { cookie: `om_selected_org=${SELECTED_ORG_ID}` },
    })
    const res = await GET(req, {
      params: Promise.resolve({ provider: 'gmail' }),
      auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ configured: false })
    expect(mockResolveCredentials).toHaveBeenNthCalledWith(1, 'channel_gmail', {
      tenantId: TENANT_ID,
      organizationId: SELECTED_ORG_ID,
      userId: null,
    })
    expect(mockResolveCredentials).toHaveBeenNthCalledWith(2, 'channel_gmail', {
      tenantId: TENANT_ID,
      organizationId: null,
      userId: null,
    })
  })

  it('rejects unauthorized or empty organization scopes with 403 before RBAC or credential lookup', async () => {
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [HOME_ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })

    const res = await GET(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/status', {
        headers: { cookie: `om_selected_org=${SELECTED_ORG_ID}` },
      }),
      {
        params: Promise.resolve({ provider: 'gmail' }),
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      },
    )

    expect(res.status).toBe(403)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    expect(mockResolveCredentials).not.toHaveBeenCalled()
  })

  it('fails closed with 403 for restricted-org non-calendar status when selectedId is null and home org is unpermitted', async () => {
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: [SELECTED_ORG_ID],
      allowedIds: [SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const res = await GET(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/status'),
      {
        params: Promise.resolve({ provider: 'gmail' }),
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      },
    )

    expect(res.status).toBe(403)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    expect(mockResolveCredentials).not.toHaveBeenCalled()
  })

  it('keeps unrestricted All organizations messaging status in profile (null) scope', async () => {
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    const res = await GET(
      new Request('https://app.example.test/api/communication_channels/oauth/ms365/status'),
      {
        params: Promise.resolve({ provider: 'ms365' }),
        auth: {
          sub: USER_ID,
          tenantId: TENANT_ID,
          orgId: null,
          actorOrgId: HOME_ORG_ID,
          actorTenantId: TENANT_ID,
        } as never,
      },
    )

    expect(res.status).toBe(200)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      USER_ID,
      ['communication_channels.connect_user_channel'],
      { tenantId: TENANT_ID, organizationId: null },
    )
    expect(mockResolveCredentials).toHaveBeenCalledWith('channel_ms365', {
      tenantId: TENANT_ID,
      organizationId: null,
      userId: null,
    })
  })

  it('keeps unrestricted non-superadmin All organizations messaging status in profile (null) scope even when auth.orgId is set', async () => {
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })

    const res = await GET(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/status', {
        headers: { cookie: 'om_selected_org=__all__' },
      }),
      {
        params: Promise.resolve({ provider: 'gmail' }),
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      },
    )

    expect(res.status).toBe(200)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(
      USER_ID,
      ['communication_channels.connect_user_channel'],
      { tenantId: TENANT_ID, organizationId: null },
    )
    expect(mockResolveCredentials).toHaveBeenCalledWith('channel_gmail', {
      tenantId: TENANT_ID,
      organizationId: null,
      userId: null,
    })
  })

  it('fails closed with 403 for restricted multi-org callers when selectedId is null without falling back to home auth.orgId', async () => {
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      allowedIds: [HOME_ORG_ID, SELECTED_ORG_ID],
      tenantId: TENANT_ID,
    })

    const res = await GET(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/status'),
      {
        params: Promise.resolve({ provider: 'gmail' }),
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      },
    )

    expect(res.status).toBe(403)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    expect(mockResolveCredentials).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on explicitly empty organization scope and missing scope tenantId', async () => {
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_ID,
    })
    const emptyRes = await GET(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/status'),
      {
        params: Promise.resolve({ provider: 'gmail' }),
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      },
    )
    expect(emptyRes.status).toBe(403)

    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: HOME_ORG_ID,
      filterIds: [HOME_ORG_ID],
      allowedIds: [HOME_ORG_ID],
      tenantId: null,
    })
    const missingTenantRes = await GET(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/status'),
      {
        params: Promise.resolve({ provider: 'gmail' }),
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: HOME_ORG_ID },
      },
    )
    expect(missingTenantRes.status).toBe(403)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
    expect(mockResolveCredentials).not.toHaveBeenCalled()
  })

  it('denies org-less status when adapter requires extra features that are not unrestricted tenant-wide', async () => {
    mockGetAdapter.mockReturnValue({
      providerKey: 'google_calendar',
      channelType: 'calendar',
      requiredConnectFeatures: ['calendar_sync.connect'],
      buildOAuthAuthorizeUrl: mockBuildOAuthUrl,
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveFeatureOrganizationAccess.mockResolvedValueOnce({ unrestricted: false })

    const res = await GET(
      new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/status', {
        headers: { cookie: 'om_selected_org=__all__' },
      }),
      {
        params: Promise.resolve({ provider: 'google_calendar' }),
        auth: { sub: USER_ID, tenantId: TENANT_ID, orgId: null },
      },
    )

    expect(res.status).toBe(403)
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      USER_ID,
      ['calendar_sync.connect'],
      { tenantId: TENANT_ID },
    )
    expect(mockResolveCredentials).not.toHaveBeenCalled()
  })
})
