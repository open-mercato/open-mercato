import { runInNewContext } from 'node:vm'
import { CrudHttpError } from '@open-mercato/shared/lib/crud/errors'
import { isSudoRequiredError, SudoRequiredError } from '../../../lib/sudo-middleware'
import { NextResponse } from 'next/server'
import { POST, PUT } from '../provider/[providername]/route'
import { authorizeMfaEnrollmentMutation, mapMfaError, resolveMfaRequestContext } from '../_shared'

jest.mock('../_shared', () => ({
  authorizeMfaEnrollmentMutation: jest.fn(async () => null),
  mapMfaError: jest.fn((error: unknown) => {
    if (error instanceof Error && 'statusCode' in error) {
      return NextResponse.json({ error: error.message }, { status: (error as Error & { statusCode: number }).statusCode })
    }
    return NextResponse.json({ error: 'mapped-error' }, { status: 500 })
  }),
  readJsonRecord: jest.requireActual('../_shared').readJsonRecord,
  readString: jest.requireActual('../_shared').readString,
  resolveMfaRequestContext: jest.fn(),
}))

const mockedResolveMfaRequestContext = resolveMfaRequestContext as unknown as jest.MockedFunction<() => Promise<ReturnType<typeof buildContext>>>
const mockedMapMfaError = mapMfaError as jest.MockedFunction<typeof mapMfaError>
const mockedAuthorizeMfaEnrollmentMutation = authorizeMfaEnrollmentMutation as jest.MockedFunction<
  typeof authorizeMfaEnrollmentMutation
>

function buildContext() {
  return {
    auth: {
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
    },
    commandContext: {},
    mfaService: {
      setupMethod: jest.fn(async (_userId, providerType, payload) => ({
        setupId: `${providerType}-setup-1`,
        clientData: payload as Record<string, unknown>,
      })),
      confirmMethod: jest.fn(async () => ({ recoveryCodes: ['ABCDE12345'] })),
    },
    mfaVerificationService: {} as never,
  }
}

describe('security MFA provider route', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedAuthorizeMfaEnrollmentMutation.mockResolvedValue(null)
  })

  test('POST starts provider setup for the path provider type', async () => {
    const context = buildContext()
    mockedResolveMfaRequestContext.mockResolvedValue(context)

    const response = await POST(new Request('https://example.test/api/security/mfa/provider/totp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Phone' }),
    }), {
      params: Promise.resolve({ providername: 'totp' }),
    })

    expect(response.status).toBe(200)
    expect(context.mfaService.setupMethod).toHaveBeenCalledWith(
      'user-1',
      'totp',
      { label: 'Phone' },
      { request: expect.any(Request), commandContext: context.commandContext },
    )
  })

  test('POST stops before provider setup when enrollment authorization fails', async () => {
    const context = buildContext()
    mockedResolveMfaRequestContext.mockResolvedValue(context)
    mockedAuthorizeMfaEnrollmentMutation.mockResolvedValueOnce(
      NextResponse.json({ error: 'Forbidden' }, { status: 403 }),
    )

    const response = await POST(new Request('https://example.test/api/security/mfa/provider/totp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    }), {
      params: Promise.resolve({ providername: 'totp' }),
    })

    expect(response.status).toBe(403)
    expect(context.mfaService.setupMethod).not.toHaveBeenCalled()
  })

  test('PUT passes provider type through to confirmMethod', async () => {
    const context = buildContext()
    mockedResolveMfaRequestContext.mockResolvedValue(context)

    const response = await PUT(new Request('https://example.test/api/security/mfa/provider/totp', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupId: 'setup-1', payload: { code: '123456' } }),
    }), {
      params: Promise.resolve({ providername: 'totp' }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(context.mfaService.confirmMethod).toHaveBeenCalledWith(
      'user-1',
      'setup-1',
      { code: '123456' },
      'totp',
      { request: expect.any(Request), commandContext: context.commandContext },
    )
  })

  test('PUT falls back to derived payload when payload field is missing', async () => {
    const context = buildContext()
    mockedResolveMfaRequestContext.mockResolvedValue(context)

    const response = await PUT(new Request('https://example.test/api/security/mfa/provider/totp', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupId: 'setup-1', code: '123456', label: 'Phone' }),
    }), {
      params: Promise.resolve({ providername: 'totp' }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
    expect(context.mfaService.confirmMethod).toHaveBeenCalledWith(
      'user-1',
      'setup-1',
      { code: '123456', label: 'Phone' },
      'totp',
      { request: expect.any(Request), commandContext: context.commandContext },
    )
  })

  test('PUT does not expose recovery codes returned by the service', async () => {
    const context = buildContext()
    mockedResolveMfaRequestContext.mockResolvedValue(context)

    const response = await PUT(new Request('https://example.test/api/security/mfa/provider/totp', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupId: 'setup-1', payload: { code: '123456' } }),
    }), {
      params: Promise.resolve({ providername: 'totp' }),
    })

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ ok: true })
  })

  test('PUT maps provider mismatch errors through MFA error mapper', async () => {
    const context = buildContext()
    context.mfaService.confirmMethod.mockRejectedValueOnce(Object.assign(
      new Error('MFA setup session does not match the requested provider'),
      { statusCode: 400, name: 'MfaServiceError' },
    ))
    mockedResolveMfaRequestContext.mockResolvedValue(context)

    const response = await PUT(new Request('https://example.test/api/security/mfa/provider/passkey', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupId: 'setup-1', payload: {} }),
    }), {
      params: Promise.resolve({ providername: 'passkey' }),
    })

    expect(mockedMapMfaError).toHaveBeenCalled()
    expect(response.status).toBe(400)
  })
})

