/** @jest-environment node */

const mockGetAuthFromRequest = jest.fn()
const mockCreateRequestContainer = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockEmitEvent = jest.fn()
const mockExecute = jest.fn()
const mockLoadAcl = jest.fn()
const mockUserHasAllFeatures = jest.fn()
const mockResolveFeatureOrganizationAccess = jest.fn()
const mockClearCapturedMessages = jest.fn()
const mockListCapturedMessages = jest.fn()
const mockIsCaptureAccessAuthorized = jest.fn()
const mockCreateTestSeedPlatformMessage = jest.fn()

const mockCommandExecute = jest.fn()

const mockEm = {
  fork: jest.fn(),
  create: jest.fn(),
  persist: jest.fn(),
  flush: jest.fn(),
  find: jest.fn(),
  getConnection: jest.fn(() => ({ execute: mockExecute })),
}

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rbacService') {
      return {
        loadAcl: mockLoadAcl,
        userHasAllFeatures: mockUserHasAllFeatures,
        resolveFeatureOrganizationAccess: mockResolveFeatureOrganizationAccess,
      }
    }
    if (token === 'commandBus') return { execute: (...args: unknown[]) => mockCommandExecute(...args) }
    return undefined
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: (...args: unknown[]) => mockCreateRequestContainer(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../../../events', () => ({
  emitCommunicationChannelsEvent: (...args: unknown[]) => mockEmitEvent(...args),
}))

jest.mock('../../../../lib/test-seed', () => ({
  TEST_SEED_PROVIDER_KEY: '__test_seed__',
  TEST_SEED_CHAT_PROVIDER_KEY: '__test_seed_chat__',
  clearTestSeedCapturedMessages: (...args: unknown[]) => mockClearCapturedMessages(...args),
  createTestSeedPlatformMessage: (...args: unknown[]) => mockCreateTestSeedPlatformMessage(...args),
  ensureTestSeedAdapterRegistered: jest.fn(),
  isTestEmailCaptureAccessAuthorized: (...args: unknown[]) => mockIsCaptureAccessAuthorized(...args),
  isTestChannelSeedingEnabled: () => true,
  listTestSeedCapturedMessages: (...args: unknown[]) => mockListCapturedMessages(...args),
}))

import { POST } from '../route'
import { COMMUNICATION_CHANNELS_SYSTEM_USER_ID } from '../../../../lib/system-user'

const CALLER_USER = 'caller-user-id'
const OTHER_USER = 'other-user-id'
const CALLER_TENANT = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT = '11111111-1111-4111-8111-111111111199'
const CALLER_ORG = '22222222-2222-4222-8222-222222222222'
const OTHER_ORG = '22222222-2222-4222-8222-222222222223'
const THIRD_ORG = '22222222-2222-4222-8222-222222222224'
const CHANNEL_ID = '33333333-3333-4333-8333-333333333333'
const DELIVERY_ID = '44444444-4444-4444-8444-444444444444'

const ORG_ROWS = [
  { id: CALLER_ORG, descendantIds: [] },
  { id: OTHER_ORG, descendantIds: [] },
  { id: THIRD_ORG, descendantIds: [] },
]

function stubOrgFind(): void {
  mockEm.find.mockImplementation(async (_entity: unknown, filter: Record<string, unknown>) => {
    const requested = (filter?.id as { $in?: unknown } | undefined)?.$in
    if (!Array.isArray(requested)) return ORG_ROWS
    return ORG_ROWS.filter((org) => requested.includes(org.id))
  })
}

function emitInboundRequest(channelId: string): Request {
  return new Request('http://localhost/api/communication_channels/test-seed', {
    method: 'POST',
    body: JSON.stringify({ action: 'emit-inbound', channelId, subject: 'seeded' }),
  })
}

function expectNothingSeeded(): void {
  expect(mockEm.create).not.toHaveBeenCalled()
  expect(mockEm.persist).not.toHaveBeenCalled()
  expect(mockExecute).not.toHaveBeenCalled()
  expect(mockCreateTestSeedPlatformMessage).not.toHaveBeenCalled()
  expect(mockEmitEvent).not.toHaveBeenCalled()
}

