/** @jest-environment node */

import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { DELETE } from '../route'

const mockGetAuthFromRequest = jest.fn()
const mockResolveOrgScope = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockLoadAcl = jest.fn()
const mockCommandExecute = jest.fn()
const mockValidateGuard = jest.fn()
const mockGetChannelAdapter = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/core/modules/directory/utils/organizationScope', () => ({
  resolveOrganizationScopeForRequest: (...args: unknown[]) => mockResolveOrgScope(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => ({
    resolve: (token: string) => {
      if (token === 'em') return { fork: () => ({}) }
      if (token === 'rbacService') return { loadAcl: mockLoadAcl }
      if (token === 'commandBus') return { execute: mockCommandExecute }
      return null
    },
  })),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('../../../../../lib/adapter-registry-singleton', () => ({
  getChannelAdapter: (...args: unknown[]) => mockGetChannelAdapter(...args),
}))

jest.mock('../../../../../lib/route-mutation-guard', () => ({
  validateRouteMutationGuard: (...args: unknown[]) => mockValidateGuard(...args),
}))

const CHANNEL_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const ORG_ID = '44444444-4444-4444-8444-444444444444'

describe('DELETE /api/communication_channels/channels/[id] — calendar permission & ownership policy', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID })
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
    })
    mockValidateGuard.mockResolvedValue({ afterSuccess: jest.fn(async () => undefined) })
    mockCommandExecute.mockResolvedValue({ result: { status: 'deleted', channelId: CHANNEL_ID } })
  })

  it('returns 403 when caller lacks calendar_sync.connect for a calendar channel', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'google_calendar',
      channelType: 'calendar',
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel'],
      organizations: [ORG_ID],
    })

    const res = await DELETE(
      new Request(`https://app.example.test/api/communication_channels/channels/${CHANNEL_ID}`, {
        method: 'DELETE',
      }),
      { params: { id: CHANNEL_ID } },
    )
    expect(res.status).toBe(403)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('preserves the status and response body when an interceptor rejects deletion', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'google_calendar',
      channelType: 'calendar',
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel', 'calendar_sync.connect'],
      organizations: [ORG_ID],
    })
    const body = { error: 'Blocked by policy' }
    mockCommandExecute.mockRejectedValueOnce(new CommandInterceptorError('Blocked', { status: 403, body }))

    const response = await DELETE(
      new Request(`https://app.example.test/api/communication_channels/channels/${CHANNEL_ID}`, { method: 'DELETE' }),
      { params: { id: CHANNEL_ID } },
    )
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual(body)
  })

  it('deletes owned calendar channel (including org-less calendar channel) when caller holds both permissions', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: USER_ID,
      tenantId: TENANT_ID,
      organizationId: null,
      providerKey: 'google_calendar',
      channelType: 'calendar',
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel', 'calendar_sync.connect'],
      organizations: [ORG_ID],
    })

    const res = await DELETE(
      new Request(`https://app.example.test/api/communication_channels/channels/${CHANNEL_ID}`, {
        method: 'DELETE',
      }),
      { params: { id: CHANNEL_ID } },
    )
    expect(res.status).toBe(204)
    expect(mockCommandExecute).toHaveBeenCalledWith(
      'communication_channels.channel.delete',
      expect.objectContaining({
        input: expect.objectContaining({
          channelId: CHANNEL_ID,
          userId: USER_ID,
          scope: { tenantId: TENANT_ID, organizationId: null },
        }),
      }),
    )
  })

  it('masks another user calendar channel as 404 (not 403) when caller lacks calendar_sync.connect', async () => {
    mockFindOneWithDecryption.mockResolvedValue({
      id: CHANNEL_ID,
      userId: '99999999-9999-4999-8999-999999999999',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      providerKey: 'google_calendar',
      channelType: 'calendar',
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: false,
      features: ['communication_channels.connect_user_channel'],
      organizations: [ORG_ID],
    })

    const res = await DELETE(
      new Request(`https://app.example.test/api/communication_channels/channels/${CHANNEL_ID}`, {
        method: 'DELETE',
      }),
      { params: { id: CHANNEL_ID } },
    )
    expect(res.status).toBe(404)
    expect(mockCommandExecute).not.toHaveBeenCalled()
  })

  it('deletes owned calendar channel across non-home organization and All organizations scope', async () => {
    const OTHER_ORG_ID = '55555555-5555-4555-8555-555555555555'
    mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: null, isSuperAdmin: true })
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
      channelType: 'calendar',
    })
    mockLoadAcl.mockResolvedValue({
      isSuperAdmin: true,
      features: ['*'],
      organizations: null,
    })

    const res = await DELETE(
      new Request(`https://app.example.test/api/communication_channels/channels/${CHANNEL_ID}`, {
        method: 'DELETE',
      }),
      { params: { id: CHANNEL_ID } },
    )
    expect(res.status).toBe(204)
    expect(mockCommandExecute).toHaveBeenCalledWith(
      'communication_channels.channel.delete',
      expect.objectContaining({
        input: expect.objectContaining({
          channelId: CHANNEL_ID,
          scope: { tenantId: TENANT_ID, organizationId: OTHER_ORG_ID },
        }),
      }),
    )
  })
})
