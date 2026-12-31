/** @jest-environment node */

import { CommandInterceptorError } from '@open-mercato/shared/lib/commands/errors'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import * as confirmRoute from '../email-change/confirm/route'
import { POST as confirmEmailChange } from '../email-change/confirm/route'
import { POST as validateEmailChange } from '../email-change/validate/route'
import { EMAIL_CHANGE_TOKEN_PROOF } from '../../../lib/profileEmailChange'

const USER_ID = '123e4567-e89b-12d3-a456-426614174010'
const OTHER_USER_ID = '123e4567-e89b-12d3-a456-426614174099'
const TENANT_ID = '123e4567-e89b-12d3-a456-426614174001'
const ORG_ID = '123e4567-e89b-12d3-a456-426614174002'
const VALID_TOKEN = 'a'.repeat(64)
const TOKEN_HASH = 'f'.repeat(64)

const mockGetAuth = jest.fn()
const mockCheckRateLimit = jest.fn()
const mockFindUsable = jest.fn()
const mockExecute = jest.fn()
const mockNotifyChanged = jest.fn()
const mockReportTelemetryError = jest.fn()
const mockEm = {}
const mockContainer = {
  resolve: (token: string) => {
    if (token === 'em') return mockEm
    if (token === 'commandBus') return { execute: mockExecute }
    throw new Error(`[internal] Unexpected dependency: ${token}`)
  },
}

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuth(...args),
}))
jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(async () => mockContainer),
}))
jest.mock('@open-mercato/shared/lib/i18n/server', () => ({
  resolveTranslations: jest.fn(async () => ({ translate: (_key: string, fallback: string) => fallback })),
}))
jest.mock('@open-mercato/core/modules/auth/lib/rateLimitCheck', () => ({
  checkAuthRateLimit: (...args: unknown[]) => mockCheckRateLimit(...args),
}))
jest.mock('@open-mercato/shared/lib/telemetry/runtime', () => ({
  reportTelemetryError: (...args: unknown[]) => mockReportTelemetryError(...args),
}))
jest.mock('@open-mercato/core/modules/auth/lib/profileEmailChange', () => {
  const actual = jest.requireActual('@open-mercato/core/modules/auth/lib/profileEmailChange')
  return {
    ...actual,
    findUsableEmailChangeRequestByToken: (...args: unknown[]) => mockFindUsable(...args),
    notifyPreviousEmailChanged: (...args: unknown[]) => mockNotifyChanged(...args),
  }
})

function postConfirm(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return confirmEmailChange(new Request('http://localhost/api/auth/profile/email-change/confirm', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }))
}

