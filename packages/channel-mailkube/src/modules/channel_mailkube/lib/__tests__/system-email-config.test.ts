import { getSystemEmailProviderConfigResolver } from '@open-mercato/core/modules/communication_channels/lib/system-email-provider-config'
import { registerMailkubeSystemEmailConfigResolver } from '../system-email-config'

describe('Mailkube system email config resolver', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.OM_INTEGRATION_MAILKUBE_API_KEY
    delete process.env.NOTIFICATIONS_EMAIL_FROM
    delete process.env.EMAIL_FROM
    delete process.env.ADMIN_EMAIL
    registerMailkubeSystemEmailConfigResolver()
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('is configured only with both a key and a sender', () => {
    const resolver = getSystemEmailProviderConfigResolver('mailkube')
    expect(resolver?.isConfigured()).toBe(false)

    process.env.OM_INTEGRATION_MAILKUBE_API_KEY = 'mk_operator'
    expect(resolver?.isConfigured()).toBe(false)

    process.env.EMAIL_FROM = 'system@operator.example'
    expect(resolver?.isConfigured()).toBe(true)
  })

  it('resolves the env credentials, or only the caller sender when there are none', () => {
    const resolver = getSystemEmailProviderConfigResolver('mailkube')
    expect(resolver?.resolveCredentials({ fromAddress: 'caller@example.com' })).toEqual({ fromAddress: 'caller@example.com' })

    process.env.OM_INTEGRATION_MAILKUBE_API_KEY = 'mk_operator'
    process.env.EMAIL_FROM = 'system@operator.example'
    expect(resolver?.resolveCredentials({ fromAddress: 'caller@example.com' })).toEqual({
      apiKey: 'mk_operator',
      fromAddress: 'system@operator.example',
    })
  })
})
