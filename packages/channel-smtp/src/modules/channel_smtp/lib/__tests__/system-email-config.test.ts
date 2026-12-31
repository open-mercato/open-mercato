import { describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { isOperatorEmailCredentials } from '@open-mercato/core/modules/communication_channels/lib/system-email-provider-config'
import { registerSmtpSystemEmailConfigResolver } from '../system-email-config'

describe('registerSmtpSystemEmailConfigResolver', () => {
  const originalEnv = process.env

  beforeEach(() => {
    process.env = { ...originalEnv }
    delete process.env.SMTP_HOST
    delete process.env.SMTP_USER
    delete process.env.SMTP_PASSWORD
    delete process.env.EMAIL_FROM
    delete process.env.NOTIFICATIONS_EMAIL_FROM
    delete process.env.ADMIN_EMAIL
    registerSmtpSystemEmailConfigResolver()
  })

  afterEach(() => {
    process.env = originalEnv
  })

  it('detects operator SMTP_PASSWORD even when SMTP_HOST and EMAIL_FROM are unset', () => {
    process.env.SMTP_PASSWORD = 'op-smtp-password'

    expect(isOperatorEmailCredentials('smtp', { password: 'op-smtp-password' })).toBe(true)
    expect(isOperatorEmailCredentials('smtp', { password: '  op-smtp-password  ' })).toBe(true)
    expect(isOperatorEmailCredentials('smtp', { password: 'tenant-password' })).toBe(false)
    expect(isOperatorEmailCredentials('smtp', {})).toBe(false)
  })

  it('returns false when SMTP_PASSWORD is unset', () => {
    expect(isOperatorEmailCredentials('smtp', { password: 'tenant-password' })).toBe(false)
    expect(isOperatorEmailCredentials('smtp', {})).toBe(false)
  })
})
