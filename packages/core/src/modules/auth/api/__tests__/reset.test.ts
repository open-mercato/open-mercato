import { POST as scheduleReset } from '@open-mercato/core/modules/auth/api/reset'
import { createElement } from 'react'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { SendEmailOptions } from '@open-mercato/shared/lib/email/send'
import { clearRegisteredEmailTransportForTests, registerEmailTransport } from '@open-mercato/shared/lib/email/transport'
import { sendSystemEmail } from '@open-mercato/core/modules/communication_channels/lib/system-email'
import { registerSystemEmailProviderConfigResolver } from '@open-mercato/core/modules/communication_channels/lib/system-email-provider-config'

const mockAfter = jest.fn<void, [() => Promise<void>]>()
jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: (callback: () => Promise<void>) => mockAfter(callback),
}))

async function POST(request: Request) {
  mockAfter.mockClear()
  const response = await scheduleReset(request)
  for (const [callback] of mockAfter.mock.calls) await callback()
  return response
}

const mockRequestPasswordReset = jest.fn()
const mockFindUsersByEmail = jest.fn()
const mockFindUserByEmailAndTenant = jest.fn()
const mockSendEmail = jest.fn()
const mockCheckAuthRateLimit = jest.fn()
const mockIsUserEffectivelySuperAdmin = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockResetPasswordEmail = jest.fn<unknown, [{ resetUrl: string }]>((props) => props)
const mockEmitAuthEvent = jest.fn(async (_eventId: string, _payload: Record<string, unknown>, _options?: Record<string, unknown>) => undefined)

<<<<<<< HEAD
=======
const mockCreateNotification = jest.fn()
const mockConsumeStaffResetEmailBudget = jest.fn()

>>>>>>> 5c10918d63 (fix(auth): group IPv6 /64 prefixes and add per-account and recipient rate limits (#13907) (#14226))
const mockContainer = {
  dispose: jest.fn(async () => undefined),
  resolve: jest.fn((name: string) => {
    if (name === 'authService') {
      return {
        requestPasswordReset: mockRequestPasswordReset,
        findUsersByEmail: mockFindUsersByEmail,
        findUserByEmailAndTenant: mockFindUserByEmailAndTenant,
      }
    }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn((args: unknown) => mockSendEmail(args)),
}))

jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  isUserEffectivelySuperAdmin: (...args: unknown[]) => mockIsUserEffectivelySuperAdmin(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
}))

jest.mock('@open-mercato/core/modules/auth/emails/ResetPasswordEmail', () => ({
  __esModule: true,
  default: jest.fn((props: { resetUrl: string }) => mockResetPasswordEmail(props)),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    translate: (_key: string, fallback: string) => fallback,
  })),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationBuilder', () => ({
  buildNotificationFromType: jest.fn(() => ({})),
}))

jest.mock('@open-mercato/core/modules/notifications/lib/notificationService', () => ({
  resolveNotificationService: jest.fn(() => ({
    create: jest.fn(async () => undefined),
  })),
}))

jest.mock('@open-mercato/core/modules/auth/notifications', () => ({
  __esModule: true,
  default: [],
}))

jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: jest.fn((args: unknown) => mockCheckAuthRateLimit(args)),
}))

jest.mock('@open-mercato/core/modules/auth/lib/resetEmailBudget', () => ({
  consumeStaffResetEmailBudget: (...args: unknown[]) => mockConsumeStaffResetEmailBudget(...args),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/config', () => ({
  readEndpointRateLimitConfig: jest.fn((_prefix: string, defaults: Record<string, unknown>) => defaults),
}))

jest.mock('@open-mercato/shared/lib/ratelimit/helpers', () => ({
  rateLimitErrorSchema: {},
  shouldBypassRateLimitInTestMode: jest.fn(() => false),
}))

jest.mock('@open-mercato/core/modules/auth/events', () => ({
  emitAuthEvent: (eventId: string, payload: Record<string, unknown>, options?: Record<string, unknown>) =>
    mockEmitAuthEvent(eventId, payload, options),
}))

const originalEnv = process.env
const tenantUser = {
  id: 'user-1',
  email: 'staff@example.com',
  tenantId: 'tenant-1',
  organizationId: 'org-1',
}

