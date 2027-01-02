/** @jest-environment node */

import { OPTIMISTIC_LOCK_HEADER_NAME } from '@open-mercato/shared/lib/crud/optimistic-lock-headers'
import { PROFILE_PENDING_EMAIL_CHANGE, type ProfilePendingEmailChangeRequest } from '../../../lib/profileEmailChange'
import { PUT } from '../route'

const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ORG_ID = '123e4567-e89b-12d3-a456-426614174002'
const USER_ID = '123e4567-e89b-12d3-a456-426614174010'
const LOADED_AT = new Date('2026-07-01T10:00:00.000Z')
const SAVED_AT = new Date('2026-07-01T10:05:00.000Z')

const mockGetAuthFromRequest = jest.fn()
const mockCommandBusExecute = jest.fn()
const mockVerifyPassword = jest.fn()
let mockStoredUser: Record<string, unknown> | null = null

const mockContainer = {
  resolve: jest.fn((token: string) => {
    if (token === 'em') return { find: jest.fn(), findOne: jest.fn(async () => mockStoredUser) }
    if (token === 'commandBus') return { execute: (...args: unknown[]) => mockCommandBusExecute(...args) }
    if (token === 'authService') return { verifyPassword: mockVerifyPassword }
    if (token === 'rateLimiterService') return { consume: async () => ({ allowed: true }), delete: async () => undefined }
    return null
  }),
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn((req: Request) => mockGetAuthFromRequest(req)),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))

jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({
    locale: 'en',
    translate: (key: string, fallback: string) => (key === 'auth.profile.errors.timeZone' ? 'Choose a time zone from the list.' : fallback),
  })),
}))

jest.mock('@open-mercato/shared/lib/email/config', () => ({
  isEmailDeliveryDisabled: jest.fn(() => false),
}))

jest.mock('@open-mercato/core/modules/auth/lib/sendStaffCredentialEmail', () => ({
  sendStaffCredentialEmail: jest.fn(async () => undefined),
  sendStaffCredentialEmailWithResult: jest.fn(async () => ({ accepted: ['new@example.com'], rejected: [], status: 'sent' })),
}))

jest.mock('@open-mercato/core/modules/auth/lib/profileEmailChange', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/auth/lib/profileEmailChange')
  return {
    ...actual,
    createPendingEmailChangeRequest: jest.fn(async () => ({
      rawToken: 'c'.repeat(64),
      record: { id: 'req-tz-1', expiresAt: new Date('2026-12-31T10:00:00.000Z') },
    })),
  }
})

function put(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/api/auth/profile', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  mockStoredUser = { id: USER_ID, email: 'ada@example.com', passwordHash: 'stored-hash', tenantId: TENANT_ID, organizationId: ORG_ID, timezone: null, updatedAt: LOADED_AT }
  mockGetAuthFromRequest.mockResolvedValue({ sub: USER_ID, tenantId: TENANT_ID, orgId: ORG_ID, roles: ['employee'] })
  mockVerifyPassword.mockResolvedValue(true)
  mockCommandBusExecute.mockImplementation(async (_id: string, { input, ctx }: { input: Record<string, unknown>; ctx?: Record<symbol, unknown> }) => {
    const pending = ctx?.[PROFILE_PENDING_EMAIL_CHANGE] as ProfilePendingEmailChangeRequest | undefined
    if (pending) {
      pending.created = {
        rawToken: 'c'.repeat(64),
        record: { id: 'req-tz-1', expiresAt: new Date('2026-12-31T10:00:00.000Z') } as unknown as NonNullable<ProfilePendingEmailChangeRequest['created']>['record'],
      }
    }
    return {
      result: { id: USER_ID, email: input.email ?? 'ada@example.com', tenantId: TENANT_ID, organizationId: ORG_ID, timezone: input.timezone ?? null, updatedAt: SAVED_AT },
    }
  })
})

describe('PUT /api/auth/profile time zone', () => {
  it('accepts a time zone on its own and canonicalizes it', async () => {
    const response = await PUT(put({ timezone: 'europe/warsaw' }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      ok: true,
      email: 'ada@example.com',
      timezone: 'Europe/Warsaw',
      updatedAt: SAVED_AT.toISOString(),
    })
    expect(mockCommandBusExecute).toHaveBeenCalledWith(
      'auth.users.update',
      expect.objectContaining({ input: { id: USER_ID, email: undefined, password: undefined, timezone: 'Europe/Warsaw' } }),
    )
  })

  it('clears the time zone back to the organization default with null', async () => {
    const response = await PUT(put({ timezone: null }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ timezone: null })
    expect(mockCommandBusExecute.mock.calls[0][1].input).toHaveProperty('timezone', null)
  })

  it('rejects an unknown time zone without running the command', async () => {
    const response = await PUT(put({ timezone: 'Mars/Olympus' }))

    expect(response.status).toBe(400)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
    const body = await response.json()
    expect(body.issues).toEqual([expect.objectContaining({ path: ['timezone'], message: 'Choose a time zone from the list.' })])
  })

  it('saves a time zone without renewing the session cookie', async () => {
    const response = await PUT(put({ timezone: 'Asia/Tokyo' }))

    expect(response.status).toBe(200)
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('saves the time zone and starts a pending email confirmation without ending the session immediately', async () => {
    const response = await PUT(put({
      email: 'new@example.com',
      currentPassword: 'current-password',
      timezone: 'Asia/Tokyo',
    }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      email: 'ada@example.com',
      pendingEmail: 'new@example.com',
      emailChangePending: true,
      timezone: 'Asia/Tokyo',
    })
    expect(mockVerifyPassword).toHaveBeenCalledWith(expect.objectContaining({ id: USER_ID }), 'current-password')
    expect(mockCommandBusExecute).toHaveBeenCalledWith(
      'auth.users.update',
      expect.objectContaining({ input: { id: USER_ID, email: undefined, password: undefined, timezone: 'Asia/Tokyo' } }),
    )
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('does not end the session when the time zone save repeats the current email', async () => {
    const response = await PUT(put({ email: 'ada@example.com', timezone: 'Asia/Tokyo' }))

    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toEqual([])
    expect(mockVerifyPassword).not.toHaveBeenCalled()
  })

  it('does not send a time zone to the command when the request omits it', async () => {
    const response = await PUT(put({ password: 'Changed2@Secure', currentPassword: 'current-password' }))

    expect(response.status).toBe(200)
    expect(mockCommandBusExecute.mock.calls[0][1].input).not.toHaveProperty('timezone')
  })

  it('still requires at least one field', async () => {
    const response = await PUT(put({}))
    expect(response.status).toBe(400)
  })

  it('saves when the expected version matches the stored one', async () => {
    const response = await PUT(put({ timezone: 'Asia/Tokyo' }, { [OPTIMISTIC_LOCK_HEADER_NAME]: LOADED_AT.toISOString() }))

    expect(response.status).toBe(200)
    expect(mockCommandBusExecute).toHaveBeenCalledTimes(1)
  })

  it('rejects a stale save from another tab with 409 without running the command', async () => {
    mockStoredUser = { ...mockStoredUser, timezone: 'Europe/Warsaw', updatedAt: SAVED_AT }

    const response = await PUT(put({ timezone: 'Asia/Tokyo' }, { [OPTIMISTIC_LOCK_HEADER_NAME]: LOADED_AT.toISOString() }))

    expect(response.status).toBe(409)
    expect(mockCommandBusExecute).not.toHaveBeenCalled()
  })
})