describe('POST /api/communication_channels/test-seed — emit-inbound channel authorization', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    stubOrgFind()
    mockEm.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({
      id: 'created-row-id',
      ...data,
    }))
    mockEm.flush.mockResolvedValue(undefined)
    mockEm.getConnection.mockReturnValue({ execute: mockExecute })
    mockExecute.mockResolvedValue([{ id: 'seeded-message-id' }])
    mockCreateTestSeedPlatformMessage.mockResolvedValue('seeded-message-id')
    mockEmitEvent.mockResolvedValue(undefined)
    mockCreateRequestContainer.mockResolvedValue(mockContainer)
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel'],
      organizations: null,
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: CALLER_USER,
      tenantId: CALLER_TENANT,
      orgId: CALLER_ORG,
    })
  })

  it('rejects a channelId outside the caller tenant/org with 404 and seeds nothing', async () => {
    mockFindOneWithDecryption.mockResolvedValue(null)

    const res = await POST(emitInboundRequest(CHANNEL_ID))

    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: 'Channel not found' })
    expectNothingSeeded()
  })

  it('scopes the ownership lookup to the caller tenant/org and excludes soft-deleted channels', async () => {
    mockFindOneWithDecryption.mockResolvedValue(null)

    await POST(emitInboundRequest(CHANNEL_ID))

    expect(mockFindOneWithDecryption).toHaveBeenCalledTimes(1)
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual({
      id: CHANNEL_ID,
      tenantId: CALLER_TENANT,
      organizationId: CALLER_ORG,
      deletedAt: null,
    })
  })

  it('rejects a same-tenant personal mailbox owned by another user with 404 and seeds nothing', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      tenantId: CALLER_TENANT,
      organizationId: CALLER_ORG,
      userId: OTHER_USER,
    })

    const res = await POST(emitInboundRequest(CHANNEL_ID))

    expect(res.status).toBe(404)
    await expect(res.json()).resolves.toEqual({ error: 'Channel not found' })
    expectNothingSeeded()
  })

  it('rejects a shared channel when the caller lacks the elevated manage feature', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      tenantId: CALLER_TENANT,
      organizationId: CALLER_ORG,
      userId: null,
    })

    const res = await POST(emitInboundRequest(CHANNEL_ID))

    expect(res.status).toBe(404)
    expectNothingSeeded()
  })

  it('allows a shared channel when the caller holds communication_channels.manage', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      tenantId: CALLER_TENANT,
      organizationId: CALLER_ORG,
      userId: null,
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.manage'],
      organizations: null,
    })

    const res = await POST(emitInboundRequest(CHANNEL_ID))

    expect(res.status).toBe(201)
    expect(mockCreateTestSeedPlatformMessage).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({
        senderUserId: COMMUNICATION_CHANNELS_SYSTEM_USER_ID,
        recipientUserId: null,
      }),
    )
    expect(mockEmitEvent).toHaveBeenCalledTimes(1)
  })

  it('still seeds the inbound rows and emits the hub event for the mailbox owner', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      tenantId: CALLER_TENANT,
      organizationId: CALLER_ORG,
      userId: CALLER_USER,
    })

    const res = await POST(emitInboundRequest(CHANNEL_ID))

    expect(res.status).toBe(201)
    await expect(res.json()).resolves.toEqual({
      channelLinkId: 'created-row-id',
      messageId: 'seeded-message-id',
      conversationId: 'created-row-id',
    })
    expect(mockCreateTestSeedPlatformMessage).toHaveBeenCalledWith(
      mockEm,
      expect.objectContaining({
        senderUserId: COMMUNICATION_CHANNELS_SYSTEM_USER_ID,
        recipientUserId: CALLER_USER,
      }),
    )
    expect(mockEmitEvent).toHaveBeenCalledWith(
      'communication_channels.message.received',
      expect.objectContaining({ channelId: CHANNEL_ID, tenantId: CALLER_TENANT }),
      { persistent: true },
    )
  })
})

