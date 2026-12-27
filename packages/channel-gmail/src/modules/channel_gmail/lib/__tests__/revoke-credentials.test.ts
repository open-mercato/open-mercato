/** @jest-environment node */

import { getGmailChannelAdapter } from '../adapter'
import { setGoogleOAuthClient } from '../oauth'

describe('GmailChannelAdapter.revokeCredentials', () => {
  afterEach(() => {
    setGoogleOAuthClient(null)
  })

  it('revokes refreshToken (falling back to accessToken) via Google OAuth client', async () => {
    const revokeToken = jest.fn(async () => undefined)
    setGoogleOAuthClient({
      buildAuthorizeUrl: jest.fn(),
      exchangeCode: jest.fn(),
      refreshToken: jest.fn(),
      fetchUserInfo: jest.fn(),
      revokeToken,
    })

    const adapter = getGmailChannelAdapter()
    const scope = { tenantId: 't-1', organizationId: 'o-1' }

    await adapter.revokeCredentials!({
      channelId: 'ch-1',
      credentials: { accessToken: 'at-1', refreshToken: 'rt-1' },
      scope,
    })
    expect(revokeToken).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'rt-1' }),
    )

    revokeToken.mockClear()
    await adapter.revokeCredentials!({
      channelId: 'ch-1',
      credentials: { accessToken: 'at-only' },
      scope,
    })
    expect(revokeToken).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'at-only' }),
    )
  })
})
