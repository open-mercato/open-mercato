import { describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { isOperatorEmailCredentials } from '@open-mercato/core/modules/communication_channels/lib/system-email-provider-config'
import { registerResendSystemEmailConfigResolver } from '../system-email-config'

describe('registerResendSystemEmailConfigResolver', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.RESEND_API_KEY
    delete process.env.EMAIL_FROM
    delete process.env.NOTIFICATIONS_EMAIL_FROM
    delete process.env.ADMIN_EMAIL
    registerResendSystemEmailConfigResolver()
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('detects operator RESEND_API_KEY even when EMAIL_FROM is unset', () => {
    process.env.RESEND_API_KEY = 're_operator_secret'

    expect(isOperatorEmailCredentials('resend', { apiKey: 're_operator_secret' })).toBe(true)
    expect(isOperatorEmailCredentials('resend', { apiKey: '  re_operator_secret  ' })).toBe(true)
    expect(isOperatorEmailCredentials('resend', { apiKey: 're_tenant_secret' })).toBe(false)
    expect(isOperatorEmailCredentials('resend', {})).toBe(false)
  })

  it('returns false when RESEND_API_KEY is unset', () => {
    expect(isOperatorEmailCredentials('resend', { apiKey: 're_tenant_secret' })).toBe(false)
    expect(isOperatorEmailCredentials('resend', {})).toBe(false)
  })
})