describe('POST /api/communication_channels/test-seed — system capture authorization', () => {
  const correlationToken = 'c'.repeat(64)

  function captureRequest(accessToken?: string): Request {
    return new Request('http://localhost/api/communication_channels/test-seed', {
      method: 'POST',
      headers: accessToken
        ? { 'x-om-test-email-capture-access-token': accessToken }
        : undefined,
      body: JSON.stringify({
        action: 'list-capture',
        systemRecipient: 'target@example.test',
        captureCorrelationToken: correlationToken,
      }),
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    stubOrgFind()
    mockCreateRequestContainer.mockResolvedValue(mockContainer)
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel'],
      organizations: null,
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: CALLER_USER,
      tenantId: CALLER_TENANT,
      orgId: CALLER_ORG,
    })
    mockListCapturedMessages.mockResolvedValue([])
  })

  it('rejects system capture reads without the harness-only access secret', async () => {
    mockIsCaptureAccessAuthorized.mockReturnValue(false)

    const res = await POST(captureRequest())

    expect(res.status).toBe(403)
    expect(mockListCapturedMessages).not.toHaveBeenCalled()
  })

  it('passes the opaque correlation token only after the access secret is authorized', async () => {
    mockIsCaptureAccessAuthorized.mockReturnValue(true)

    const res = await POST(captureRequest('opaque-harness-secret'))

    expect(res.status).toBe(200)
    expect(mockIsCaptureAccessAuthorized).toHaveBeenCalledWith('opaque-harness-secret')
    expect(mockListCapturedMessages).toHaveBeenCalledWith(
      { tenantId: CALLER_TENANT, organizationId: CALLER_ORG },
      { systemRecipient: 'target@example.test', captureCorrelationToken: correlationToken },
    )
  })
})

/**
 * The `connect-channel` action's provider-key relabelling.
 *
 * It exists because a real channel for a provider package cannot be connected in
 * CI — the Discord adapter validates its bot token against the live API — so a
 * route that filters on that provider key would otherwise only ever be asserted
 * against an empty result. That is precisely the assertion that stayed green
 * while the AI auto-reply panel could list nothing at all (#5602).
 */
describe('POST /api/communication_channels/test-seed — connect-channel', () => {
  function connectRequest(body: Record<string, unknown>): Request {
    return new Request('http://localhost/api/communication_channels/test-seed', {
      method: 'POST',
      body: JSON.stringify({ action: 'connect-channel', ...body }),
    })
  }

  let connectedRow: { id: string; providerKey: string }

  beforeEach(() => {
    jest.clearAllMocks()
    connectedRow = { id: CHANNEL_ID, providerKey: '__test_seed_chat__' }
    mockEm.fork.mockReturnValue(mockEm)
    stubOrgFind()
    mockFindOneWithDecryption.mockResolvedValue(connectedRow)
    mockEm.flush.mockResolvedValue(undefined)
    mockCreateRequestContainer.mockResolvedValue(mockContainer)
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel'],
      organizations: null,
    })
    mockCommandExecute.mockResolvedValue({
      result: { status: 'connected', channelId: CHANNEL_ID, externalIdentifier: null },
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: CALLER_USER,
      tenantId: CALLER_TENANT,
      orgId: CALLER_ORG,
    })
  })

  it('connects the stub adapter, never the named provider’s own', async () => {
    await POST(connectRequest({ providerFlavor: 'chat', labelAsProviderKey: 'discord' }))

    const [, args] = mockCommandExecute.mock.calls[0]
    expect(args.input.providerKey).toBe('__test_seed_chat__')
    expect(args.input.userId).toBe(CALLER_USER)
    expect(mockUserHasAllFeatures).not.toHaveBeenCalled()
  })

  it('rejects shared connections without the tenant channel feature', async () => {
    mockUserHasAllFeatures.mockResolvedValueOnce(false)

    const res = await POST(connectRequest({ shared: true }))

    expect(res.status).toBe(403)
    expect(mockUserHasAllFeatures).toHaveBeenCalledWith(CALLER_USER, ['communication_channels.connect_tenant_channel'], {
      tenantId: CALLER_TENANT,
      organizationId: CALLER_ORG,
    })
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('connects an ownerless channel with the tenant channel feature', async () => {
    mockUserHasAllFeatures.mockResolvedValueOnce(true)

    const res = await POST(connectRequest({ shared: true }))

    expect(res.status).toBe(201)
    expect(mockCommandExecute.mock.calls[0][1].input.userId).toBeNull()
  })

  it('relabels the connected row and reports the key it ended up with', async () => {
    const res = await POST(connectRequest({ providerFlavor: 'chat', labelAsProviderKey: 'discord' }))

    expect(res.status).toBe(201)
    await expect(res.json()).resolves.toMatchObject({
      channelId: CHANNEL_ID,
      providerKey: 'discord',
    })
    expect(connectedRow.providerKey).toBe('discord')
    expect(mockEm.flush).toHaveBeenCalledTimes(1)
    expect(mockFindOneWithDecryption.mock.calls[0][2]).toEqual({
      id: CHANNEL_ID,
      tenantId: CALLER_TENANT,
      organizationId: CALLER_ORG,
    })
  })

  it('leaves the row alone when no relabelling was asked for', async () => {
    const res = await POST(connectRequest({ providerFlavor: 'chat' }))

    expect(res.status).toBe(201)
    await expect(res.json()).resolves.toMatchObject({ providerKey: '__test_seed_chat__' })
    expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
    expect(mockEm.flush).not.toHaveBeenCalled()
  })

  it('rejects a provider key that is not a plain provider identifier', async () => {
    const res = await POST(connectRequest({ labelAsProviderKey: "discord'; DROP TABLE" }))

    expect(res.status).toBe(422)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })
})

