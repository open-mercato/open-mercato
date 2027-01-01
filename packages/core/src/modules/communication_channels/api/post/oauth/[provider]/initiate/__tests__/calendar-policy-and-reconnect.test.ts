/** @jest-environment node */

import { POST } from '../route'
import { decryptOAuthState } from '../../../../../../lib/oauth-state'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrgScope = jest.fn()
const mockResolveOAuthClientCredentials = jest.fn()
const mockGetChannelAdapter = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()
const mockIsEnabled = jest.fn()
const mockBuildOAuthAuthorizeUrl = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrgScope(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') {
        return {
          userHasAllFeatures: mockUserHasAllFeatures,
          resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess,
        }
      }
      if (token === 'integrationStateService') return { isEnabled: mockIsEnabled }
      if (token === 'integrationCredentialsService') return { resolve: jest.fn() }
      if (token === 'em') return { fork: () => ({}) }
      return null
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../../../../../lib/adapter-registry-singleton', () => ({
  getChannelAdapter: (...args: unknown[]) => mockGetChannelAdapter(...args),
}))

jest.mock('../../../../../../lib/oauth-client-config', () => ({
  resolveOAuthClientCredentials: (...args: unknown[]) => mockResolveOAuthClientCredentials(...args),
}))

jest.mock('@open-mercato/shared/lib/url', () => ({
  toAbsoluteUrl: (_req: unknown, path: string) => `https://app.example.test${path}`,
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_USER_ID = '55555555-5555-4555-8555-555555555555'
const CHANNEL_ID = '66666666-6666-4666-8666-666666666666'

function parseStateCookie(setCookie: string | null): string {
  const match = (setCookie ?? '').match(/om_cc_oauth_state=([^;]+)/)
  return match ? decodeURIComponent(match[1]) : ''
}

describe('POST /api/communication_channels/oauth/[provider]/initiate — calendar policy & reconnect binding', () => {
  const prevSecret = process.env.OM_HUB_OAUTH_STATE_KEY

  beforeAll(() => {
    process.env.OM_HUB_OAUTH_STATE_KEY = 'calendar-initiate-test-secret-0123456789'
  })

  afterAll(() => {
    if (prevSecret !== undefined) process.env.OM_HUB_OAUTH_STATE_KEY = prevSecret
    else delete process.env.OM_HUB_OAUTH_STATE_KEY
  })

  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: ORG_ID,
      filterIds: [ORG_ID],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'google_calendar',
      channelType: 'calendar',
      requiredConnectFeatures: ['calendar_sync.connect'],
      oauthClientFallbackProviderKeys: ['gmail'],
      buildOAuthAuthorizeUrl: mockBuildOAuthAuthorizeUrl,
    })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockIsEnabled.mockResolvedValue(true)
    mockResolveOAuthClientCredentials.mockResolvedValue({
      clientId: 'gcal-client-id',
      clientSecret: 'gcal-client-secret',
    })
    mockBuildOAuthAuthorizeUrl.mockResolvedValue({
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=s',
    })
  })

  it('keeps messaging OAuth in the profile scope under All organizations', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID, tenantId: TENANT_ID, orgId: null, actorOrgId: ORG_ID, actorTenantId: TENANT_ID,
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null, filterIds: null, allowedIds: null, tenantId: TENANT_ID,
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'ms365', channelType: 'email', buildOAuthAuthorizeUrl: mockBuildOAuthAuthorizeUrl,
    })
    const response = await POST(new Request('https://app.example.test/api/communication_channels/oauth/ms365/initiate', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }), { params: { provider: 'ms365' } })
    expect(response.status).toBe(200)
    expect(decryptOAuthState(parseStateCookie(response.headers.get('set-cookie'))).organizationId).toBeNull()
  })

  it('denies direct calendar OAuth initiate when caller lacks calendar_sync.connect', async () => {
    mockUserHasAllFeatures.mockResolvedValue(false)
    const req = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ returnUrl: '/backend/profile/calendar-sync' }),
    })

    const res = await POST(req, { params: { provider: 'google_calendar' } })
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.code).toBe('missing_required_feature')
    expect(mockBuildOAuthAuthorizeUrl).not.toHaveBeenCalled()
  })

  it('rejects disabled calendar providers with 409 provider_disabled', async () => {
    mockIsEnabled.mockResolvedValue(false)
    const req = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ returnUrl: '/backend/profile/calendar-sync' }),
    })

    const res = await POST(req, { params: { provider: 'google_calendar' } })
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('provider_disabled')
    expect(mockBuildOAuthAuthorizeUrl).not.toHaveBeenCalled()
  })

  it('rejects forged or unauthorized om_selected_org cookie (selectionRejected) with 403 organization_mismatch', async () => {
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })
    const req = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `om_selected_org=${OTHER_ORG_ID}`,
      },
      body: JSON.stringify({ returnUrl: '/backend/profile/calendar-sync' }),
    })

    const res = await POST(req, { params: { provider: 'google_calendar' } })
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('organization_mismatch')
    expect(mockBuildOAuthAuthorizeUrl).not.toHaveBeenCalled()
  })

  it('allows reconnecting an owned non-home-org channel under All organizations scope', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_ID,
      actorTenantId: TENANT_ID,
      isSuperAdmin: true,
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: OTHER_ORG_ID,
      providerKey: 'google_calendar',
      externalIdentifier: 'alex@example.org',
      channelState: { providerSubject: 'sub-alex-123' },
    })

    const req = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ returnUrl: '/backend/profile/calendar-sync', reconnectChannelId: CHANNEL_ID }),
    })

    const res = await POST(req, { params: { provider: 'google_calendar' } })
    expect(res.status).toBe(200)
    const state = decryptOAuthState(parseStateCookie(res.headers.get('set-cookie')))
    expect(state.organizationId).toBe(OTHER_ORG_ID)
    expect(state.reconnectChannelId).toBe(CHANNEL_ID)
  })

  it('fails closed with 503 when integrationStateService.isEnabled throws', async () => {
    mockIsEnabled.mockRejectedValueOnce(new Error('DB connection lost'))
    const req = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ returnUrl: '/backend/profile/calendar-sync' }),
    })

    const res = await POST(req, { params: { provider: 'google_calendar' } })
    expect(res.status).toBe(503)
    expect((await res.json()).code).toBe('provider_status_unavailable')
  })

  it('evaluates isEnabled against target reconnect channel org under All organizations scope', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_ID,
      actorTenantId: TENANT_ID,
      isSuperAdmin: true,
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: OTHER_ORG_ID,
      providerKey: 'google_calendar',
      externalIdentifier: 'alex@example.org',
      channelState: { providerSubject: 'sub-alex-123' },
    })

    // Disabled in OTHER_ORG_ID even though enabled in actor's home ORG_ID -> 409
    mockIsEnabled.mockImplementation(async (_id: string, scope: { organizationId: string }) =>
      scope.organizationId === ORG_ID,
    )
    const deniedReq = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ returnUrl: '/backend/profile/calendar-sync', reconnectChannelId: CHANNEL_ID }),
    })
    const deniedRes = await POST(deniedReq, { params: { provider: 'google_calendar' } })
    expect(deniedRes.status).toBe(409)
    expect((await deniedRes.json()).code).toBe('provider_disabled')

    // Enabled in OTHER_ORG_ID even though disabled in actor's home ORG_ID -> 200
    mockIsEnabled.mockImplementation(async (_id: string, scope: { organizationId: string }) =>
      scope.organizationId === OTHER_ORG_ID,
    )
    const allowedReq = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ returnUrl: '/backend/profile/calendar-sync', reconnectChannelId: CHANNEL_ID }),
    })
    const allowedRes = await POST(allowedReq, { params: { provider: 'google_calendar' } })
    expect(allowedRes.status).toBe(200)
  })

  it('preserves messaging defaults by skipping integrationStateService.isEnabled for non-calendar providers', async () => {
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'ms365',
      channelType: 'email',
      buildOAuthAuthorizeUrl: mockBuildOAuthAuthorizeUrl,
    })
    mockIsEnabled.mockResolvedValue(false)
    mockResolveOAuthClientCredentials.mockResolvedValueOnce(null)

    const req = new Request('https://app.example.test/api/communication_channels/oauth/ms365/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    const res = await POST(req, { params: { provider: 'ms365' } })
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('oauth_client_not_configured')
    expect(mockIsEnabled).not.toHaveBeenCalled()
  })

  it('binds reconnectChannelId, expectedSubject, and loginHint when caller owns the target channel', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'google_calendar',
      externalIdentifier: 'alex@example.org',
      channelState: { providerSubject: 'sub-alex-123' },
    })

    const req = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        returnUrl: '/backend/profile/calendar-sync',
        reconnectChannelId: CHANNEL_ID,
      }),
    })

    const res = await POST(req, { params: { provider: 'google_calendar' } })
    expect(res.status).toBe(200)
    expect(mockBuildOAuthAuthorizeUrl).toHaveBeenCalledWith(
      expect.objectContaining({ loginHint: 'alex@example.org' }),
    )
    const state = decryptOAuthState(parseStateCookie(res.headers.get('set-cookie')))
    expect(state?.reconnectChannelId).toBe(CHANNEL_ID)
    expect(state?.expectedSubject).toBe('sub-alex-123')
    expect(state?.returnUrl).toBe('/backend/profile/calendar-sync')
    expect(state?.organizationId).toBe(ORG_ID)
  })

  it('rejects reconnectChannelId belonging to another user', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: OTHER_USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'google_calendar',
      externalIdentifier: 'other@example.org',
    })

    const req = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reconnectChannelId: CHANNEL_ID }),
    })

    const res = await POST(req, { params: { provider: 'google_calendar' } })
    expect(res.status).toBe(404)
    expect((await res.json()).code).toBe('reconnect_target_invalid')
  })

  it('rejects reconnectChannelId for a different organization', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: OTHER_ORG_ID,
      providerKey: 'google_calendar',
      externalIdentifier: 'alex@example.org',
    })

    const req = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reconnectChannelId: CHANNEL_ID }),
    })

    const res = await POST(req, { params: { provider: 'google_calendar' } })
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('organization_mismatch')
  })

  it('rejects reconnectChannelId for a different provider', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'gmail',
      externalIdentifier: 'alex@example.org',
    })

    const req = new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reconnectChannelId: CHANNEL_ID }),
    })

    const res = await POST(req, { params: { provider: 'google_calendar' } })
    expect(res.status).toBe(404)
    expect((await res.json()).code).toBe('reconnect_target_invalid')
  })

  it('uses validated selected organization for non-calendar OAuth initiate instead of home auth.orgId', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: OTHER_ORG_ID,
      filterIds: [OTHER_ORG_ID],
      allowedIds: [OTHER_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      buildOAuthAuthorizeUrl: mockBuildOAuthAuthorizeUrl,
    })

    const req = new Request('https://app.example.test/api/communication_channels/oauth/gmail/initiate', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: `om_selected_org=${OTHER_ORG_ID}`,
      },
      body: JSON.stringify({}),
    })

    const res = await POST(req, { params: { provider: 'gmail' } })
    expect(res.status).toBe(200)
    expect(mockResolveOAuthClientCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'gmail',
      { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
      expect.objectContaining({ requireComplete: true }),
    )
    expect(mockBuildOAuthAuthorizeUrl).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
      }),
    )
    const state = decryptOAuthState(parseStateCookie(res.headers.get('set-cookie')))
    expect(state.organizationId).toBe(OTHER_ORG_ID)
  })

  it('enforces selected organization on non-calendar reconnectChannelId instead of home auth.orgId', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: OTHER_ORG_ID,
      filterIds: [OTHER_ORG_ID],
      allowedIds: [OTHER_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      buildOAuthAuthorizeUrl: mockBuildOAuthAuthorizeUrl,
    })

    // Channel belongs to home ORG_ID while caller selected OTHER_ORG_ID -> 403
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: CHANNEL_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'gmail',
      externalIdentifier: 'home@example.org',
    })
    const deniedRes = await POST(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/initiate', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `om_selected_org=${OTHER_ORG_ID}`,
        },
        body: JSON.stringify({ reconnectChannelId: CHANNEL_ID }),
      }),
      { params: { provider: 'gmail' } },
    )
    expect(deniedRes.status).toBe(403)
    expect((await deniedRes.json()).code).toBe('organization_mismatch')
    expect(mockBuildOAuthAuthorizeUrl).not.toHaveBeenCalled()

    // Channel belongs to selected OTHER_ORG_ID -> 200 and bound to OTHER_ORG_ID
    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: CHANNEL_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: OTHER_ORG_ID,
      providerKey: 'gmail',
      externalIdentifier: 'selected@example.org',
    })
    const allowedRes = await POST(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/initiate', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          cookie: `om_selected_org=${OTHER_ORG_ID}`,
        },
        body: JSON.stringify({ reconnectChannelId: CHANNEL_ID }),
      }),
      { params: { provider: 'gmail' } },
    )
    expect(allowedRes.status).toBe(200)
    const state = decryptOAuthState(parseStateCookie(allowedRes.headers.get('set-cookie')))
    expect(state.organizationId).toBe(OTHER_ORG_ID)
    expect(state.reconnectChannelId).toBe(CHANNEL_ID)
  })

  it('fails closed with 403 for restricted-org non-calendar initiate when selectedId is null and home org is unpermitted', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: [OTHER_ORG_ID],
      allowedIds: [OTHER_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      buildOAuthAuthorizeUrl: mockBuildOAuthAuthorizeUrl,
    })

    const res = await POST(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/initiate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      }),
      { params: { provider: 'gmail' } },
    )
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('organization_mismatch')
    expect(mockResolveOAuthClientCredentials).not.toHaveBeenCalled()
    expect(mockBuildOAuthAuthorizeUrl).not.toHaveBeenCalled()
  })

  it('keeps unrestricted non-superadmin All organizations messaging OAuth in null scope even when auth.orgId is set', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      buildOAuthAuthorizeUrl: mockBuildOAuthAuthorizeUrl,
    })

    const response = await POST(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/initiate', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
        body: '{}',
      }),
      { params: { provider: 'gmail' } },
    )

    expect(response.status).toBe(200)
    expect(decryptOAuthState(parseStateCookie(response.headers.get('set-cookie'))).organizationId).toBeNull()
  })

  it('fails closed with 403 for restricted multi-org callers with null selectedId and on empty organization scope', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      buildOAuthAuthorizeUrl: mockBuildOAuthAuthorizeUrl,
    })

    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [ORG_ID, OTHER_ORG_ID],
      allowedIds: [ORG_ID, OTHER_ORG_ID],
      tenantId: TENANT_ID,
    })
    const multiOrgRes = await POST(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/initiate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
      { params: { provider: 'gmail' } },
    )
    expect(multiOrgRes.status).toBe(403)
    expect((await multiOrgRes.json()).code).toBe('organization_mismatch')

    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_ID,
    })
    const emptyRes = await POST(
      new Request('https://app.example.test/api/communication_channels/oauth/gmail/initiate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
      { params: { provider: 'gmail' } },
    )
    expect(emptyRes.status).toBe(403)
    expect((await emptyRes.json()).code).toBe('organization_mismatch')
    expect(mockBuildOAuthAuthorizeUrl).not.toHaveBeenCalled()
  })

  it('denies org-less calendar initiate when extra required features are not unrestricted tenant-wide', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveFeatureOrganizationAccess.mockResolvedValueOnce({ unrestricted: false })

    const res = await POST(
      new Request('https://app.example.test/api/communication_channels/oauth/google_calendar/initiate', {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie: 'om_selected_org=__all__' },
        body: JSON.stringify({ returnUrl: '/backend/profile/calendar-sync' }),
      }),
      { params: { provider: 'google_calendar' } },
    )

    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('missing_required_feature')
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      USER_ID,
      ['communication_channels.connect_user_channel', 'calendar_sync.connect'],
      { tenantId: TENANT_ID },
    )
    expect(mockBuildOAuthAuthorizeUrl).not.toHaveBeenCalled()
  })
})