function postValidate(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return validateEmailChange(new Request('http://localhost/api/auth/profile/email-change/validate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }))
}

beforeEach(() => {
  jest.clearAllMocks()
  mockGetAuth.mockResolvedValue(null)
  mockCheckRateLimit.mockResolvedValue({ error: undefined })
  mockFindUsable.mockResolvedValue({
    request: { id: 'req-1', previousEmailHash: 'prev-hash' },
    user: { id: USER_ID, email: 'before@example.test', tenantId: TENANT_ID, organizationId: ORG_ID },
    userId: USER_ID,
    tenantId: TENANT_ID,
    organizationId: ORG_ID,
    newEmail: 'after@example.test',
    previousEmail: 'before@example.test',
    tokenHash: TOKEN_HASH,
  })
  mockExecute.mockResolvedValue({ result: { id: USER_ID, email: 'after@example.test' } })
  mockNotifyChanged.mockResolvedValue(undefined)
})

describe('POST /api/auth/profile/email-change/confirm (#14981)', () => {
  it('does not export a GET handler so link-scanner prefetches cannot confirm', () => {
    expect('GET' in confirmRoute).toBe(false)
  })

  it('applies the email change via auth.users.update with self auth and token proof, notifies old address, and clears cookies', async () => {
    const response = await postConfirm({ token: VALID_TOKEN })

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      ok: true,
      email: 'after@example.test',
      redirect: `/login?tenant=${TENANT_ID}`,
    })
    expect(mockExecute).toHaveBeenCalledTimes(1)
    const [commandId, payload] = mockExecute.mock.calls[0]
    expect(commandId).toBe('auth.users.update')
    expect(payload.input).toEqual({ id: USER_ID, email: 'after@example.test' })
    expect(payload.ctx.auth).toMatchObject({
      sub: USER_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      isApiKey: false,
    })
    expect(payload.ctx[EMAIL_CHANGE_TOKEN_PROOF]).toEqual({
      requestId: 'req-1',
      userId: USER_ID,
      tokenHash: TOKEN_HASH,
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      newEmail: 'after@example.test',
      previousEmailHash: 'prev-hash',
    })
    expect(mockNotifyChanged).toHaveBeenCalledWith(
      mockEm,
      { id: USER_ID, email: 'before@example.test', tenantId: TENANT_ID, organizationId: ORG_ID },
      expect.any(Function),
    )
    expect(response.headers.getSetCookie()).toEqual([
      expect.stringMatching(/^auth_token=;.*Max-Age=0/),
      expect.stringMatching(/^session_token=;.*Max-Age=0/),
    ])
  })

  it('rejects malformed tokens without touching the database', async () => {
    const response = await postConfirm({ token: 'not-a-hex-token' })
    expect(response.status).toBe(400)
    expect(mockFindUsable).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('rejects expired, used, or unknown tokens', async () => {
    mockFindUsable.mockResolvedValueOnce(null)
    const response = await postConfirm({ token: VALID_TOKEN })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ ok: false, error: 'Invalid or expired confirmation link.' })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('rejects a foreign signed-in user trying to confirm another user token', async () => {
    mockGetAuth.mockResolvedValue({ sub: OTHER_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID })
    const response = await postConfirm({ token: VALID_TOKEN })
    expect(response.status).toBe(400)
    expect(mockExecute).not.toHaveBeenCalled()
    expect(mockNotifyChanged).not.toHaveBeenCalled()
  })

  it('rejects cross-site browser requests with 403', async () => {
    const response = await postConfirm({ token: VALID_TOKEN }, { 'sec-fetch-site': 'cross-site' })
    expect(response.status).toBe(403)
    expect(mockFindUsable).not.toHaveBeenCalled()
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('rejects API-key callers with 403', async () => {
    mockGetAuth.mockResolvedValue({ sub: 'api_key:1', isApiKey: true, tenantId: TENANT_ID })
    const response = await postConfirm({ token: VALID_TOKEN })
    expect(response.status).toBe(403)
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('surfaces SSO domain interceptor 403 rejection at confirmation time without clearing cookies or sending notice', async () => {
    mockExecute.mockRejectedValueOnce(new CommandInterceptorError('SSO managed domain', {
      status: 403,
      body: { error: 'SSO managed domain', issues: [{ path: ['email'], message: 'SSO managed domain' }] },
    }))
    const response = await postConfirm({ token: VALID_TOKEN })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ ok: false, error: 'SSO managed domain' })
    expect(mockNotifyChanged).not.toHaveBeenCalled()
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('surfaces duplicate email 400 error from auth.users.update without sending notice', async () => {
    mockExecute.mockRejectedValueOnce(new CrudHttpError(400, { error: 'Email already in use' }))
    const response = await postConfirm({ token: VALID_TOKEN })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ ok: false, error: 'Email already in use' })
    expect(mockNotifyChanged).not.toHaveBeenCalled()
  })

  it('reports telemetry on unexpected confirmation failures', async () => {
    const boom = new Error('db failure')
    mockExecute.mockRejectedValueOnce(boom)
    const response = await postConfirm({ token: VALID_TOKEN })
    expect(response.status).toBe(400)
    expect(mockReportTelemetryError).toHaveBeenCalledWith(boom, {
      module: 'auth',
      code: 'auth.profile_email_change_confirm_failed',
    })
  })
})

describe('POST /api/auth/profile/email-change/validate (#14981)', () => {
  it('rejects cross-site browser requests with 403', async () => {
    const response = await postValidate({ token: VALID_TOKEN }, { 'sec-fetch-site': 'cross-site' })
    expect(response.status).toBe(403)
    expect(mockFindUsable).not.toHaveBeenCalled()
  })
  it('returns valid: true for a usable token without calling commandBus', async () => {
    const response = await postValidate({ token: VALID_TOKEN })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, valid: true })
    expect(mockExecute).not.toHaveBeenCalled()
  })

  it('returns valid: false for a foreign authenticated session', async () => {
    mockGetAuth.mockResolvedValue({ sub: OTHER_USER_ID, tenantId: TENANT_ID, orgId: ORG_ID })
    const response = await postValidate({ token: VALID_TOKEN })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, valid: false })
  })

  it('returns valid: false for an expired or unknown token', async () => {
    mockFindUsable.mockResolvedValueOnce(null)
    const response = await postValidate({ token: VALID_TOKEN })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, valid: false })
  })
})
