/** @jest-environment node */

import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { PROFILE_PENDING_EMAIL_CHANGE, type ProfilePendingEmailChangeRequest } from '../../../lib/profileEmailChange'
import { PUT } from '../route'

const USER_ID = '123e4567-e89b-12d3-a456-426614174010'
const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ORG_ID = '123e4567-e89b-12d3-a456-426614174002'
const EXPIRES_AT = new Date('2026-12-31T10:00:00.000Z')
const mockGetAuth = jest.fn()
const mockFindUser = jest.fn()
const mockVerifyPassword = jest.fn()
const mockConsume = jest.fn()
const mockReset = jest.fn()
const mockExecute = jest.fn()
const mockSendNotice = jest.fn()
const mockSendWithResult = jest.fn()
const mockIsEmailDeliveryDisabled = jest.fn()
const mockCreatePending = jest.fn()
const mockRevokePending = jest.fn()
const mockGetAllInterceptors = jest.fn()
const mockReportError = jest.fn()
const mockLoggerError = jest.fn()
const mockEm = {}
const mockContainer = {
  resolve: (token: string) => {
    if (token === 'em') return mockEm
    if (token === 'rateLimiterService') return { consume: mockConsume, delete: mockReset }
    if (token === 'authService') return { verifyPassword: mockVerifyPassword }
    if (token === 'commandBus') return { execute: mockExecute }
    throw new Error(`[internal] Unexpected dependency: ${token}`)
  },
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({ getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args) }))
jest.mock('@open-mercato/shared/lib/di/container', () => ({ createRequestContainer: jest.fn(async () => mockContainer) }))
jest.mock('@open-mercato/shared/lib/encryption/find', () => ({ findOneWithDecryption: (...args: unknown[]) => mockFindUser(...args) }))
jest.mock('@open-mercato/shared/lib/encryption/subscriber', () => ({ decryptEntitiesWithFallbackScope: jest.fn(async () => undefined) }))
jest.mock('@open-mercato/shared/lib/logger', () => ({ createLogger: () => ({ child: () => ({ error: (...args: unknown[]) => mockLoggerError(...args) }) }) }))
jest.mock('@open-mercato/shared/lib/email/config', () => ({
  isEmailDeliveryDisabled: () => mockIsEmailDeliveryDisabled(),
}))
jest.mock('@open-mercato/shared/lib/commands/command-interceptor-store', () => ({
  getAllCommandInterceptorInstances: () => mockGetAllInterceptors(),
}))
jest.mock('@open-mercato/core/modules/auth/lib/sendStaffCredentialEmail', () => ({
  sendStaffCredentialEmail: (...args: unknown[]) => mockSendNotice(...args),
  sendStaffCredentialEmailWithResult: (...args: unknown[]) => mockSendWithResult(...args),
}))
jest.mock('@open-mercato/core/modules/auth/lib/profileEmailChange', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/auth/lib/profileEmailChange')
  return {
    ...actual,
    createPendingEmailChangeRequest: (...args: unknown[]) => mockCreatePending(...args),
    revokeEmailChangeRequest: (...args: unknown[]) => mockRevokePending(...args),
  }
})
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportError(...args),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback: string) => fallback })),
}))

