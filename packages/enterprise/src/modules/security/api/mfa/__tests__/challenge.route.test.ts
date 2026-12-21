import { NextResponse } from 'next/server'
import { zodToJsonSchema } from '@open-mercato/shared/lib/openapi/generator'
import { bootstrapTest } from '@open-mercato/shared/lib/testing/bootstrap'
import { mfaVerifySchema } from '../../../data/validators'
import { GET as lookupChallenge, openApi as challengeOpenApi } from '../challenge/route'
import { POST as prepareChallenge } from '../prepare/route'
import { POST as verifyChallenge, openApi as verifyOpenApi } from '../verify/route'
import { POST as verifyRecovery } from '../recovery/route'
import { MfaVerificationService } from '../../../services/MfaVerificationService'
import {
  completeMfaDeviceRecognition,
  issueVerifiedMfaToken,
  mapMfaError,
  resolveMfaRequestContext,
  setAuthCookie,
} from '../_shared'

jest.mock('../_shared', () => ({
  completeMfaDeviceRecognition: jest.fn(async () => undefined),
  issueVerifiedMfaToken: jest.fn(() => 'verified-token'),
  mapMfaError: jest.fn((error: unknown) => {
    if (error instanceof Error && 'statusCode' in error) {
      return NextResponse.json({ error: error.message }, { status: (error as Error & { statusCode: number }).statusCode })
    }
    return NextResponse.json({ error: 'mapped-error' }, { status: 500 })
  }),
  readJsonRecord: jest.requireActual('../_shared').readJsonRecord,
  readString: jest.requireActual('../_shared').readString,
  resolveMfaRequestContext: jest.fn(),
  setAuthCookie: jest.fn(),
}))

const mockedResolveMfaRequestContext = resolveMfaRequestContext as jest.MockedFunction<typeof resolveMfaRequestContext>
const mockedIssueVerifiedMfaToken = issueVerifiedMfaToken as jest.MockedFunction<typeof issueVerifiedMfaToken>
const mockedSetAuthCookie = setAuthCookie as jest.MockedFunction<typeof setAuthCookie>
const mockedMapMfaError = mapMfaError as jest.MockedFunction<typeof mapMfaError>
const challengeId = 'c76c12b5-48a5-4db4-b54c-f22f4e05862c'

function buildContext(overrides?: {
  auth?: Record<string, unknown>
  describeChallenge?: jest.Mock
  prepareChallenge?: jest.Mock
  verifyChallenge?: jest.Mock
  verifyRecoveryCode?: jest.Mock
  getUserMethods?: jest.Mock
}) {
  return {
    auth: {
      sub: 'user-1',
      tenantId: 'tenant-1',
      orgId: 'org-1',
      roles: ['admin'],
      mfa_pending: true,
      ...overrides?.auth,
    },
    mfaVerificationService: {
      describeChallenge: overrides?.describeChallenge,
      prepareChallenge: overrides?.prepareChallenge ?? jest.fn(async () => ({ clientData: { sent: true } })),
      verifyChallenge: overrides?.verifyChallenge ?? jest.fn(async () => true),
      verifyRecoveryCode: overrides?.verifyRecoveryCode ?? jest.fn(async () => true),
    },
    mfaService: {
      getUserMethods: overrides?.getUserMethods ?? jest.fn(async () => [{ type: 'totp' }, { type: 'otp_email' }]),
      confirmMethod: jest.fn(),
      setupMethod: jest.fn(),
    },
  } as never
}

