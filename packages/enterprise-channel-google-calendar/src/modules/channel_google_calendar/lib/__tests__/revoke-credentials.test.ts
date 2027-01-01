/** @jest-environment node */

import { setGoogleOAuthClient } from '@open-mercato/google-auth'
import { createGoogleCalendarChannelAdapter } from '../channel-adapter'

describe('GoogleCalendarChannelAdapter.revokeCredentials', () => {
  const prevEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES

  beforeEach(() => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
  })

  afterEach(() => {
    setGoogleOAuthClient(null)
    if (prevEnterprise === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    else process.env.OM_ENABLE_ENTERPRISE_MODULES = prevEnterprise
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

    const adapter = createGoogleCalendarChannelAdapter()
    await adapter.revokeCredentials({
      channelId: 'ch-cal-1',
      credentials: { accessToken: 'at-cal', refreshToken: 'rt-cal' },
      scope: { tenantId: 't-1', organizationId: 'o-1' },
    })

    expect(revokeToken).toHaveBeenCalledWith(
      expect.objectContaining({ token: 'rt-cal' }),
    )
  })
})