function makeResetRequest(url: string, headers: Record<string, string> = {}) {
  const body = new URLSearchParams()
  body.set('email', 'staff@example.com')
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: body.toString(),
  })
}

describe('POST /api/auth/reset', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    process.env = {
      ...originalEnv,
      APP_URL: 'https://app.example.com',
      NEXT_PUBLIC_APP_URL: undefined,
      APP_ALLOWED_ORIGINS: undefined,
    }
    mockCheckAuthRateLimit.mockResolvedValue({ error: null })
    mockConsumeStaffResetEmailBudget.mockResolvedValue(true)
    mockIsUserEffectivelySuperAdmin.mockResolvedValue(false)
    mockFindUsersByEmail.mockReset()
    mockFindUserByEmailAndTenant.mockReset()
    mockFindUsersByEmail.mockResolvedValue([tenantUser])
    mockFindUserByEmailAndTenant.mockResolvedValue(tenantUser)
    mockRequestPasswordReset.mockResolvedValue({
      user: {
        id: 'user-1',
        email: 'staff@example.com',
        tenantId: null,
        organizationId: null,
      },
      token: 'reset-token-1',
    })
    mockSendEmail.mockResolvedValue(undefined)
  })

  afterAll(() => {
    process.env = originalEnv
  })

  test('builds the reset link from APP_URL', async () => {
    const res = await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(res.status).toBe(200)
    expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com')
    expect(mockResetPasswordEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        resetUrl: 'https://app.example.com/reset/reset-token-1',
      }),
    )
  })

  test('allows local loopback origin mismatches outside production', async () => {
    process.env = {
      ...process.env,
      APP_URL: 'http://localhost:3000',
      NODE_ENV: 'test',
    }

    const res = await POST(makeResetRequest('http://127.0.0.1:5001/api/auth/reset'))

    expect(res.status).toBe(200)
    expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com')
    expect(mockResetPasswordEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        resetUrl: 'http://localhost:3000/reset/reset-token-1',
      }),
    )
  })

  test('allows equivalent loopback proxy origins in production', async () => {
    process.env = {
      ...process.env,
      APP_URL: 'http://127.0.0.1:3000',
      NODE_ENV: 'production',
    }

    const res = await POST(makeResetRequest('http://127.0.0.1:3000/api/auth/reset', {
      host: '127.0.0.1:3000',
      'x-forwarded-host': 'localhost:3000',
      'x-forwarded-proto': 'https',
    }))

    expect(res.status).toBe(200)
    expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com')
    expect(mockResetPasswordEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        resetUrl: 'http://127.0.0.1:3000/reset/reset-token-1',
      }),
    )
  })

  test('rejects a poisoned host before issuing a reset token', async () => {
    const res = await POST(makeResetRequest('https://evil.example/api/auth/reset'))
    const body = await res.json()

    expect(res.status).toBe(400)
    expect(body.error).toBe('Invalid request origin')
    expect(mockRequestPasswordReset).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  test('fails closed in production when APP_URL is missing', async () => {
    process.env = {
      ...process.env,
      APP_URL: undefined,
      NODE_ENV: 'production',
    }

    const res = await POST(makeResetRequest('https://app.example.com/api/auth/reset'))
    const body = await res.json()

    expect(res.status).toBe(500)
    expect(body.error).toBe('Password reset is not configured')
    expect(mockRequestPasswordReset).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  test('emits auth.password.reset.requested once a token has been issued', async () => {
    mockRequestPasswordReset.mockResolvedValueOnce({
      user: {
        id: 'user-1',
        email: 'staff@example.com',
        tenantId: 'tenant-1',
        organizationId: 'org-1',
      },
      token: 'reset-token-1',
    })

    await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(mockEmitAuthEvent).toHaveBeenCalledWith('auth.password.reset.requested', {
      id: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      at: expect.any(String),
    }, { persistent: true })
  })

  test('does not emit auth.password.reset.requested for an unknown account', async () => {
    mockFindUsersByEmail.mockResolvedValueOnce([])

    const res = await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(res.status).toBe(200)
    expect(mockRequestPasswordReset).not.toHaveBeenCalled()
    expect(mockEmitAuthEvent).not.toHaveBeenCalled()
  })

  test('never carries the reset token in the emitted payload', async () => {
    await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)
    const payload = mockEmitAuthEvent.mock.calls[0]?.[1] as Record<string, unknown>
    expect(JSON.stringify(payload)).not.toContain('reset-token-1')
  })

  test('identifies the user by id only, keeping the email out of the durable payload', async () => {
    await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)
    const payload = mockEmitAuthEvent.mock.calls[0]?.[1] as Record<string, unknown>
    expect(payload).not.toHaveProperty('email')
    expect(JSON.stringify(payload)).not.toContain('staff@example.com')
  })

  test('returns success even when email delivery fails', async () => {
    mockSendEmail.mockRejectedValueOnce(new Error('RESEND_API_KEY is not set'))

    const res = await POST(makeResetRequest('https://app.example.com/api/auth/reset'))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true })
    expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com')
  })

  test('keeps the generic reset response and skips delivery when the privilege check fails', async () => {
    mockRequestPasswordReset.mockResolvedValueOnce({ user: tenantUser, token: 'test-token' })
    mockIsUserEffectivelySuperAdmin.mockRejectedValueOnce(new Error('ACL unavailable'))

    const response = await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(await response.json()).toEqual({ ok: true })
    expect(response.status).toBe(200)
    expect(mockSendEmail).not.toHaveBeenCalled()
  })

  test.each([
    { isSuperAdmin: true, expectedRef: 'instance', expectedFrom: 'operator@example.com' },
    { isSuperAdmin: false, expectedRef: 'organization', expectedFrom: 'organization@example.com' },
  ])('delivers the reset with $expectedRef credentials (superadmin=$isSuperAdmin)', async ({
    isSuperAdmin, expectedRef, expectedFrom,
  }) => {
    process.env = {
      ...process.env,
      SYSTEM_EMAIL_PROVIDER: 'reset-test',
      SYSTEM_EMAIL_CHANNEL_ID: 'organization-channel',
      NOTIFICATIONS_EMAIL_FROM: 'operator@example.com',
      OM_DISABLE_EMAIL_DELIVERY: 'false',
      OM_TEST_MODE: 'false',
    }
    mockRequestPasswordReset.mockResolvedValueOnce({ user: tenantUser, token: 'test-token' })
    mockIsUserEffectivelySuperAdmin.mockResolvedValueOnce(isSuperAdmin)
    mockResetPasswordEmail.mockReturnValueOnce(createElement('p', null, 'Password reset'))
    mockFindOneWithDecryption.mockResolvedValueOnce({
      providerKey: 'reset-test',
      channelType: 'email',
      organizationId: tenantUser.organizationId,
      isActive: true,
      status: 'connected',
    })
    registerSystemEmailProviderConfigResolver({
      providerKey: 'reset-test',
      isConfigured: () => true,
      resolveCredentials: ({ fromAddress }) => ({ reference: 'instance', fromAddress }),
    })
    const resolveCredentials = jest.fn(async () => ({ reference: 'organization', fromAddress: 'organization@example.com' }))
    const sendMessage = jest.fn(async () => ({ status: 'sent' }))
    const convertOutbound = jest.fn(async () => ({ content: { text: 'Password reset' }, metadata: {} }))
    const services: Record<string, unknown> = {
      em: { fork: () => ({}) },
      channelAdapterRegistry: { get: () => ({ sendMessage, convertOutbound }) },
      integrationCredentialsService: { resolve: resolveCredentials },
    }
    const container = { resolve: (name: string) => services[name] } as unknown as AppContainer
    registerEmailTransport({ id: 'reset-test', send: (payload) => sendSystemEmail(container, payload) })
    const { sendEmail } = jest.requireActual<{ sendEmail: (options: SendEmailOptions) => Promise<void> }>(
      '@open-mercato/shared/lib/email/send',
    )
    mockSendEmail.mockImplementationOnce(sendEmail)

    try {
      const response = await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(await response.json()).toEqual({ ok: true })
      expect(sendMessage).toHaveBeenCalledTimes(1)
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        credentials: { reference: expectedRef, fromAddress: expectedFrom },
      }))
      expect(convertOutbound).toHaveBeenCalledWith(expect.objectContaining({
        channelMetadata: expect.objectContaining({ to: tenantUser.email, from: expectedFrom }),
      }))
      expect(resolveCredentials).toHaveBeenCalledTimes(isSuperAdmin ? 0 : 1)
      expect(mockResetPasswordEmail).toHaveBeenCalledWith(expect.objectContaining({
        resetUrl: 'https://app.example.com/reset/test-token?tenant=tenant-1',
      }))
    } finally {
      clearRegisteredEmailTransportForTests()
      mockFindOneWithDecryption.mockReset()
    }
  })

  describe('tenant continuity in the reset link', () => {
    function resolveTenantBoundUser(tenantId: unknown) {
      mockRequestPasswordReset.mockResolvedValueOnce({
        user: { id: 'user-1', email: 'staff@example.com', tenantId, organizationId: 'org-1' },
        token: 'reset-token-1',
      })
    }

    test('carries the resolved tenant so the link lands on the tenant login entry', async () => {
      resolveTenantBoundUser('tenant-1')

      await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(mockResetPasswordEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          resetUrl: 'https://app.example.com/reset/reset-token-1?tenant=tenant-1',
        }),
      )
    })

    test('leaves a tenantless user on the generic reset link', async () => {
      await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(mockResetPasswordEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          resetUrl: 'https://app.example.com/reset/reset-token-1',
        }),
      )
    })

    test('escapes a tenant id that would otherwise alter the link', async () => {
      resolveTenantBoundUser('a&b=c')

      await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

      const { resetUrl } = mockResetPasswordEmail.mock.calls[0]?.[0] as { resetUrl: string }
      const parsed = new URL(resetUrl)
      expect(parsed.pathname).toBe('/reset/reset-token-1')
      expect([...parsed.searchParams.keys()]).toEqual(['tenant'])
      expect(parsed.searchParams.get('tenant')).toBe('a&b=c')
    })

    test('ignores a tenant supplied by the caller and uses the resolved user instead', async () => {
      resolveTenantBoundUser('tenant-1')
      const body = new URLSearchParams()
      body.set('email', 'staff@example.com')
      body.set('tenant', 'forged-tenant')

      await POST(new Request('https://app.example.com/api/auth/reset?tenant=forged-tenant', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      }))

      const { resetUrl } = mockResetPasswordEmail.mock.calls[0]?.[0] as { resetUrl: string }
      expect(new URL(resetUrl).searchParams.get('tenant')).toBe('tenant-1')
      expect(resetUrl).not.toContain('forged-tenant')
    })

