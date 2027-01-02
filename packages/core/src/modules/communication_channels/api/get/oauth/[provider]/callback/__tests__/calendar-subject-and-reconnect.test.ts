/** @jest-environment node */

import { encryptOAuthState } from '../../../../../../lib/oauth-state'
import { ChannelSubjectMismatchError, ReconnectTargetInvalidError } from '../../../../../../lib/connect-channel'
import { GET } from '../route'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrgScope = jest.fn()
const mockGetChannelAdapter = jest.fn()
const mockExchangeOAuthCode = jest.fn()
const mockResolveOAuthClientCredentials = jest.fn()
const mockCreateConnectedChannelRow = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()
const mockContainerResolve = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrgScope(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({ resolve: mockContainerResolve })),
}))

jest.mock('../../../../../../lib/adapter-registry-singleton', () => ({
  getChannelAdapter: (...args: unknown[]) => mockGetChannelAdapter(...args),
}))

jest.mock('../../../../../../lib/oauth-client-config', () => ({
  resolveOAuthClientCredentials: (...args: unknown[]) => mockResolveOAuthClientCredentials(...args),
}))

jest.mock('../../../../../../lib/connect-channel', () => {
  const actual = jest.requireActual('../../../../../../lib/connect-channel')
  return {
    ...actual,
    createConnectedChannelRow: (...args: unknown[]) => mockCreateConnectedChannelRow(...args),
  }
})

jest.mock('@open-mercato/shared/lib/url', () => ({
  getAppBaseUrl: () => 'https://app.example.test',
  toAbsoluteUrl: (_req: unknown, path: string) => `https://app.example.test${path}`,
}))

const USER_ID = '11111111-1111-4111-8111-111111111111'
const TENANT_ID = '22222222-2222-4222-8222-222222222222'
const ORG_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444'
const CHANNEL_ID = '55555555-5555-4555-8555-555555555555'
const PROVIDER = 'google_calendar'
const HUB_RETURN = '/backend/profile/calendar-sync'

function createMemoryCache() {
  const store = new Map<string, unknown>()
  return {
    has: async (k: string) => store.has(k),
    set: async (k: string, v: unknown) => { store.set(k, v) },
  }
}

function makeCookie(overrides: Partial<Parameters<typeof encryptOAuthState>[0]> = {}) {
  return encryptOAuthState({
    state: 'state-123',
    nonce: 'nonce-123',
    userId: USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    providerKey: PROVIDER,
    returnUrl: HUB_RETURN,
    expiresAt: Date.now() + 300_000,
    ...overrides,
  })
}

function makeRequest(query: string, cookie: string, extraCookie?: string) {
  const cookieHeader = [`om_cc_oauth_state=${encodeURIComponent(cookie)}`, extraCookie].filter(Boolean).join('; ')
  return new Request(`https://app.example.test/api/communication_channels/oauth/${PROVIDER}/callback${query}`, {
    headers: { cookie: cookieHeader, host: 'app.example.test' },
  })
}