function update(body: Record<string, unknown>) {
  return PUT(new Request('http://localhost/api/auth/profile', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetAuth.mockResolvedValue({ sub: USER_ID, sid: 'old-session', tenantId: TENANT_ID, orgId: ORG_ID })
  mockFindUser.mockResolvedValue({
    id: USER_ID,
    email: 'before@example.test',
    passwordHash: 'stored-hash',
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
  })
  mockVerifyPassword.mockResolvedValue(true)
  mockConsume.mockResolvedValue({ allowed: true })
  mockReset.mockResolvedValue(undefined)
  mockIsEmailDeliveryDisabled.mockReturnValue(false)
  mockGetAllInterceptors.mockReturnValue([])
  mockSendNotice.mockResolvedValue(undefined)
  mockSendWithResult.mockResolvedValue({ accepted: ['after@example.test'], rejected: [], status: 'sent' })
  mockCreatePending.mockResolvedValue({
    rawToken: 'a'.repeat(64),
    record: { id: 'req-1', expiresAt: EXPIRES_AT },
  })
  mockRevokePending.mockResolvedValue(undefined)
  mockExecute.mockImplementation(async (_commandId: string, payload?: { ctx?: Record<symbol, unknown> }) => {
    const pending = payload?.ctx?.[PROFILE_PENDING_EMAIL_CHANGE] as ProfilePendingEmailChangeRequest | undefined
    if (pending) {
      pending.created = {
        rawToken: 'a'.repeat(64),
        record: { id: 'req-1', expiresAt: EXPIRES_AT } as unknown as NonNullable<ProfilePendingEmailChangeRequest['created']>['record'],
      }
    }
    return { result: { id: USER_ID, email: 'before@example.test', tenantId: TENANT_ID, organizationId: ORG_ID } }
  })
})

describe('profile email step-up & confirmation (#8678, #14981)', () => {
  it('rejects an email-only change without a current password before mutation or email', async () => {
    const response = await update({ email: 'after@example.test' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ issues: [{ path: ['currentPassword'] }] })
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(mockSendWithResult).not.toHaveBeenCalled()
    expect(mockSendNotice).not.toHaveBeenCalled()
  })

  it('rejects an incorrect current password before mutation or email', async () => {
    mockVerifyPassword.mockResolvedValue(false)
    const response = await update({ email: 'after@example.test', currentPassword: 'incorrect' })
    expect(response.status).toBe(400)
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(mockSendWithResult).not.toHaveBeenCalled()
    expect(mockSendNotice).not.toHaveBeenCalled()
    expect(mockReset).not.toHaveBeenCalled()
  })

  it.each([
    { email: 'after@example.test' },
    { password: 'New-Password-123!' },
  ])('limits credential confirmation using the actor tenant', async (change) => {
    mockGetAuth.mockResolvedValue({ sub: USER_ID, tenantId: 'selected-tenant', actorTenantId: TENANT_ID })
    mockConsume.mockResolvedValue({ allowed: false, remainingPoints: 0, msBeforeNext: 42_000 })

    const response = await update({ ...change, currentPassword: 'fixture-password' })

    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('42')
    expect(mockConsume).toHaveBeenCalledWith(
      `${TENANT_ID}:${USER_ID}`, expect.objectContaining({ keyPrefix: 'staff-current-password' }),
    )
    expect(mockVerifyPassword).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(mockReset).not.toHaveBeenCalled()
  })

  it('keeps time-zone-only updates outside credential verification', async () => {
    mockConsume.mockResolvedValue({ allowed: false, remainingPoints: 0, msBeforeNext: 42_000 })
    expect((await update({ timezone: 'Europe/Warsaw' })).status).toBe(200)
    expect(mockConsume).not.toHaveBeenCalled()
    expect(mockVerifyPassword).not.toHaveBeenCalled()
  })

  it('preserves the current-password validation response for a local password change', async () => {
    const response = await update({ password: 'New-Password-123!' })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'Invalid profile update.',
      issues: [{ code: 'custom', path: ['currentPassword'], message: 'Current password is required.' }],
    })
    expect(mockVerifyPassword).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockSendNotice).not.toHaveBeenCalled()
  })

  it('keeps current email unchanged, stores pending request, emails confirmation to new address and notice to old address', async () => {
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      email: 'before@example.test',
      pendingEmail: 'after@example.test',
      emailChangePending: true,
      emailChangeExpiresAt: EXPIRES_AT.toISOString(),
      updatedAt: null,
    })
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockCreatePending).toHaveBeenCalledWith(mockEm, expect.objectContaining({
      newEmail: 'after@example.test',
      credentialProof: expect.objectContaining({
        userId: USER_ID,
        passwordHash: 'stored-hash',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      }),
    }))
    expect(mockSendWithResult).toHaveBeenCalledTimes(1)
    expect(mockSendWithResult).toHaveBeenCalledWith(mockEm, USER_ID, expect.objectContaining({
      to: 'after@example.test',
      subject: 'Confirm your new email address',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      delivery: 'sync',
    }))
    expect(mockReset).toHaveBeenCalledWith(...mockConsume.mock.calls[0])
    expect(mockSendNotice).toHaveBeenCalledTimes(1)
    expect(mockSendNotice).toHaveBeenCalledWith(mockEm, USER_ID, expect.objectContaining({
      to: 'before@example.test',
      subject: 'Email address change requested',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }))
    // Email-only request keeps sessions active until confirmation
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('fails closed with 503 when outbound email delivery is disabled', async () => {
    mockIsEmailDeliveryDisabled.mockReturnValue(true)
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(503)
    expect(await response.json()).toMatchObject({
      error: expect.stringContaining('Email delivery is unavailable'),
    })
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(mockSendWithResult).not.toHaveBeenCalled()
    expect(mockSendNotice).not.toHaveBeenCalled()
  })

  it('fails closed with 503, revokes the pending request, and reports sanitized telemetry when sending confirmation fails', async () => {
    const failure = new Error('SMTP refused after@example.test with secret=provider-token')
    mockSendWithResult.mockRejectedValueOnce(failure)
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(503)
    expect(mockRevokePending).toHaveBeenCalledWith(mockEm, 'req-1')
    expect(mockSendNotice).not.toHaveBeenCalled()
    expect(mockReset).not.toHaveBeenCalled()
    expect(mockLoggerError).toHaveBeenCalledWith('Profile email change confirmation send failed', { code: 'auth.profile_email_confirm_send_failed' })
    expect(mockReportError).toHaveBeenCalledWith(
      new Error('[internal] Profile email change confirmation send failed'),
      { module: 'auth', code: 'auth.profile_email_confirm_send_failed' },
    )
    const captured = JSON.stringify(
      [mockLoggerError.mock.calls, mockReportError.mock.calls],
      (_key, value) => value instanceof Error ? { message: value.message, cause: value.cause } : value,
    )
    expect(captured).not.toContain('after@example.test')
    expect(captured).not.toContain('provider-token')
  })

  it('fails closed with 503 and revokes the pending request when confirmation delivery returns skipped', async () => {
    mockSendWithResult.mockResolvedValueOnce({ accepted: ['after@example.test'], rejected: [], status: 'skipped' })
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(503)
    expect(mockRevokePending).toHaveBeenCalledWith(mockEm, 'req-1')
    expect(mockSendNotice).not.toHaveBeenCalled()
  })

  it('rejects duplicate per-tenant email before creating a pending request', async () => {
    mockFindUser
      .mockResolvedValueOnce({
        id: USER_ID,
        email: 'before@example.test',
        passwordHash: 'stored-hash',
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      })
      .mockResolvedValueOnce({
        id: '99999999-e89b-12d3-a456-426614174099',
        email: 'after@example.test',
        tenantId: TENANT_ID,
      })
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      fieldErrors: { email: 'Email already in use' },
      issues: [{ path: ['email'], message: 'Email already in use' }],
    })
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(mockSendWithResult).not.toHaveBeenCalled()
  })

  it('treats an unchanged email as a no-op without credentials, mutation, or notice', async () => {
    const response = await update({ email: 'before@example.test' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, email: 'before@example.test', updatedAt: null })
    expect(mockVerifyPassword).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(mockSendNotice).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it.each([
    { change: 'email with confirmation', body: { email: 'after@example.test', currentPassword: 'unusable-password' } },
    { change: 'email without confirmation', body: { email: 'after@example.test' } },
    { change: 'password without confirmation', body: { password: 'New-Password-123!' } },
  ])('returns the managed-identity error when a passwordless identity changes $change', async ({ body }) => {
    mockFindUser.mockResolvedValue({ id: USER_ID, email: 'before@example.test', passwordHash: null })
    const response = await update(body)
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('identity provider or administrator') })
    expect(mockVerifyPassword).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(mockSendNotice).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('does not send an address notice for a password-only change and clears session cookies', async () => {
    mockExecute.mockImplementation(async (_commandId: string, payload?: { ctx?: Record<symbol, unknown> }) => {
    const pending = payload?.ctx?.[PROFILE_PENDING_EMAIL_CHANGE] as ProfilePendingEmailChangeRequest | undefined
    if (pending) {
      pending.created = {
        rawToken: 'a'.repeat(64),
        record: { id: 'req-1', expiresAt: EXPIRES_AT } as unknown as NonNullable<ProfilePendingEmailChangeRequest['created']>['record'],
      }
    }
    return { result: { id: USER_ID, email: 'before@example.test', tenantId: TENANT_ID, organizationId: ORG_ID } }
  })
    const response = await update({ password: 'New-Password-123!', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(200)
    expect(mockSendNotice).not.toHaveBeenCalled()
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^auth_token=;.*Max-Age=0/),
      expect.stringMatching(/^session_token=;.*Max-Age=0/),
    ])
  })

  it('applies password change, clears cookies, and sends pending email confirmation atomically inside auth.users.update when both password and email change', async () => {
    const response = await update({
      email: 'after@example.test',
      password: 'New-Password-123!',
      currentPassword: 'Current-Password-123!',
    })
    expect(response.status).toBe(200)
    expect(mockExecute).toHaveBeenCalledWith(
      'auth.users.update',
      expect.objectContaining({
        input: { id: USER_ID, email: undefined, password: 'New-Password-123!' },
      }),
    )
    const executeCtx = mockExecute.mock.calls[0][1].ctx as Record<symbol, unknown>
    expect(executeCtx[PROFILE_PENDING_EMAIL_CHANGE]).toMatchObject({
      newEmail: 'after@example.test',
      expectedScope: {
        userId: USER_ID,
        tenantId: TENANT_ID,
        organizationId: ORG_ID,
      },
    })
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(await response.json()).toMatchObject({
      ok: true,
      email: 'before@example.test',
      pendingEmail: 'after@example.test',
      emailChangePending: true,
    })
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^auth_token=;.*Max-Age=0/),
      expect.stringMatching(/^session_token=;.*Max-Age=0/),
    ])
  })

  it('keeps the enterprise command-interceptor denial without pending request, notice, or cookie changes', async () => {
    mockGetAllInterceptors.mockReturnValue([
      {
        id: 'sso.block-self-email-change-into-sso-domain',
        targetCommand: 'auth.users.update',
        priority: 20,
        beforeExecute: async () => ({
          ok: false,
          status: 403,
          message: 'Managed by SSO',
          body: { error: 'Managed by SSO', issues: [{ path: ['email'], message: 'Managed by SSO' }] },
        }),
      },
    ])
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(403)
    expect(await response.json()).toEqual({
      error: 'Managed by SSO',
      issues: [{ path: ['email'], message: 'Managed by SSO' }],
    })
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(mockSendWithResult).not.toHaveBeenCalled()
    expect(mockSendNotice).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('does not send a confirmation or notice when the password command fails', async () => {
    mockExecute.mockRejectedValueOnce(new CommandInterceptorError('Use Security & MFA', { status: 400, body: { error: 'Use Security & MFA', redirectTo: '/backend/profile/security' } }))
    const response = await update({ password: 'New-Password-123!', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ redirectTo: '/backend/profile/security' })
    expect(mockSendNotice).not.toHaveBeenCalled()
    expect(mockReset).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('reports a sanitized previous-address notice failure without presenting the pending email request as failed', async () => {
    const failure = new Error('Provider rejected before@example.test with token=private-provider-token')
    mockSendNotice.mockRejectedValueOnce(failure)
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(200)
    expect(mockLoggerError).toHaveBeenCalledWith('Profile email change request notice failed', { code: 'auth.profile_email_request_notice_failed' })
    expect(mockReportError).toHaveBeenCalledWith(
      new Error('[internal] Profile email change request notice failed'),
      { module: 'auth', code: 'auth.profile_email_request_notice_failed' },
    )
    expect(mockReportError.mock.calls[0][0]).not.toBe(failure)
    const captured = JSON.stringify(
      [mockLoggerError.mock.calls, mockReportError.mock.calls],
      (_key, value) => value instanceof Error ? { message: value.message, cause: value.cause } : value,
    )
    expect(captured).not.toContain('before@example.test')
    expect(captured).not.toContain('private-provider-token')
  })

  it.each([
    `system+communication_channels@${TENANT_ID}.local`,
    `SYSTEM+COMMUNICATION_CHANNELS@${TENANT_ID.toUpperCase()}.LOCAL`,
    `employee@${TENANT_ID}.local`,
    'system@internal.local',
    'principal+workflow+org@agent.internal',
  ])('refuses reserved internal email %s on self-service profile update (#13873)', async (reservedEmail) => {
    const response = await update({ email: reservedEmail, currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({
      fieldErrors: { email: expect.any(String) },
      issues: [{ path: ['email'] }],
    })
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockCreatePending).not.toHaveBeenCalled()
    expect(mockSendNotice).not.toHaveBeenCalled()
  })
})