<<<<<<< HEAD
    test('keeps the generic response for an unknown account without sending mail', async () => {
      mockRequestPasswordReset.mockResolvedValueOnce(null)
=======
    test.each([undefined, selectedTenantId])('responds generically when lookup yields no account (tenant=%s)', async (tenantId) => {
      if (tenantId) mockFindUserByEmailAndTenant.mockResolvedValueOnce(null)
      else mockFindUsersByEmail.mockResolvedValueOnce([])
>>>>>>> 5c10918d63 (fix(auth): group IPv6 /64 prefixes and add per-account and recipient rate limits (#13907) (#14226))

      const res = await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
      expect(mockConsumeStaffResetEmailBudget).not.toHaveBeenCalled()
      expect(mockRequestPasswordReset).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
      expect(mockEmitAuthEvent).not.toHaveBeenCalled()
      expect(mockCreateNotification).not.toHaveBeenCalled()
    })

    test('does not apply a per-recipient HTTP accountConfig on reset requests (#13907)', async () => {
      await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(mockCheckAuthRateLimit).toHaveBeenCalledWith(expect.objectContaining({
        compoundIdentifier: 'staff@example.com',
      }))
      const callArg = mockCheckAuthRateLimit.mock.calls[0]?.[0] as { accountConfig?: unknown }
      expect(callArg.accountConfig).toBeUndefined()
    })

    test('skips token minting and email delivery when the per-recipient email budget is exhausted (#13907)', async () => {
      mockConsumeStaffResetEmailBudget.mockResolvedValueOnce(false)

      const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
      expect(mockFindUsersByEmail).toHaveBeenCalledWith('staff@example.com')
      expect(mockConsumeStaffResetEmailBudget).toHaveBeenCalledWith(
        expect.objectContaining({ resolve: mockContainer.resolve }),
        { email: 'staff@example.com' },
      )
      expect(mockRequestPasswordReset).not.toHaveBeenCalled()
      expect(mockSendEmail).not.toHaveBeenCalled()
    })
  })
})
