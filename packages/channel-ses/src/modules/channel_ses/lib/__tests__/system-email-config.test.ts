import { describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { isOperatorEmailCredentials } from '@open-mercato/core/modules/communication_channels/lib/system-email-provider-config'
import { registerSesSystemEmailConfigResolver } from '../system-email-config'

describe('registerSesSystemEmailConfigResolver', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.AWS_REGION
    delete process.env.AWS_SES_REGION
    delete process.env.EMAIL_FROM
    delete process.env.NOTIFICATIONS_EMAIL_FROM
    delete process.env.ADMIN_EMAIL
    registerSesSystemEmailConfigResolver()
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('always classifies SES channels as operator credentials even without env vars or with extra keys', () => {
    expect(isOperatorEmailCredentials('ses', { region: 'us-east-1', fromAddress: 'a@example.com' })).toBe(true)
    expect(
      isOperatorEmailCredentials('ses', {
        region: 'eu-west-1',
        fromAddress: 'a@example.com',
        apiKey: 'injected-dummy',
      }),
    ).toBe(true)
    expect(isOperatorEmailCredentials('ses', {})).toBe(true)
  })
})
