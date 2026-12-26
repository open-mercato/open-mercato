/** @jest-environment node */

import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { PUT } from '../route'

const USER_ID = '123e4567-e89b-12d3-a456-426614174010'
const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ORG_ID = '123e4567-e89b-12d3-a456-426614174002'
const mockGetAuth = jest.fn()
const mockFindUser = jest.fn()
const mockVerifyPassword = jest.fn()
const mockConsume = jest.fn()
const mockReset = jest.fn()
const mockExecute = jest.fn()
const mockSendNotice = jest.fn()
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
jest.mock('@open-mercato/core/modules/auth/lib/sendStaffCredentialEmail', () => ({
  sendStaffCredentialEmail: (...args: unknown[]) => mockSendNotice(...args),
}))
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
  mockSendNotice.mockResolvedValue(undefined)
  mockExecute.mockResolvedValue({ result: { id: USER_ID, email: 'after@example.test', tenantId: TENANT_ID, organizationId: ORG_ID } })
})

describe('profile email step-up (#8678)', () => {
  it('rejects an email-only change without a current password before mutation or notice', async () => {
    const response = await update({ email: 'after@example.test' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ issues: [{ path: ['currentPassword'] }] })
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockSendNotice).not.toHaveBeenCalled()
  })

  it('rejects an incorrect current password before mutation or notice', async () => {
    mockVerifyPassword.mockResolvedValue(false)
    const response = await update({ email: 'after@example.test', currentPassword: 'incorrect' })
    expect(response.status).toBe(400)
    expect(mockExecute).not.toHaveBeenCalled()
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

  it('notifies the previous address after the committed email-only change', async () => {
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, email: 'after@example.test', updatedAt: null })
    expect(mockReset).toHaveBeenCalledWith(...mockConsume.mock.calls[0])
    expect(mockReset.mock.invocationCallOrder[0]).toBeGreaterThan(mockExecute.mock.invocationCallOrder[0])
    expect(mockSendNotice).toHaveBeenCalledTimes(1)
    expect(mockSendNotice).toHaveBeenCalledWith(mockEm, USER_ID, expect.objectContaining({
      to: 'before@example.test',
      subject: 'Your account email was changed',
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
    }))
    expect(mockExecute.mock.invocationCallOrder[0]).toBeLessThan(mockSendNotice.mock.invocationCallOrder[0])
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^auth_token=;.*Max-Age=0/),
      expect.stringMatching(/^session_token=;.*Max-Age=0/),
    ])
  })

  it('treats an unchanged email as a no-op without credentials, mutation, or notice', async () => {
    const response = await update({ email: 'before@example.test' })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, email: 'before@example.test', updatedAt: null })
    expect(mockVerifyPassword).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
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
    expect(mockSendNotice).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('does not send an address notice for a password-only change', async () => {
    mockExecute.mockResolvedValue({ result: { id: USER_ID, email: 'before@example.test', tenantId: TENANT_ID, organizationId: ORG_ID } })
    const response = await update({ password: 'New-Password-123!', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(200)
    expect(mockSendNotice).not.toHaveBeenCalled()
  })

  it('keeps the enterprise command-interceptor denial without notice or cookie changes', async () => {
    mockExecute.mockRejectedValueOnce(new CommandInterceptorError('Use Security & MFA', { status: 400, body: { error: 'Use Security & MFA', redirectTo: '/backend/profile/security' } }))
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ redirectTo: '/backend/profile/security' })
    expect(mockSendNotice).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('does not send a notice when the command fails', async () => {
    mockExecute.mockRejectedValueOnce(new Error('database unavailable'))
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(400)
    expect(mockSendNotice).not.toHaveBeenCalled()
    expect(mockReset).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('reports a sanitized notice failure without presenting the committed change as failed', async () => {
    const failure = new Error('Provider rejected before@example.test with token=private-provider-token')
    mockSendNotice.mockRejectedValueOnce(failure)
    const response = await update({ email: 'after@example.test', currentPassword: 'Current-Password-123!' })
    expect(response.status).toBe(200)
    expect(mockLoggerError).toHaveBeenCalledWith('Profile email change notice failed', { code: 'auth.profile_email_notice_failed' })
    expect(mockReportError).toHaveBeenCalledWith(
      new Error('[internal] Profile email change notice failed'),
      { module: 'auth', code: 'auth.profile_email_notice_failed' },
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
    expect(mockSendNotice).not.toHaveBeenCalled()
  })
})
