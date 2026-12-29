import { POST } from '@open-mercato/core/modules/auth/api/reset'
import { MAX_UNHINTED_STAFF_RESET_TARGETS } from '@open-mercato/core/modules/auth/lib/multiTenantEmail'
import { AsyncLocalStorage } from 'node:async_hooks'
import { getCurrentCacheTenant, runWithCacheTenant } from '@open-mercato/cache'
import { after, NextResponse } from 'next/server'
import { bindRequestScopeContainer, getRequestScopeContainer, runInOwnedRequestScope } from '@open-mercato/shared/lib/di/request-scope'
import { createElement } from 'react'
import type { AppContainer } from '@open-mercato/shared/lib/di/container'
import type { SendEmailOptions } from '@open-mercato/shared/lib/email/send'
import { clearRegisteredEmailTransportForTests, registerEmailTransport } from '@open-mercato/shared/lib/email/transport'
import { sendSystemEmail } from '@open-mercato/core/modules/communication_channels/lib/system-email'
import { registerSystemEmailProviderConfigResolver } from '@open-mercato/core/modules/communication_channels/lib/system-email-provider-config'

const mockRequestPasswordReset = jest.fn()
const mockRequestPasswordResetForUser = jest.fn()
const mockFindUsersByEmail = jest.fn()
const mockFindUserByEmailAndTenant = jest.fn()
let mockEm: Record<string, unknown> | null = null
const mockSendEmail = jest.fn()
const mockCheckAuthRateLimit = jest.fn()
const mockIsUserEffectivelySuperAdmin = jest.fn()
const mockFindOneWithDecryption = jest.fn()
const mockFindWithDecryption = jest.fn()
const mockResetPasswordEmail = jest.fn<unknown, [{ resetUrl: string }]>((props) => props)
const mockEmitAuthEvent = jest.fn(async (_eventId: string, _payload: Record<string, unknown>, _options?: Record<string, unknown>) => undefined)

const mockCreateNotification = jest.fn()
const mockConsumeStaffResetEmailBudget = jest.fn()

const mockContainer = {
  dispose: jest.fn(async () => undefined),
  resolve: jest.fn((name: string) => {
    if (name === 'authService') {
      return {
        requestPasswordReset: mockRequestPasswordReset,
        requestPasswordResetForUser: mockRequestPasswordResetForUser,
        findUsersByEmail: mockFindUsersByEmail,
        findUserByEmailAndTenant: mockFindUserByEmailAndTenant,
      }
    }
    if (name === 'em') return mockEm
    return null
  }),
}

jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => {
    const { bindRequestScopeContainer } = jest.requireActual(
      '@open-mercato/shared/lib/di/request-scope',
    ) as typeof import('@open-mercato/shared/lib/di/request-scope')
    const container = { ...mockContainer }
    bindRequestScopeContainer(container)
    return container
  }),
}))

jest.mock('@open-mercato/shared/lib/email/send', () => ({
  sendEmail: jest.fn((args: unknown) => mockSendEmail(args)),
}))

jest.mock('@open-mercato/core/modules/auth/lib/grantChecks', () => ({
  isUserEffectivelySuperAdmin: (...args: unknown[]) => mockIsUserEffectivelySuperAdmin(...args),
}))

jest.mock('@open-mercato/shared/lib/encryption/find', () => ({
  findOneWithDecryption: (...args: unknown[]) => mockFindOneWithDecryption(...args),
  findWithDecryption: (...args: unknown[]) => mockFindWithDecryption(...args),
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
    create: (...args: unknown[]) => mockCreateNotification(...args),
  })),
}))