describe('security MFA challenge routes', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    await bootstrapTest({ modules: [] })
  })

  test('preserves the published shared MFA verification schema', () => {
    expect(mfaVerifySchema.parse({ challengeId: 'legacy-challenge-id', methodType: 'totp' })).toEqual({
      challengeId: 'legacy-challenge-id',
      methodType: 'totp',
      payload: {},
    })
  })

  test.each([
    challengeOpenApi.methods?.GET?.query,
    verifyOpenApi.methods?.POST?.requestBody?.schema,
  ])('documents the required challenge UUID in OpenAPI', (schema) => {
    expect(zodToJsonSchema(schema)).toMatchObject({
      properties: { challengeId: { type: 'string', format: 'uuid' } },
      required: expect.arrayContaining(['challengeId']),
    })
  })

  test.each(['', '?challengeId=not-a-uuid'])(
    'challenge lookup rejects an invalid or missing ID before calling the service (%s)',
    async (query) => {
      const describeChallenge = jest.fn()
      mockedResolveMfaRequestContext.mockResolvedValue(buildContext({ describeChallenge }))

      const response = await lookupChallenge(new Request(`https://example.test/api/security/mfa/challenge${query}`))

      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: 'Invalid query parameters.' })
      expect(describeChallenge).not.toHaveBeenCalled()
    },
  )

  test('challenge lookup returns methods for a valid UUID scoped to the authenticated user', async () => {
    const challenge = { challengeId, availableMethods: [{ type: 'totp', label: 'Authenticator', icon: 'shield' }] }
    const describeChallenge = jest.fn(async () => challenge)
    mockedResolveMfaRequestContext.mockResolvedValue(buildContext({ describeChallenge }))
    const url = new URL('https://example.test/api/security/mfa/challenge')
    url.searchParams.set('challengeId', ` ${challengeId} `)

    const response = await lookupChallenge(new Request(url))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true, ...challenge })
    expect(describeChallenge).toHaveBeenCalledWith(challengeId, { userId: 'user-1' })
  })

  test('prepare route rejects non-pending MFA auth context', async () => {
    mockedResolveMfaRequestContext.mockResolvedValue(buildContext({
      auth: { mfa_pending: false },
    }))

    const response = await prepareChallenge(new Request('https://example.test/api/security/mfa/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: 'challenge-1', methodType: 'totp' }),
    }))

    expect(response.status).toBe(403)
  })

  test('prepare route validates required payload fields', async () => {
    mockedResolveMfaRequestContext.mockResolvedValue(buildContext())

    const response = await prepareChallenge(new Request('https://example.test/api/security/mfa/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: '', methodType: '  ' }),
    }))

    expect(response.status).toBe(400)
  })

  test.each([
    { id: undefined, error: 'challengeId and methodType are required.' },
    { id: 'not-a-uuid', error: 'Invalid payload.' },
  ])('verify route rejects an invalid or missing ID before calling the service ($id)', async ({ id, error }) => {
    const verifyChallengeService = jest.fn()
    mockedResolveMfaRequestContext.mockResolvedValue(buildContext({ verifyChallenge: verifyChallengeService }))

    const response = await verifyChallenge(new Request('https://example.test/api/security/mfa/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: id, methodType: 'totp' }),
    }))

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error })
    expect(verifyChallengeService).not.toHaveBeenCalled()
    expect(mockedIssueVerifiedMfaToken).not.toHaveBeenCalled()
  })

  test('verify route issues auth cookie on successful challenge verification', async () => {
    const context = buildContext()
    mockedResolveMfaRequestContext.mockResolvedValue(context)

    const response = await verifyChallenge(new Request('https://example.test/api/security/mfa/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: ` ${challengeId} `, methodType: 'totp', payload: { code: '123456' } }),
    }))

    expect(response.status).toBe(200)
    expect(context.mfaVerificationService.verifyChallenge).toHaveBeenCalledWith(
      challengeId,
      'totp',
      { code: '123456' },
      { request: expect.any(Request) },
      { userId: 'user-1', tenantId: 'tenant-1', sessionId: null },
    )
    expect(mockedIssueVerifiedMfaToken).toHaveBeenCalledWith(context.auth, ['totp', 'otp_email'])
    expect(mockedSetAuthCookie).toHaveBeenCalledWith(expect.any(NextResponse), 'verified-token')
    expect(completeMfaDeviceRecognition).toHaveBeenCalledWith(expect.any(Request), response, context)
  })

  test('verify route surfaces 404 when service rejects a cross-user challenge', async () => {
    const context = buildContext({
      verifyChallenge: jest.fn(async () => {
        throw Object.assign(new Error('MFA challenge not found'), { statusCode: 404, name: 'MfaVerificationServiceError' })
      }),
    })
    mockedResolveMfaRequestContext.mockResolvedValue(context)

    const response = await verifyChallenge(new Request('https://example.test/api/security/mfa/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId, methodType: 'totp', payload: { code: '123456' } }),
    }))

    expect(response.status).toBe(404)
    expect(mockedIssueVerifiedMfaToken).not.toHaveBeenCalled()
    expect(mockedSetAuthCookie).not.toHaveBeenCalled()
    expect(completeMfaDeviceRecognition).not.toHaveBeenCalled()
  })

  test('prepare route forwards the authenticated user as the scope argument', async () => {
    const context = buildContext()
    mockedResolveMfaRequestContext.mockResolvedValue(context)

    const response = await prepareChallenge(new Request('https://example.test/api/security/mfa/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: 'challenge-1', methodType: 'totp' }),
    }))

    expect(response.status).toBe(200)
    expect(context.mfaVerificationService.prepareChallenge).toHaveBeenCalledWith(
      'challenge-1',
      'totp',
      { request: expect.any(Request) },
      { userId: 'user-1', tenantId: 'tenant-1', sessionId: null },
    )
  })

  test('prepare route surfaces 404 when service rejects a cross-user challenge', async () => {
    const context = buildContext({
      prepareChallenge: jest.fn(async () => {
        throw Object.assign(new Error('MFA challenge not found'), { statusCode: 404, name: 'MfaVerificationServiceError' })
      }),
    })
    mockedResolveMfaRequestContext.mockResolvedValue(context)

    const response = await prepareChallenge(new Request('https://example.test/api/security/mfa/prepare', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId: 'challenge-other-user', methodType: 'totp' }),
    }))

    expect(response.status).toBe(404)
  })

  test('verify route returns 401 when challenge verification fails', async () => {
    mockedResolveMfaRequestContext.mockResolvedValue(buildContext({
      verifyChallenge: jest.fn(async () => false),
    }))

    const response = await verifyChallenge(new Request('https://example.test/api/security/mfa/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challengeId, methodType: 'totp' }),
    }))

    expect(response.status).toBe(401)
  })

  test('recovery route passes the authenticated session and issues a verified cookie', async () => {
    const context = buildContext({ auth: { sid: 'session-1' } })
    mockedResolveMfaRequestContext.mockResolvedValue(context)

    const response = await verifyRecovery(new Request('https://example.test/api/security/mfa/recovery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCDE12345' }),
    }))

    expect(response.status).toBe(200)
    expect(context.mfaVerificationService.verifyRecoveryCode).toHaveBeenCalledWith('user-1', 'ABCDE12345', {
      tenantId: 'tenant-1', sessionId: 'session-1',
    })
    expect(mockedSetAuthCookie).toHaveBeenCalledWith(expect.any(NextResponse), 'verified-token')
    expect(completeMfaDeviceRecognition).toHaveBeenCalledWith(expect.any(Request), response, context)
  })

  test('recovery route completes authentication when audit challenge transaction fails after code consumption', async () => {
    const mfaService = {
      verifyRecoveryCode: jest.fn(async () => true),
      getUserMethods: jest.fn(async () => [{ type: 'totp' }]),
    }
    const em = {
      transactional: jest.fn(async () => {
        throw new Error('audit challenge lookup failed')
      }),
    }
    const realVerificationService = new MfaVerificationService(
      em as never,
      {} as never,
      mfaService as never,
      {} as never,
    )
    const context = {
      ...buildContext({ auth: { sid: 'session-1' }, getUserMethods: mfaService.getUserMethods }),
      mfaVerificationService: realVerificationService,
    }
    mockedResolveMfaRequestContext.mockResolvedValue(context as never)

    const response = await verifyRecovery(new Request('https://example.test/api/security/mfa/recovery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCDE12345' }),
    }))

    expect(response.status).toBe(200)
    expect(mfaService.verifyRecoveryCode).toHaveBeenCalledWith(
      { type: 'user', id: 'user-1' },
      'ABCDE12345',
    )
    expect(em.transactional).toHaveBeenCalledTimes(1)
    expect(mockedIssueVerifiedMfaToken).toHaveBeenCalledWith(context.auth, ['totp'])
    expect(mockedSetAuthCookie).toHaveBeenCalledWith(expect.any(NextResponse), 'verified-token')
    expect(completeMfaDeviceRecognition).toHaveBeenCalledWith(expect.any(Request), response, context)
    expect(mockedMapMfaError).not.toHaveBeenCalled()
  })

  test('recovery route delegates service errors to MFA error mapper', async () => {
    mockedResolveMfaRequestContext.mockResolvedValue(buildContext({
      verifyRecoveryCode: jest.fn(async () => {
        throw Object.assign(new Error('MFA challenge expired'), { statusCode: 400, name: 'MfaVerificationServiceError' })
      }),
    }))

    const response = await verifyRecovery(new Request('https://example.test/api/security/mfa/recovery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCDE12345' }),
    }))

    expect(mockedMapMfaError).toHaveBeenCalled()
    expect(response.status).toBe(400)
  })
})
