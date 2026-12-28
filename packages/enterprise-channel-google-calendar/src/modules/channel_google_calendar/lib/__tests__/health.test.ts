import { createGoogleCalendarHealthCheck } from '../health'
import { GoogleCalendarChannelAdapter } from '../channel-adapter'

const scope = { tenantId: 'tenant-1', organizationId: 'org-1' }
const primary = { clientId: 'calendar-client', clientSecret: 'calendar-secret' }
const fallback = { clientId: 'gmail-client', clientSecret: 'gmail-secret' }

describe('Google Calendar OAuth client health check', () => {
  const originalEnterprise = process.env.OM_ENABLE_ENTERPRISE_MODULES
  let adapter: GoogleCalendarChannelAdapter

  beforeAll(() => {
    process.env.OM_ENABLE_ENTERPRISE_MODULES = 'true'
    adapter = new GoogleCalendarChannelAdapter()
  })

  afterAll(() => {
    if (originalEnterprise === undefined) delete process.env.OM_ENABLE_ENTERPRISE_MODULES
    else process.env.OM_ENABLE_ENTERPRISE_MODULES = originalEnterprise
  })

  it('uses the same Gmail fallback as OAuth connect and keeps credentials out of the result', async () => {
    const resolve = jest.fn(async (id: string) => id === 'channel_gmail' ? fallback : null)
    const check = createGoogleCalendarHealthCheck({ resolve }, adapter)
    const originalKey = process.env.OM_HUB_OAUTH_STATE_KEY
    process.env.OM_HUB_OAUTH_STATE_KEY = 'test-hub-oauth-state-key'
    try {
      const credentials = await check.resolveCredentials(scope)
      expect(credentials).toEqual(fallback)
      expect(resolve).toHaveBeenCalledWith('channel_gmail', { ...scope, userId: null })
      await expect(check.check(credentials, scope)).resolves.toEqual({
        status: 'healthy',
        message: 'Google Calendar OAuth client configured',
        details: { clientIdConfigured: true },
      })
    } finally {
      if (originalKey === undefined) delete process.env.OM_HUB_OAUTH_STATE_KEY
      else process.env.OM_HUB_OAUTH_STATE_KEY = originalKey
    }
  })

  it('prefers the organization’s Google Calendar configuration to Gmail', async () => {
    const resolve = jest.fn(async (id: string) => id === 'channel_google_calendar' ? primary : fallback)
    const check = createGoogleCalendarHealthCheck({ resolve }, adapter)

    await expect(check.resolveCredentials({ ...scope, userId: 'user-1' })).resolves.toEqual(primary)
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(resolve).toHaveBeenCalledWith('channel_google_calendar', { ...scope, userId: null })
  })
})