describe('GET /api/communication_channels/oauth/[provider]/callback — calendar security & reconnect', () => {
  const prevSecret = process.env.OM_HUB_OAUTH_STATE_KEY

  beforeAll(() => {
    process.env.OM_HUB_OAUTH_STATE_KEY = 'calendar-callback-test-secret-0123456789'
  })

  afterAll(() => {
    if (prevSecret !== undefined) process.env.OM_HUB_OAUTH_STATE_KEY = prevSecret
    else delete process.env.OM_HUB_OAUTH_STATE_KEY
  })

  beforeEach(() => {
    jest.clearAllMocks()
    const cache = createMemoryCache()
    mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID })
    mockResolveOrgScope.mockImplementation(async ({ request }: { request?: Request }) => {
      const cookie = request?.headers?.get('cookie') ?? ''
      const match = cookie.match(/om_selected_org=([^;]+)/)
      const selectedId = match ? decodeURIComponent(match[1]) : ORG_ID
      return {
        selectedId,
        filterIds: [selectedId],
        allowedIds: [ORG_ID, OTHER_ORG_ID],
        tenantId: TENANT_ID,
      }
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: PROVIDER,
      channelType: 'calendar',
      requiredConnectFeatures: ['calendar_sync.connect'],
      exchangeOAuthCode: mockExchangeOAuthCode,
    })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveOAuthClientCredentials.mockResolvedValue({ clientId: 'cid', clientSecret: 'csec' })
    mockExchangeOAuthCode.mockResolvedValue({
      credentials: { accessToken: 'tok' },
      externalIdentifier: 'alex@example.org',
      providerSubject: 'sub-alex-1',
      displayName: 'Alex',
    })
    mockContainerResolve.mockImplementation((token: string) => {
      if (token === 'cache') return cache
      if (token === 'rbacService') {
        return {
          userHasAllFeatures: mockUserHasAllFeatures,
          resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess,
        }
      }
      if (token === 'em') return { fork: () => ({}) }
      if (token === 'integrationCredentialsService') return { saveInstance: jest.fn().mockResolvedValue('cred-1') }
      return null
    })
  })

  it('redirects callback cancellation back to Calendar Hub returnUrl without creating a channel', async () => {
    const cookie = makeCookie()
    const res = await GET(makeRequest('?error=access_denied&state=state-123', cookie), {
      params: { provider: PROVIDER },
    })

    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.pathname).toBe(HUB_RETURN)
    expect(location.searchParams.get('oauth')).toBe('error')
    expect(location.searchParams.get('code')).toBe('access_denied')
    expect(mockCreateConnectedChannelRow).not.toHaveBeenCalled()
  })

  it('rejects organization switch between initiate and callback', async () => {
    const cookie = makeCookie({ organizationId: ORG_ID })
    const res = await GET(
      makeRequest('?code=abc&state=state-123', cookie, `om_selected_org=${OTHER_ORG_ID}`),
      { params: { provider: PROVIDER } },
    )

    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.pathname).toBe(HUB_RETURN)
    expect(location.searchParams.get('code')).toBe('organization_mismatch')
    expect(mockExchangeOAuthCode).not.toHaveBeenCalled()
    expect(mockCreateConnectedChannelRow).not.toHaveBeenCalled()
  })

  it('denies callback when caller lost calendar_sync.connect before code exchange', async () => {
    mockUserHasAllFeatures.mockResolvedValue(false)
    const cookie = makeCookie()
    const res = await GET(makeRequest('?code=abc&state=state-123', cookie), {
      params: { provider: PROVIDER },
    })

    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).searchParams.get('code')).toBe('forbidden')
    expect(mockExchangeOAuthCode).not.toHaveBeenCalled()
    expect(mockCreateConnectedChannelRow).not.toHaveBeenCalled()
  })

  it('rejects wrong provider subject before persistence when state binds expectedSubject', async () => {
    mockExchangeOAuthCode.mockResolvedValueOnce({
      credentials: { accessToken: 'tok-wrong' },
      externalIdentifier: 'bob@example.org',
      providerSubject: 'sub-bob-999',
      displayName: 'Bob',
    })
    const cookie = makeCookie({
      reconnectChannelId: CHANNEL_ID,
      expectedSubject: 'sub-alex-1',
    })
    const res = await GET(makeRequest('?code=abc&state=state-123', cookie), {
      params: { provider: PROVIDER },
    })

    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.pathname).toBe(HUB_RETURN)
    expect(location.searchParams.get('code')).toBe('account_mismatch')
    expect(mockCreateConnectedChannelRow).not.toHaveBeenCalled()
  })

  it('maps ChannelSubjectMismatchError and ReconnectTargetInvalidError cleanly', async () => {
    mockCreateConnectedChannelRow.mockRejectedValueOnce(new ChannelSubjectMismatchError())
    const res1 = await GET(makeRequest('?code=abc&state=state-123', makeCookie()), {
      params: { provider: PROVIDER },
    })
    expect(new URL(res1.headers.get('location')!).searchParams.get('code')).toBe('account_mismatch')

    const cache2 = createMemoryCache()
    mockContainerResolve.mockImplementation((token: string) => {
      if (token === 'cache') return cache2
      if (token === 'rbacService') {
        return {
          userHasAllFeatures: mockUserHasAllFeatures,
          resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess,
        }
      }
      if (token === 'em') return { fork: () => ({}) }
      return null
    })
    mockCreateConnectedChannelRow.mockRejectedValueOnce(new ReconnectTargetInvalidError())
    const res2 = await GET(
      makeRequest('?code=abc&state=state-456', makeCookie({ state: 'state-456', reconnectChannelId: CHANNEL_ID })),
      { params: { provider: PROVIDER } },
    )
    expect(new URL(res2.headers.get('location')!).searchParams.get('code')).toBe('reconnect_target_invalid')
  })

  it('rejects duplicate callback replay so only one connection is created', async () => {
    mockCreateConnectedChannelRow.mockImplementation(async ({ persistCredentials }) => ({
      id: CHANNEL_ID,
      providerKey: PROVIDER,
      channelType: 'calendar',
      userId: USER_ID,
      organizationId: ORG_ID,
      credentialsRef: await persistCredentials({ channelId: CHANNEL_ID, organizationId: ORG_ID }),
    }))
    const cookie = makeCookie({ state: 'once-state' })
    const first = await GET(makeRequest('?code=abc&state=once-state', cookie), { params: { provider: PROVIDER } })
    const second = await GET(makeRequest('?code=abc&state=once-state', cookie), { params: { provider: PROVIDER } })

    expect(new URL(first.headers.get('location')!).searchParams.get('oauth')).toBe('connected')
    expect(new URL(second.headers.get('location')!).searchParams.get('code')).toBe('replay')
    expect(mockCreateConnectedChannelRow).toHaveBeenCalledTimes(1)
  })

  it('allows reconnecting an org-less calendar channel while caller has an active organization', async () => {
    mockCreateConnectedChannelRow.mockImplementationOnce(async ({ persistCredentials }) => ({
      id: CHANNEL_ID,
      providerKey: PROVIDER,
      channelType: 'calendar',
      userId: USER_ID,
      organizationId: null,
      credentialsRef: await persistCredentials({ channelId: CHANNEL_ID, organizationId: null }),
    }))
    const cookie = makeCookie({
      state: 'orgless-reconnect',
      organizationId: null,
      reconnectChannelId: CHANNEL_ID,
      expectedSubject: 'sub-alex-1',
    })
    const res = await GET(makeRequest('?code=abc&state=orgless-reconnect', cookie), {
      params: { provider: PROVIDER },
    })

    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.pathname).toBe(HUB_RETURN)
    expect(location.searchParams.get('oauth')).toBe('connected')
  })

  it('rejects callback with organization_mismatch when om_selected_org is rejected by directory scope', async () => {
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [ORG_ID],
      tenantId: TENANT_ID,
      selectionRejected: true,
    })
    const cookie = makeCookie({ state: 'rejected-org-state' })
    const res = await GET(
      makeRequest('?code=abc&state=rejected-org-state', cookie, `om_selected_org=${OTHER_ORG_ID}`),
      { params: { provider: PROVIDER } },
    )

    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.pathname).toBe(HUB_RETURN)
    expect(location.searchParams.get('code')).toBe('organization_mismatch')
    expect(mockExchangeOAuthCode).not.toHaveBeenCalled()
  })

  it('allows non-calendar callback when selected organization matches state even if home auth.orgId differs', async () => {
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      exchangeOAuthCode: mockExchangeOAuthCode,
    })
    mockCreateConnectedChannelRow.mockImplementationOnce(async ({ persistCredentials, scope }) => ({
      id: CHANNEL_ID,
      providerKey: 'gmail',
      channelType: 'email',
      userId: USER_ID,
      organizationId: scope.organizationId,
      credentialsRef: await persistCredentials({ channelId: CHANNEL_ID, organizationId: scope.organizationId }),
    }))
    const cookie = makeCookie({
      state: 'gmail-org-b-state',
      providerKey: 'gmail',
      organizationId: OTHER_ORG_ID,
      returnUrl: '/backend/profile/communication-channels',
    })
    const res = await GET(
      new Request(
        'https://app.example.test/api/communication_channels/oauth/gmail/callback?code=abc&state=gmail-org-b-state',
        {
          headers: {
            cookie: `om_cc_oauth_state=${encodeURIComponent(cookie)}; om_selected_org=${OTHER_ORG_ID}`,
            host: 'app.example.test',
          },
        },
      ),
      { params: { provider: 'gmail' } },
    )

    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.searchParams.get('oauth')).toBe('connected')
    expect(mockResolveOAuthClientCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'gmail',
      { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
      expect.objectContaining({ requireComplete: true }),
    )
    expect(mockCreateConnectedChannelRow).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
      }),
    )
  })

  it('rejects non-calendar callback when caller switches organization between initiate and callback', async () => {
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      exchangeOAuthCode: mockExchangeOAuthCode,
    })
    const cookie = makeCookie({
      state: 'gmail-switch-state',
      providerKey: 'gmail',
      organizationId: OTHER_ORG_ID,
      returnUrl: '/backend/profile/communication-channels',
    })
    const res = await GET(
      new Request(
        'https://app.example.test/api/communication_channels/oauth/gmail/callback?code=abc&state=gmail-switch-state',
        {
          headers: {
            cookie: `om_cc_oauth_state=${encodeURIComponent(cookie)}; om_selected_org=${ORG_ID}`,
            host: 'app.example.test',
          },
        },
      ),
      { params: { provider: 'gmail' } },
    )

    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.searchParams.get('code')).toBe('organization_mismatch')
    expect(mockExchangeOAuthCode).not.toHaveBeenCalled()
    expect(mockCreateConnectedChannelRow).not.toHaveBeenCalled()
  })

  it('rejects non-calendar callback initiated under All organizations when caller switches into a concrete org', async () => {
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      exchangeOAuthCode: mockExchangeOAuthCode,
    })
    const cookie = makeCookie({
      state: 'gmail-all-to-org-state',
      providerKey: 'gmail',
      organizationId: null,
      returnUrl: '/backend/profile/communication-channels',
    })
    const res = await GET(
      new Request(
        'https://app.example.test/api/communication_channels/oauth/gmail/callback?code=abc&state=gmail-all-to-org-state',
        {
          headers: {
            cookie: `om_cc_oauth_state=${encodeURIComponent(cookie)}; om_selected_org=${OTHER_ORG_ID}`,
            host: 'app.example.test',
          },
        },
      ),
      { params: { provider: 'gmail' } },
    )

    expect(res.status).toBe(302)
    const location = new URL(res.headers.get('location')!)
    expect(location.searchParams.get('code')).toBe('organization_mismatch')
    expect(mockExchangeOAuthCode).not.toHaveBeenCalled()
  })

  it('keeps unrestricted All organizations messaging callback in profile (null) scope', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
      actorOrgId: ORG_ID,
      actorTenantId: TENANT_ID,
      isSuperAdmin: true,
    })
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'ms365',
      channelType: 'email',
      exchangeOAuthCode: mockExchangeOAuthCode,
    })
    mockCreateConnectedChannelRow.mockImplementationOnce(async ({ persistCredentials, scope }) => ({
      id: CHANNEL_ID,
      providerKey: 'ms365',
      channelType: 'email',
      userId: USER_ID,
      organizationId: scope.organizationId,
      credentialsRef: await persistCredentials({ channelId: CHANNEL_ID, organizationId: scope.organizationId }),
    }))
    const cookie = makeCookie({
      state: 'ms365-all-orgs-state',
      providerKey: 'ms365',
      organizationId: null,
      returnUrl: '/backend/profile/communication-channels',
    })

    const res = await GET(
      new Request(
        'https://app.example.test/api/communication_channels/oauth/ms365/callback?code=abc&state=ms365-all-orgs-state',
        {
          headers: {
            cookie: `om_cc_oauth_state=${encodeURIComponent(cookie)}`,
            host: 'app.example.test',
          },
        },
      ),
      { params: { provider: 'ms365' } },
    )

    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).searchParams.get('oauth')).toBe('connected')
    expect(mockResolveOAuthClientCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'ms365',
      { tenantId: TENANT_ID, organizationId: null },
      expect.objectContaining({ requireComplete: true }),
    )
    expect(mockCreateConnectedChannelRow).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { tenantId: TENANT_ID, organizationId: null },
      }),
    )
  })

  it('rejects org-less non-reconnect callback for a restricted-organization principal under selectedId=null', async () => {
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [OTHER_ORG_ID],
      allowedIds: [OTHER_ORG_ID],
      tenantId: TENANT_ID,
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      exchangeOAuthCode: mockExchangeOAuthCode,
    })
    const cookie = makeCookie({
      state: 'gmail-restricted-orgless-state',
      providerKey: 'gmail',
      organizationId: null,
      returnUrl: '/backend/profile/communication-channels',
    })

    const res = await GET(
      new Request(
        'https://app.example.test/api/communication_channels/oauth/gmail/callback?code=abc&state=gmail-restricted-orgless-state',
        {
          headers: {
            cookie: `om_cc_oauth_state=${encodeURIComponent(cookie)}`,
            host: 'app.example.test',
          },
        },
      ),
      { params: { provider: 'gmail' } },
    )

    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).searchParams.get('code')).toBe('organization_mismatch')
    expect(mockExchangeOAuthCode).not.toHaveBeenCalled()
  })

  it('keeps unrestricted non-superadmin All organizations messaging callback in profile (null) scope even when auth.orgId is set', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
    })
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      exchangeOAuthCode: mockExchangeOAuthCode,
    })
    mockCreateConnectedChannelRow.mockImplementationOnce(async ({ persistCredentials, scope }) => ({
      id: CHANNEL_ID,
      providerKey: 'gmail',
      channelType: 'email',
      userId: USER_ID,
      organizationId: scope.organizationId,
      credentialsRef: await persistCredentials({ channelId: CHANNEL_ID, organizationId: scope.organizationId }),
    }))
    const cookie = makeCookie({
      state: 'gmail-non-sa-all-orgs-state',
      providerKey: 'gmail',
      organizationId: null,
      returnUrl: '/backend/profile/communication-channels',
    })

    const res = await GET(
      new Request(
        'https://app.example.test/api/communication_channels/oauth/gmail/callback?code=abc&state=gmail-non-sa-all-orgs-state',
        {
          headers: {
            cookie: `om_cc_oauth_state=${encodeURIComponent(cookie)}; om_selected_org=__all__`,
            host: 'app.example.test',
          },
        },
      ),
      { params: { provider: 'gmail' } },
    )

    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).searchParams.get('oauth')).toBe('connected')
    expect(mockResolveOAuthClientCredentials).toHaveBeenCalledWith(
      expect.anything(),
      'gmail',
      { tenantId: TENANT_ID, organizationId: null },
      expect.objectContaining({ requireComplete: true }),
    )
    expect(mockCreateConnectedChannelRow).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: { tenantId: TENANT_ID, organizationId: null },
      }),
    )
  })

  it('rejects callback with organization_mismatch on empty organization scope and restricted multi-org org-less state', async () => {
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'gmail',
      channelType: 'email',
      exchangeOAuthCode: mockExchangeOAuthCode,
    })

    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_ID,
    })
    const emptyCookie = makeCookie({
      state: 'gmail-empty-scope-state',
      providerKey: 'gmail',
      organizationId: ORG_ID,
      returnUrl: '/backend/profile/communication-channels',
    })
    const emptyRes = await GET(
      new Request(
        'https://app.example.test/api/communication_channels/oauth/gmail/callback?code=abc&state=gmail-empty-scope-state',
        {
          headers: {
            cookie: `om_cc_oauth_state=${encodeURIComponent(emptyCookie)}`,
            host: 'app.example.test',
          },
        },
      ),
      { params: { provider: 'gmail' } },
    )
    expect(emptyRes.status).toBe(302)
    expect(new URL(emptyRes.headers.get('location')!).searchParams.get('code')).toBe('organization_mismatch')

    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: [ORG_ID, OTHER_ORG_ID],
      allowedIds: [ORG_ID, OTHER_ORG_ID],
      tenantId: TENANT_ID,
    })
    const multiOrgCookie = makeCookie({
      state: 'gmail-restricted-multi-orgless-state',
      providerKey: 'gmail',
      organizationId: null,
      returnUrl: '/backend/profile/communication-channels',
    })
    const multiOrgRes = await GET(
      new Request(
        'https://app.example.test/api/communication_channels/oauth/gmail/callback?code=abc&state=gmail-restricted-multi-orgless-state',
        {
          headers: {
            cookie: `om_cc_oauth_state=${encodeURIComponent(multiOrgCookie)}`,
            host: 'app.example.test',
          },
        },
      ),
      { params: { provider: 'gmail' } },
    )
    expect(multiOrgRes.status).toBe(302)
    expect(new URL(multiOrgRes.headers.get('location')!).searchParams.get('code')).toBe('organization_mismatch')
    expect(mockExchangeOAuthCode).not.toHaveBeenCalled()
  })

  it('denies org-less calendar callback when extra required features are not unrestricted tenant-wide', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: null,
    })
    mockResolveOrgScope.mockResolvedValueOnce({
      selectedId: null,
      filterIds: null,
      allowedIds: null,
      tenantId: TENANT_ID,
    })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveFeatureOrganizationAccess.mockResolvedValueOnce({ unrestricted: false })

    const cookie = makeCookie({
      state: 'gcal-mixed-role-orgless',
      organizationId: null,
    })
    const res = await GET(makeRequest('?code=abc&state=gcal-mixed-role-orgless', cookie), {
      params: { provider: PROVIDER },
    })

    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).searchParams.get('code')).toBe('forbidden')
    expect(mockResolveFeatureOrganizationAccess).toHaveBeenCalledWith(
      USER_ID,
      ['communication_channels.connect_user_channel', 'calendar_sync.connect'],
      { tenantId: TENANT_ID },
    )
    expect(mockExchangeOAuthCode).not.toHaveBeenCalled()
  })
})
