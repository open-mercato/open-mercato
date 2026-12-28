/** @jest-environment node */

import {
  clearCalendarProviderAdaptersForTest,
  registerCalendarProviderAdapter,
} from '../../../lib/provider/registry'
import { FakeCalendarProviderAdapter } from '../../../lib/provider/fake-adapter'
import { GET } from '../route'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrgScope = jest.fn()
const mockGetChannelAdapter = jest.fn()
const mockResolveOAuthClientCredentials = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockIsEnabled = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrgScope(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'rbacService') return { userHasAllFeatures: mockUserHasAllFeatures }
      if (token === 'integrationStateService') return { isEnabled: mockIsEnabled }
      if (token === 'integrationCredentialsService') return { resolve: jest.fn() }
      return null
    },
  })),
}))

jest.mock('@open-mercato/core/modules/communication_channels/lib/registry', () => ({
  getChannelAdapter: (...args: unknown[]) => mockGetChannelAdapter(...args),
}))

jest.mock('@open-mercato/core/modules/communication_channels/lib/oauth-client-config', () => ({
  resolveOAuthClientCredentials: (...args: unknown[]) => mockResolveOAuthClientCredentials(...args),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'

describe('GET /api/calendar_sync/providers', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    clearCalendarProviderAdaptersForTest()
    mockGetChannelAdapter.mockReturnValue(undefined)
    mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID })
    mockResolveOrgScope.mockResolvedValue({ selectedId: ORG_ID, filterIds: [ORG_ID], allowedIds: [ORG_ID] })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockIsEnabled.mockResolvedValue(true)
    mockResolveOAuthClientCredentials.mockResolvedValue({
      clientId: 'secret-client-id',
      clientSecret: 'super-secret-value',
    })
  })

  afterEach(() => {
    clearCalendarProviderAdaptersForTest()
  })

  it('returns an empty list when no calendar providers are installed', async () => {
    const res = await GET(new Request('https://app.example.test/api/calendar_sync/providers'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ items: [] })
  })

  it('returns ready providers with suiteLabelKey and labelKey and never leaks credentials', async () => {
    registerCalendarProviderAdapter(
      new FakeCalendarProviderAdapter({
        providerKey: 'google_calendar',
        suiteLabelKey: 'channel_google_calendar.suiteLabel',
        labelKey: 'channel_google_calendar.label',
        icon: 'google',
      }),
    )
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'google_calendar',
      channelType: 'calendar',
      requiredConnectFeatures: ['calendar_sync.connect'],
      oauthClientFallbackProviderKeys: ['gmail'],
      buildOAuthAuthorizeUrl: jest.fn(),
    })

    const res = await GET(new Request('https://app.example.test/api/calendar_sync/providers'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items).toEqual([
      {
        providerKey: 'google_calendar',
        suiteLabelKey: 'channel_google_calendar.suiteLabel',
        labelKey: 'channel_google_calendar.label',
        icon: 'google',
        integrationId: 'channel_google_calendar',
        availability: 'ready',
      },
    ])
    expect(JSON.stringify(body)).not.toContain('secret-client-id')
    expect(JSON.stringify(body)).not.toContain('super-secret-value')
  })

  it('excludes disabled providers from the catalog', async () => {
    registerCalendarProviderAdapter(
      new FakeCalendarProviderAdapter({ providerKey: 'google_calendar' }),
    )
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'google_calendar',
      channelType: 'calendar',
      buildOAuthAuthorizeUrl: jest.fn(),
    })
    mockIsEnabled.mockResolvedValue(false)

    const res = await GET(new Request('https://app.example.test/api/calendar_sync/providers'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ items: [] })
  })

  it('reports setup_required when OAuth client credentials are missing', async () => {
    registerCalendarProviderAdapter(
      new FakeCalendarProviderAdapter({ providerKey: 'google_calendar' }),
    )
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'google_calendar',
      channelType: 'calendar',
      buildOAuthAuthorizeUrl: jest.fn(),
    })
    mockResolveOAuthClientCredentials.mockResolvedValue(null)

    const res = await GET(new Request('https://app.example.test/api/calendar_sync/providers'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items[0].availability).toBe('setup_required')
  })

  it('returns an empty list on explicitly empty organization scope (deny-all, never falls back to auth.orgId)', async () => {
    registerCalendarProviderAdapter(
      new FakeCalendarProviderAdapter({ providerKey: 'google_calendar' }),
    )
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'google_calendar',
      channelType: 'calendar',
      buildOAuthAuthorizeUrl: jest.fn(),
    })
    mockResolveOrgScope.mockResolvedValue({
      selectedId: null,
      filterIds: [],
      allowedIds: [],
      tenantId: TENANT_ID,
    })

    const res = await GET(new Request('https://app.example.test/api/calendar_sync/providers'))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ items: [] })
  })

  it('uses actorOrgId under All organizations scope so disabled-state and credentials stay accurate', async () => {
    registerCalendarProviderAdapter(
      new FakeCalendarProviderAdapter({ providerKey: 'google_calendar' }),
    )
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'google_calendar',
      channelType: 'calendar',
      buildOAuthAuthorizeUrl: jest.fn(),
    })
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
    mockIsEnabled.mockResolvedValueOnce(false)

    const disabledRes = await GET(new Request('https://app.example.test/api/calendar_sync/providers'))
    expect(disabledRes.status).toBe(200)
    expect(await disabledRes.json()).toEqual({ items: [] })
    expect(mockIsEnabled).toHaveBeenCalledWith('channel_google_calendar', {
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    })
  })

  it('reports forbidden when caller lacks communication_channels.connect_user_channel', async () => {
    registerCalendarProviderAdapter(
      new FakeCalendarProviderAdapter({ providerKey: 'google_calendar' }),
    )
    mockGetChannelAdapter.mockReturnValue({
      providerKey: 'google_calendar',
      channelType: 'calendar',
      buildOAuthAuthorizeUrl: jest.fn(),
    })
    mockUserHasAllFeatures.mockResolvedValue(false)

    const res = await GET(new Request('https://app.example.test/api/calendar_sync/providers'))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.items[0].availability).toBe('forbidden')
  })
})