describe('POST /api/communication_channels/test-seed — authorized organization scope', () => {
  function scopedRequest(body: Record<string, unknown>, cookie?: string): Request {
    return new Request('http://localhost/api/communication_channels/test-seed', {
      method: 'POST',
      headers: cookie ? { cookie } : undefined,
      body: JSON.stringify(body),
    })
  }

  beforeEach(() => {
    jest.clearAllMocks()
    mockEm.fork.mockReturnValue(mockEm)
    stubOrgFind()
    mockEm.create.mockImplementation((_entity: unknown, data: Record<string, unknown>) => ({
      id: 'created-row-id',
      ...data,
    }))
    mockEm.flush.mockResolvedValue(undefined)
    mockCreateTestSeedPlatformMessage.mockResolvedValue('seeded-message-id')
    mockEmitEvent.mockResolvedValue(undefined)
    mockCreateRequestContainer.mockResolvedValue(mockContainer)
    mockListCapturedMessages.mockResolvedValue([])
    mockClearCapturedMessages.mockResolvedValue(undefined)
    mockCommandExecute.mockResolvedValue({
      result: { status: 'connected', channelId: CHANNEL_ID, externalIdentifier: null },
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel', 'communication_channels.manage'],
      organizations: [CALLER_ORG, OTHER_ORG],
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: CALLER_USER,
      tenantId: CALLER_TENANT,
      orgId: CALLER_ORG,
    })
  })

  it('uses authorized selected organization instead of raw home auth.orgId for connect-channel and command context', async () => {
    const res = await POST(
      scopedRequest({ action: 'connect-channel' }, `om_selected_org=${OTHER_ORG}`),
    )

    expect(res.status).toBe(201)
    const [, args] = mockCommandExecute.mock.calls[0]
    expect(args.input.scope).toEqual({ tenantId: CALLER_TENANT, organizationId: OTHER_ORG })
    expect(args.ctx.selectedOrganizationId).toBe(OTHER_ORG)
    expect(args.ctx.organizationIds).toEqual([OTHER_ORG])
    expect(args.ctx.auth).toMatchObject({ orgId: OTHER_ORG })
    expect(args.ctx.organizationScope).toMatchObject({
      selectedId: OTHER_ORG,
      tenantId: CALLER_TENANT,
    })
  })

  it('scopes list-capture, clear-capture, disconnect-channel, emit-inbound, and inspect-system-email-delivery to selected org', async () => {
    const listRes = await POST(
      scopedRequest({ action: 'list-capture' }, `om_selected_org=${OTHER_ORG}`),
    )
    expect(listRes.status).toBe(200)
    expect(mockListCapturedMessages).toHaveBeenCalledWith(
      { tenantId: CALLER_TENANT, organizationId: OTHER_ORG },
      { systemRecipient: undefined, captureCorrelationToken: undefined },
    )

    const clearRes = await POST(
      scopedRequest({ action: 'clear-capture' }, `om_selected_org=${OTHER_ORG}`),
    )
    expect(clearRes.status).toBe(200)
    expect(mockClearCapturedMessages).toHaveBeenCalledWith(
      { tenantId: CALLER_TENANT, organizationId: OTHER_ORG },
      { systemRecipient: undefined, captureCorrelationToken: undefined },
    )

    mockCommandExecute.mockResolvedValueOnce({
      result: { status: 'disconnected', channelId: CHANNEL_ID },
    })
    const disconnectRes = await POST(
      scopedRequest({ action: 'disconnect-channel', channelId: CHANNEL_ID }, `om_selected_org=${OTHER_ORG}`),
    )
    expect(disconnectRes.status).toBe(200)
    expect(mockCommandExecute).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        input: { channelId: CHANNEL_ID, userId: CALLER_USER, scope: { tenantId: CALLER_TENANT, organizationId: OTHER_ORG } },
        ctx: expect.objectContaining({
          selectedOrganizationId: OTHER_ORG,
          organizationIds: [OTHER_ORG],
          auth: expect.objectContaining({ orgId: OTHER_ORG }),
        }),
      }),
    )

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: DELIVERY_ID,
      status: 'sent',
      attempts: 1,
      providerKey: '__test_seed__',
      lastError: null,
      sentAt: null,
    })
    const deliveryRes = await POST(
      scopedRequest({ action: 'inspect-system-email-delivery', deliveryId: DELIVERY_ID }, `om_selected_org=${OTHER_ORG}`),
    )
    expect(deliveryRes.status).toBe(200)
    expect(mockFindOneWithDecryption).toHaveBeenLastCalledWith(
      mockEm,
      expect.anything(),
      { id: DELIVERY_ID, tenantId: CALLER_TENANT, organizationId: OTHER_ORG },
      undefined,
      { tenantId: CALLER_TENANT, organizationId: OTHER_ORG },
    )

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: CHANNEL_ID,
      tenantId: CALLER_TENANT,
      organizationId: OTHER_ORG,
      userId: CALLER_USER,
    })
    const emitRes = await POST(
      scopedRequest({ action: 'emit-inbound', channelId: CHANNEL_ID, subject: 'org-b' }, `om_selected_org=${OTHER_ORG}`),
    )
    expect(emitRes.status).toBe(201)
    expect(mockFindOneWithDecryption).toHaveBeenLastCalledWith(
      mockEm,
      expect.anything(),
      { id: CHANNEL_ID, tenantId: CALLER_TENANT, organizationId: OTHER_ORG, deletedAt: null },
      undefined,
      { tenantId: CALLER_TENANT, organizationId: OTHER_ORG },
    )
    expect(mockLoadAcl).toHaveBeenLastCalledWith(CALLER_USER, {
      tenantId: CALLER_TENANT,
      organizationId: OTHER_ORG,
    })
  })

  it('rejects unauthorized om_selected_org with 422 organization_selection_invalid and performs no mutations', async () => {
    const res = await POST(
      scopedRequest({ action: 'connect-channel' }, `om_selected_org=${THIRD_ORG}`),
    )

    expect(res.status).toBe(422)
    await expect(res.json()).resolves.toMatchObject({ code: 'organization_selection_invalid' })
    expect(mockCommandExecute).not.toHaveBeenCalled()
    expect(mockListCapturedMessages).not.toHaveBeenCalled()
  })

  it('fails closed with 403 on explicitly empty organization scope without falling back to home auth.orgId', async () => {
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel'],
      organizations: [],
    })

    const res = await POST(scopedRequest({ action: 'list-capture' }))

    expect(res.status).toBe(403)
    expect(mockListCapturedMessages).not.toHaveBeenCalled()
  })

  it('selects sole permitted organization without falling back to unpermitted home auth.orgId', async () => {
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel'],
      organizations: [OTHER_ORG],
    })

    const res = await POST(scopedRequest({ action: 'list-capture' }))

    expect(res.status).toBe(200)
    expect(mockListCapturedMessages).toHaveBeenCalledWith(
      { tenantId: CALLER_TENANT, organizationId: OTHER_ORG },
      { systemRecipient: undefined, captureCorrelationToken: undefined },
    )
  })

  it('fails closed with 403 when home org is unpermitted and multiple permitted orgs exist with no selection', async () => {
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel'],
      organizations: [OTHER_ORG, THIRD_ORG],
    })

    const res = await POST(scopedRequest({ action: 'connect-channel' }))

    expect(res.status).toBe(403)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('preserves null organizationId for unrestricted superadmin under All organizations', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: CALLER_USER,
      tenantId: CALLER_TENANT,
      orgId: null,
      actorOrgId: CALLER_ORG,
      actorTenantId: CALLER_TENANT,
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })

    const res = await POST(
      scopedRequest({ action: 'list-capture' }, 'om_selected_org=__all__'),
    )

    expect(res.status).toBe(200)
    expect(mockListCapturedMessages).toHaveBeenCalledWith(
      { tenantId: CALLER_TENANT, organizationId: null },
      { systemRecipient: undefined, captureCorrelationToken: undefined },
    )
  })

  it('fails closed with 403 when resolved scope tenantId mismatches auth.tenantId', async () => {
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: CALLER_USER,
      tenantId: CALLER_TENANT,
      orgId: CALLER_ORG,
      isSuperAdmin: true,
    })
    mockLoadAcl.mockResolvedValueOnce({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })

    const res = await POST(
      scopedRequest({ action: 'list-capture' }, `om_selected_tenant=${OTHER_TENANT}`),
    )

    expect(res.status).toBe(403)
    expect(mockListCapturedMessages).not.toHaveBeenCalled()
  })

  it('fails closed with 403 when organization selection is rejected solely by feature scope', async () => {
    const { resolveFeatureCheckContext } = await import(
      '@open-mercato/core/modules/directory/utils/organizationScope'
    )
    const featureScopedContainer = {
      resolve: (token: string) => {
        if (token === 'em') {
          return {
            find: async () => [
              { id: CALLER_ORG, ancestorIds: [], descendantIds: [] },
              { id: OTHER_ORG, ancestorIds: [], descendantIds: [] },
            ],
          }
        }
        if (token === 'rbacService') {
          return {
            loadAcl: async () => ({
              isSuperAdmin: false,
              features: ['communication_channels.connect_user_channel'],
              organizations: [CALLER_ORG, OTHER_ORG],
            }),
            resolveFeatureOrganizationAccess: async () => ({
              unrestricted: false,
              filterOrganizationIds: (orgs: Array<{ id: string }>) =>
                orgs.filter((org) => org.id === OTHER_ORG).map((org) => org.id),
            }),
          }
        }
        return undefined
      },
    }
    const req = scopedRequest({ action: 'list-capture' }, `om_selected_org=${CALLER_ORG}`)
    await resolveFeatureCheckContext({
      container: featureScopedContainer as never,
      auth: { sub: CALLER_USER, tenantId: CALLER_TENANT, orgId: CALLER_ORG },
      request: req,
      requiredFeatures: ['communication_channels.connect_user_channel'],
    })

    const res = await POST(req)

    expect(res.status).toBe(403)
    expect(mockListCapturedMessages).not.toHaveBeenCalled()
  })

  it('blocks mixed-role escalation under __all__ for shared connect-channel, seed-system-channel, and org-less shared emit-inbound', async () => {
    mockGetAuthFromRequest.mockResolvedValue({
      sub: CALLER_USER,
      tenantId: CALLER_TENANT,
      orgId: CALLER_ORG,
      isSuperAdmin: false,
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: [
        'communication_channels.connect_user_channel',
        'communication_channels.connect_tenant_channel',
        'communication_channels.manage',
      ],
      organizations: null,
    })
    mockUserHasAllFeatures.mockResolvedValue(true)
    mockResolveFeatureOrganizationAccess.mockResolvedValue({ unrestricted: false })

    const sharedConnectRes = await POST(
      scopedRequest({ action: 'connect-channel', shared: true }, 'om_selected_org=__all__'),
    )
    expect(sharedConnectRes.status).toBe(403)
    expect(mockCommandExecute).not.toHaveBeenCalled()

    const seedSystemRes = await POST(
      scopedRequest({ action: 'seed-system-channel' }, 'om_selected_org=__all__'),
    )
    expect(seedSystemRes.status).toBe(403)

    mockFindOneWithDecryption.mockResolvedValueOnce({
      id: CHANNEL_ID,
      tenantId: CALLER_TENANT,
      organizationId: null,
      userId: null,
    })
    const emitSharedRes = await POST(
      scopedRequest({ action: 'emit-inbound', channelId: CHANNEL_ID, subject: 'orgless' }, 'om_selected_org=__all__'),
    )
    expect(emitSharedRes.status).toBe(403)
    expect(mockEmitEvent).not.toHaveBeenCalled()

    // Non-__all__ seed-system-channel without any elevated channel feature is denied,
    // while communication_channels.admin in a concrete org is allowed.
    mockUserHasAllFeatures.mockResolvedValue(false)
    const deniedSystemSeed = await POST(
      scopedRequest({ action: 'seed-system-channel' }, `om_selected_org=${OTHER_ORG}`),
    )
    expect(deniedSystemSeed.status).toBe(403)

    mockUserHasAllFeatures.mockImplementation(
      async (_userId: string, features: string[]) => features.includes('communication_channels.admin'),
    )
    const adminSystemSeed = await POST(
      scopedRequest({ action: 'seed-system-channel' }, `om_selected_org=${OTHER_ORG}`),
    )
    // Passes RBAC and reaches credentials service lookup (503 in mock container without credentials service).
    expect(adminSystemSeed.status).toBe(503)
  })
})