jest.mock('@open-mercato/core/modules/auth/notifications', () => ({
  __esModule: true,
  default: [{ type: 'auth.password_reset.requested' }],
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

function makeResetRequest(url: string, headers: Record<string, string> = {}, tenantId?: string) {
  const body = new URLSearchParams()
  body.set('email', 'staff@example.com')
  if (tenantId !== undefined) body.set('tenantId', tenantId)
  return new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: body.toString(),
  })
}

const mockAfter = jest.mocked(after)

async function runReset(request: Request) {
  const response = await POST(request)
  for (const [callback] of mockAfter.mock.calls) {
    if (typeof callback === 'function') await callback()
  }
  return response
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
    mockRequestPasswordResetForUser.mockReset()
    mockFindWithDecryption.mockReset()
    mockFindWithDecryption.mockImplementation(
      async (_em: unknown, _entity: unknown, where?: { id?: { $in?: string[] } }) => (
        (where?.id?.$in ?? []).map((id) => ({ id }))
      ),
    )
    mockEm = null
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

  test('runs account work after the HTTP response closes with independently owned scopes', async () => {
    const disposeRequestScope = jest.fn(async () => undefined)
    const requestScope = { resolve: jest.fn(), dispose: disposeRequestScope }
    const lookupContext = jest.fn()
    const mailContext = jest.fn()
    const callbacks: Array<() => Promise<void>> = []
    mockAfter.mockImplementationOnce((callback) => {
      if (typeof callback !== 'function') throw new Error('Expected a reset callback')
      const runInCapturedContext = AsyncLocalStorage.snapshot()
      callbacks.push(async () => { await runInCapturedContext(callback) })
    })
    mockRequestPasswordReset.mockImplementationOnce(async () => {
      lookupContext(getRequestScopeContainer(), getCurrentCacheTenant())
      return { user: tenantUser, token: 'test-token' }
    })

    mockSendEmail.mockImplementationOnce(async () => {
      mailContext(getCurrentCacheTenant(), mockContainer.dispose.mock.calls.length)
    })
    const response = await runWithCacheTenant('request-tenant', () => runInOwnedRequestScope(async () => {
      bindRequestScopeContainer(requestScope)
      return POST(makeResetRequest('https://app.example.com/api/auth/reset'))
    }))

    expect(await response.json()).toEqual({ ok: true })
    expect(mockAfter).toHaveBeenCalledTimes(1)
    expect(mockRequestPasswordReset).not.toHaveBeenCalled()
    expect(mockSendEmail).not.toHaveBeenCalled()

    expect(disposeRequestScope).toHaveBeenCalledTimes(1)
    for (const callback of callbacks) await callback()

    expect(lookupContext).toHaveBeenCalledWith(
      expect.objectContaining({ resolve: mockContainer.resolve }),
      null,
    )
    expect(mailContext).toHaveBeenCalledWith('tenant-1', 1)
    expect(mockSendEmail).toHaveBeenCalledTimes(1)
    expect(mockCreateNotification).toHaveBeenCalledWith({}, { tenantId: 'tenant-1', organizationId: 'org-1' })
    expect(mockContainer.dispose).toHaveBeenCalledTimes(2)
  })

  test('returns the original rate-limit response without scheduling account work', async () => {
    const blocked = NextResponse.json({ error: 'Rate limited' }, { status: 429, headers: { 'Retry-After': '60' } })
    mockCheckAuthRateLimit.mockResolvedValueOnce({ error: blocked })

    const response = await POST(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(response).toBe(blocked)
    expect(mockAfter).not.toHaveBeenCalled()
    expect(mockRequestPasswordReset).not.toHaveBeenCalled()
  })

  test('builds the reset link from APP_URL', async () => {
    const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(res.status).toBe(200)
    expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com', undefined)
    expect(mockResetPasswordEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        resetUrl: 'https://app.example.com/reset/reset-token-1',
      }),
    )
  })

  test('mails the submitted address when the stored e-mail is still sealed during a key outage (D50)', async () => {
    const sealed = 'AAAAAAAAAAAAAAAA:YWJj:AAAAAAAAAAAAAAAAAAAAAA==:v1'
    mockRequestPasswordReset.mockResolvedValueOnce({
      user: { id: 'user-1', email: sealed, tenantId: null, organizationId: null },
      token: 'reset-token-1',
    })

    const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(res.status).toBe(200)
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'staff@example.com' }))
    expect(JSON.stringify(mockSendEmail.mock.calls)).not.toContain(sealed)
  })

  test('allows local loopback origin mismatches outside production', async () => {
    process.env = {
      ...process.env,
      APP_URL: 'http://localhost:3000',
      NODE_ENV: 'test',
    }

    const res = await runReset(makeResetRequest('http://127.0.0.1:5001/api/auth/reset'))

    expect(res.status).toBe(200)
    expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com', undefined)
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

    const res = await runReset(makeResetRequest('http://127.0.0.1:3000/api/auth/reset', {
      host: '127.0.0.1:3000',
      'x-forwarded-host': 'localhost:3000',
      'x-forwarded-proto': 'https',
    }))

    expect(res.status).toBe(200)
    expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com', undefined)
    expect(mockResetPasswordEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        resetUrl: 'http://127.0.0.1:3000/reset/reset-token-1',
      }),
    )
  })

  test('rejects a poisoned host before issuing a reset token', async () => {
    const res = await runReset(makeResetRequest('https://evil.example/api/auth/reset'))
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

    const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))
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

    await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(mockEmitAuthEvent).toHaveBeenCalledWith('auth.password.reset.requested', {
      id: 'user-1',
      tenantId: 'tenant-1',
      organizationId: 'org-1',
      at: expect.any(String),
    }, { persistent: true, tenantId: 'tenant-1', organizationId: 'org-1' })
  })

  test('does not emit auth.password.reset.requested for an unknown account', async () => {
    mockFindUsersByEmail.mockResolvedValueOnce([])

    const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(res.status).toBe(200)
    expect(mockRequestPasswordReset).not.toHaveBeenCalled()
    expect(mockEmitAuthEvent).not.toHaveBeenCalled()
  })

  test('never carries the reset token in the emitted payload', async () => {
    await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)
    const payload = mockEmitAuthEvent.mock.calls[0]?.[1] as Record<string, unknown>
    expect(JSON.stringify(payload)).not.toContain('reset-token-1')
  })

  test('identifies the user by id only, keeping the email out of the durable payload', async () => {
    await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

    expect(mockEmitAuthEvent).toHaveBeenCalledTimes(1)
    const payload = mockEmitAuthEvent.mock.calls[0]?.[1] as Record<string, unknown>
    expect(payload).not.toHaveProperty('email')
    expect(JSON.stringify(payload)).not.toContain('staff@example.com')
  })

  test('returns success even when email delivery fails', async () => {
    mockSendEmail.mockRejectedValueOnce(new Error('RESEND_API_KEY is not set'))

    const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toEqual({ ok: true })
    expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com', undefined)
  })

  test('keeps the generic reset response and skips delivery when the privilege check fails', async () => {
    mockRequestPasswordReset.mockResolvedValueOnce({ user: tenantUser, token: 'test-token' })
    mockIsUserEffectivelySuperAdmin.mockRejectedValueOnce(new Error('ACL unavailable'))

    const response = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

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
      const response = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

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
    const selectedTenantId = '2b8a4f16-0d5e-4a2a-9f7c-1c0f0f2a7e11'

    function resolveTenantBoundUser(tenantId: unknown) {
      mockRequestPasswordReset.mockResolvedValueOnce({
        user: { id: 'user-1', email: 'staff@example.com', tenantId, organizationId: 'org-1' },
        token: 'reset-token-1',
      })
    }

    test('carries the resolved tenant so the link lands on the tenant login entry', async () => {
      resolveTenantBoundUser('tenant-1')

      await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(mockResetPasswordEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          resetUrl: 'https://app.example.com/reset/reset-token-1?tenant=tenant-1',
        }),
      )
    })

    test('passes the submitted tenant to the background account lookup', async () => {
      resolveTenantBoundUser(selectedTenantId)

      const response = await runReset(makeResetRequest('https://app.example.com/api/auth/reset', {}, selectedTenantId))

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
      expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com', selectedTenantId)
      expect(mockResetPasswordEmail).toHaveBeenCalledWith(expect.objectContaining({
        resetUrl: `https://app.example.com/reset/reset-token-1?tenant=${selectedTenantId}`,
      }))
    })

    test('rejects a malformed tenant before scheduling a lookup', async () => {
      const response = await POST(makeResetRequest('https://app.example.com/api/auth/reset', {}, 'invalid'))

      expect(response.status).toBe(422)
      expect(await response.json()).toMatchObject({ fieldErrors: { tenantId: expect.any(Array) } })
      expect(mockAfter).not.toHaveBeenCalled()
    })

    test('leaves a tenantless user on the generic reset link', async () => {
      await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(mockResetPasswordEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          resetUrl: 'https://app.example.com/reset/reset-token-1',
        }),
      )
    })

    test('escapes a tenant id that would otherwise alter the link', async () => {
      resolveTenantBoundUser('a&b=c')

      await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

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

      await runReset(new Request('https://app.example.com/api/auth/reset?tenant=forged-tenant', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
      }))

      const { resetUrl } = mockResetPasswordEmail.mock.calls[0]?.[0] as { resetUrl: string }
      expect(new URL(resetUrl).searchParams.get('tenant')).toBe('tenant-1')
      expect(resetUrl).not.toContain('forged-tenant')
    })

    test.each([undefined, selectedTenantId])('responds generically when lookup yields no account (tenant=%s)', async (tenantId) => {
      if (tenantId) mockFindUserByEmailAndTenant.mockResolvedValueOnce(null)
      else mockFindUsersByEmail.mockResolvedValueOnce([])

      const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset', {}, tenantId))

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
      expect(mockEmitAuthEvent).not.toHaveBeenCalled()
      expect(mockCreateNotification).not.toHaveBeenCalled()
    })

    test('issues one reset per active account with its own tenant link when multiple tenants share an email (#14643)', async () => {
      const userA = { id: 'user-a', email: 'staff@example.com', tenantId: 'tenant-a', organizationId: 'org-a', isConfirmed: true }
      const userB = { id: 'user-b', email: 'staff@example.com', tenantId: 'tenant-b', organizationId: 'org-b', isConfirmed: true }
      mockFindUsersByEmail.mockResolvedValueOnce([userA, userB])
      mockRequestPasswordReset
        .mockResolvedValueOnce({ user: userA, token: 'token-a' })
        .mockResolvedValueOnce({ user: userB, token: 'token-b' })

      const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ ok: true })
      expect(mockConsumeStaffResetEmailBudget).toHaveBeenCalledTimes(2)
      expect(mockRequestPasswordReset).toHaveBeenCalledTimes(2)
      expect(mockRequestPasswordReset).toHaveBeenNthCalledWith(1, 'staff@example.com', 'tenant-a')
      expect(mockRequestPasswordReset).toHaveBeenNthCalledWith(2, 'staff@example.com', 'tenant-b')
      expect(mockResetPasswordEmail).toHaveBeenNthCalledWith(1, expect.objectContaining({
        resetUrl: 'https://app.example.com/reset/token-a?tenant=tenant-a',
      }))
      expect(mockResetPasswordEmail).toHaveBeenNthCalledWith(2, expect.objectContaining({
        resetUrl: 'https://app.example.com/reset/token-b?tenant=tenant-b',
      }))
      expect(mockSendEmail).toHaveBeenCalledTimes(2)
      expect(mockEmitAuthEvent).toHaveBeenCalledTimes(2)
      expect(mockEmitAuthEvent).toHaveBeenNthCalledWith(
        1,
        'auth.password.reset.requested',
        expect.objectContaining({ id: 'user-a', tenantId: 'tenant-a', organizationId: 'org-a' }),
        { persistent: true, tenantId: 'tenant-a', organizationId: 'org-a' },
      )
      expect(mockEmitAuthEvent).toHaveBeenNthCalledWith(
        2,
        'auth.password.reset.requested',
        expect.objectContaining({ id: 'user-b', tenantId: 'tenant-b', organizationId: 'org-b' }),
        { persistent: true, tenantId: 'tenant-b', organizationId: 'org-b' },
      )
      expect(mockCreateNotification).toHaveBeenCalledTimes(2)
    })

    test('leaves out deactivated accounts when issuing unhinted multi-tenant password resets (#14643)', async () => {
      const active = { id: 'user-a', email: 'staff@example.com', tenantId: 'tenant-a', organizationId: 'org-a', isConfirmed: true }
      const deactivated = { id: 'user-b', email: 'staff@example.com', tenantId: 'tenant-b', organizationId: 'org-b', isConfirmed: false }
      mockFindUsersByEmail.mockResolvedValueOnce([active, deactivated])
      mockRequestPasswordReset.mockResolvedValueOnce({ user: active, token: 'token-a' })

      const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(res.status).toBe(200)
      expect(mockRequestPasswordReset).toHaveBeenCalledTimes(1)
      expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com', 'tenant-a')
      expect(mockResetPasswordEmail).toHaveBeenCalledTimes(1)
      expect(mockResetPasswordEmail).toHaveBeenCalledWith(expect.objectContaining({
        resetUrl: 'https://app.example.com/reset/token-a?tenant=tenant-a',
      }))
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
    })

    test('bounds unhinted multi-tenant resets oldest-first and isolates per-tenant failures (#14643)', async () => {
      const oldest = {
        id: 'user-oldest',
        email: 'staff@example.com',
        tenantId: 'tenant-oldest',
        organizationId: 'org-oldest',
        isConfirmed: true,
        createdAt: new Date('2025-01-01T00:00:00.000Z'),
      }
      const extras = Array.from({ length: MAX_UNHINTED_STAFF_RESET_TARGETS + 2 }, (_, idx) => ({
        id: `user-${idx}`,
        email: 'staff@example.com',
        tenantId: `tenant-${idx}`,
        organizationId: `org-${idx}`,
        isConfirmed: true,
        createdAt: new Date(Date.UTC(2026, 0, idx + 1)),
      }))
      mockFindUsersByEmail.mockResolvedValueOnce([...extras, oldest])
      mockRequestPasswordReset.mockImplementation(async (_email: string, tid?: string) => {
        if (tid === 'tenant-0') throw new Error('tenant-0 failure')
        const found = [oldest, ...extras].find((u) => u.tenantId === tid)
        return found ? { user: found, token: `tok-${tid}` } : null
      })

      const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(res.status).toBe(200)
      expect(mockRequestPasswordReset).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_RESET_TARGETS)
      expect(mockRequestPasswordReset).toHaveBeenNthCalledWith(1, 'staff@example.com', 'tenant-oldest')
      // tenant-0 failed, remaining MAX - 1 tenants still succeeded
      expect(mockSendEmail).toHaveBeenCalledTimes(MAX_UNHINTED_STAFF_RESET_TARGETS - 1)
    })

    test('stops issuing multi-tenant resets as soon as per-recipient email budget exhausts (#14643)', async () => {
      const userA = { id: 'user-a', email: 'staff@example.com', tenantId: 'tenant-a', organizationId: 'org-a', isConfirmed: true, createdAt: new Date('2025-01-01T00:00:00.000Z') }
      const userB = { id: 'user-b', email: 'staff@example.com', tenantId: 'tenant-b', organizationId: 'org-b', isConfirmed: true, createdAt: new Date('2026-01-01T00:00:00.000Z') }
      mockFindUsersByEmail.mockResolvedValueOnce([userB, userA])
      mockConsumeStaffResetEmailBudget.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      mockRequestPasswordReset.mockResolvedValueOnce({ user: userA, token: 'token-a' })

      const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(res.status).toBe(200)
      expect(mockConsumeStaffResetEmailBudget).toHaveBeenCalledTimes(2)
      expect(mockRequestPasswordReset).toHaveBeenCalledTimes(1)
      expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com', 'tenant-a')
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
    })

    test('bulk-resolves inactive tenants in one query before applying the unhinted reset cap (#14643)', async () => {
      mockEm = {}
      const inactiveUsers = Array.from({ length: 50 }, (_, idx) => ({
        id: `user-inactive-${idx}`,
        email: 'staff@example.com',
        tenantId: `tenant-inactive-${idx}`,
        organizationId: `org-inactive-${idx}`,
        isConfirmed: true,
        createdAt: new Date(Date.UTC(2024, 0, idx + 1)),
      }))
      const activeUser = {
        id: 'user-active',
        email: 'staff@example.com',
        tenantId: 'tenant-active',
        organizationId: 'org-active',
        isConfirmed: true,
        createdAt: new Date('2026-06-01T00:00:00.000Z'),
      }
      mockFindUsersByEmail.mockResolvedValueOnce([...inactiveUsers, activeUser])
      mockFindWithDecryption.mockImplementationOnce(async (_em: unknown, _entity: unknown, where?: { id?: { $in?: string[] } }) => (
        (where?.id?.$in ?? []).includes('tenant-active') ? [{ id: 'tenant-active' }] : []
      ))
      mockRequestPasswordReset.mockResolvedValueOnce({ user: activeUser, token: 'token-active' })

      const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(res.status).toBe(200)
      expect(mockFindWithDecryption).toHaveBeenCalledTimes(1)
      expect(mockFindOneWithDecryption).not.toHaveBeenCalled()
      expect(mockRequestPasswordReset).toHaveBeenCalledTimes(1)
      expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com', 'tenant-active')
      expect(mockSendEmail).toHaveBeenCalledTimes(1)
      expect(mockResetPasswordEmail).toHaveBeenCalledWith(expect.objectContaining({
        resetUrl: 'https://app.example.com/reset/token-active?tenant=tenant-active',
      }))
    })

    test('uses requestPasswordResetForUser for a tenantless user colliding with a tenant-bound account (#14643)', async () => {
      const tenantlessUser = { id: 'user-null', email: 'staff@example.com', tenantId: null, organizationId: null, isConfirmed: true }
      const tenantBoundUser = { id: 'user-t1', email: 'staff@example.com', tenantId: 'tenant-1', organizationId: 'org-1', isConfirmed: true }
      mockFindUsersByEmail.mockResolvedValueOnce([tenantlessUser, tenantBoundUser])
      mockRequestPasswordResetForUser.mockResolvedValueOnce({ user: tenantlessUser, token: 'tok-null' })
      mockRequestPasswordReset.mockResolvedValueOnce({ user: tenantBoundUser, token: 'tok-t1' })

      const res = await runReset(makeResetRequest('https://app.example.com/api/auth/reset'))

      expect(res.status).toBe(200)
      expect(mockRequestPasswordResetForUser).toHaveBeenCalledWith(tenantlessUser)
      expect(mockRequestPasswordReset).toHaveBeenCalledWith('staff@example.com', 'tenant-1')
      expect(mockSendEmail).toHaveBeenCalledTimes(2)
    })
  })
})