describe('MFA provider errors from a separate runtime', () => {
  const localError = new SudoRequiredError('security.mfa.self.manage')

  test('PUT returns the sudo challenge when another realm defines the error', async () => {
    const foreignError: unknown = runInNewContext(
      'Object.assign(new Error(message), { name, statusCode, body })',
      { name: localError.name, message: localError.message, statusCode: localError.statusCode, body: localError.body },
    )
    expect(foreignError).not.toBeInstanceOf(Error)
    expect(isSudoRequiredError(foreignError)).toBe(true)
    expect(isSudoRequiredError({ ...localError, message: localError.message })).toBe(true)
    expect(isSudoRequiredError({ ...localError, message: localError.message, body: {} })).toBe(false)

    const context = buildContext()
    context.mfaService.confirmMethod.mockRejectedValueOnce(foreignError)
    mockedResolveMfaRequestContext.mockResolvedValueOnce(context)
    mockedMapMfaError.mockImplementationOnce(jest.requireActual('../_shared').mapMfaError)

    const response = await PUT(new Request('https://example.test/api/security/mfa/provider/otp_email', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ setupId: 'otp-email-setup', payload: { code: '123456' } }),
    }), {
      params: Promise.resolve({ providername: 'otp_email' }),
    })

    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toEqual(localError.body)
  })

  test('POST preserves the status and headers of a cross-bundle limiter error', async () => {
    const limiterError = new CrudHttpError(429, { error: 'rate_limited' })
    const foreignError = { ...limiterError, headers: new Headers({ 'Retry-After': '60' }) }
    expect(foreignError).not.toBeInstanceOf(CrudHttpError)

    const context = buildContext()
    context.mfaService.setupMethod.mockRejectedValueOnce(foreignError)
    mockedResolveMfaRequestContext.mockResolvedValueOnce(context)
    mockedMapMfaError.mockImplementationOnce(jest.requireActual('../_shared').mapMfaError)

    const response = await POST(new Request('https://example.test/api/security/mfa/provider/otp_email', {
      method: 'POST',
    }), {
      params: Promise.resolve({ providername: 'otp_email' }),
    })

    expect(response.status).toBe(429)
    expect(response.headers.get('Retry-After')).toBe('60')
    await expect(response.json()).resolves.toEqual(limiterError.body)
  })
})
