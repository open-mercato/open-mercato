const emitMock = jest.fn(async () => {})

jest.mock('../../events', () => ({
  emitCommunicationChannelsEvent: (...args: unknown[]) => emitMock(...args),
}))

import { markChannelRequiresReauth } from '../channel-reauth'
import { resolveOAuthClientCredentials } from '../oauth-client-config'
import { refreshCredentialsIfNeeded } from '../credential-refresh'
import type { ChannelAdapter } from '../adapter'

describe('markChannelRequiresReauth', () => {
  beforeEach(() => {
    emitMock.mockClear()
  })

  it('updates connected/error rows conditionally and emits only after commit', async () => {
    const execute = jest.fn(async () => [
      {
        id: 'ch-1',
        provider_key: 'google_calendar',
        channel_type: 'calendar',
        organization_id: 'org-1',
      },
    ])
    const em = { getConnection: () => ({ execute }) } as never

    const res = await markChannelRequiresReauth(em, {
      channelId: 'ch-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      reason: 'invalid_grant',
    })

    expect(res.matched).toBe(true)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(String(execute.mock.calls[0][0])).toContain('"lifecycle_generation" = "lifecycle_generation" + 1')
    expect(emitMock).not.toHaveBeenCalled()

    await res.emitAfterCommit()
    expect(emitMock).toHaveBeenCalledWith(
      'communication_channels.channel.requires_reauth',
      expect.objectContaining({
        channelId: 'ch-1',
        providerKey: 'google_calendar',
        channelType: 'calendar',
        reason: 'invalid_grant',
      }),
      { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' },
    )
  })

  it('preserves organizationId: null in emit options for tenant-wide channels even when input.organizationId is set', async () => {
    const execute = jest.fn(async () => [
      { id: 'ch-wide', provider_key: 'imap', channel_type: 'email', organization_id: null },
    ])
    const em = { getConnection: () => ({ execute }) } as never

    const res = await markChannelRequiresReauth(em, {
      channelId: 'ch-wide',
      tenantId: 'tenant-1',
      organizationId: 'org-caller',
      reason: 'invalid_grant',
    })

    await res.emitAfterCommit()
    expect(emitMock).toHaveBeenCalledWith(
      'communication_channels.channel.requires_reauth',
      expect.objectContaining({ channelId: 'ch-wide', tenantId: 'tenant-1' }),
      { persistent: true, tenantId: 'tenant-1', organizationId: null },
    )
  })

  it('returns matched=false and skips emission when channel is already disconnected', async () => {
    const execute = jest.fn(async () => [])
    const em = { getConnection: () => ({ execute }) } as never

    const res = await markChannelRequiresReauth(em, {
      channelId: 'ch-2',
      tenantId: 'tenant-1',
      reason: 'invalid_grant',
    })

    expect(res.matched).toBe(false)
    await res.emitAfterCommit()
    expect(emitMock).not.toHaveBeenCalled()
  })
})

describe('resolveOAuthClientCredentials fallback & issuing-client match', () => {
  it('falls back to gmail when google_calendar has no own client config', async () => {
    const resolve = jest.fn(async (integrationId: string) => {
      if (integrationId === 'channel_gmail') {
        return { clientId: 'gmail-client-id', clientSecret: 'gmail-secret' }
      }
      return null
    })

    const creds = await resolveOAuthClientCredentials(
      { resolve },
      'google_calendar',
      { tenantId: 't-1', organizationId: 'o-1' },
      { fallbackProviderKeys: ['gmail'] },
    )

    expect(creds).toEqual({ clientId: 'gmail-client-id', clientSecret: 'gmail-secret' })
  })

  it('prefers own row over fallback when matchClientId is absent', async () => {
    const resolve = jest.fn(async (integrationId: string) => {
      if (integrationId === 'channel_google_calendar') {
        return { clientId: 'gcal-client-id', clientSecret: 'gcal-secret' }
      }
      if (integrationId === 'channel_gmail') {
        return { clientId: 'gmail-client-id', clientSecret: 'gmail-secret' }
      }
      return null
    })

    const creds = await resolveOAuthClientCredentials(
      { resolve },
      'google_calendar',
      { tenantId: 't-1', organizationId: 'o-1' },
      { fallbackProviderKeys: ['gmail'] },
    )

    expect(creds?.clientId).toBe('gcal-client-id')
  })

  it('matches the issuing client from fallback rows when a dedicated client was added later', async () => {
    const resolve = jest.fn(async (integrationId: string) => {
      if (integrationId === 'channel_google_calendar') {
        return { clientId: 'gcal-client-id', clientSecret: 'gcal-secret' }
      }
      if (integrationId === 'channel_gmail') {
        return { clientId: 'gmail-client-id', clientSecret: 'gmail-secret' }
      }
      return null
    })

    const refreshCredentials = jest.fn(async () => ({
      credentials: { accessToken: 'new-token', refreshToken: 'rt-1' },
      expiresAt: new Date(Date.now() + 3600_000),
    }))
    const saveById = jest.fn(async () => {})

    const adapter = {
      providerKey: 'google_calendar',
      channelType: 'calendar',
      oauthClientFallbackProviderKeys: ['gmail'],
      refreshCredentials,
    } as unknown as ChannelAdapter

    const res = await refreshCredentialsIfNeeded(
      {
        adapter,
        channelId: 'ch-refresh-1',
        credentialsRef: 'cred-ref-1',
        credentials: {
          accessToken: 'old-token',
          refreshToken: 'rt-1',
          oauthClientId: 'gmail-client-id',
          expiresAt: new Date(Date.now() - 10_000).toISOString(),
        },
        scope: { tenantId: 't-1', organizationId: 'o-1', userId: 'u-1' },
      },
      { credentialsService: { resolve, saveById } as never },
    )

    expect(res.refreshed).toBe(true)
    expect(refreshCredentials).toHaveBeenCalledWith(
      expect.objectContaining({
        oauthClient: { clientId: 'gmail-client-id', clientSecret: 'gmail-secret' },
      }),
    )
    expect(res.credentials.oauthClientId).toBe('gmail-client-id')
    expect(saveById).toHaveBeenCalledWith(
      'cred-ref-1',
      'channel_google_calendar',
      expect.objectContaining({ oauthClientId: 'gmail-client-id' }),
      expect.any(Object),
    )
  })
})
