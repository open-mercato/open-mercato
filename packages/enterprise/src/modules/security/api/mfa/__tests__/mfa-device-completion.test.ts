/** @jest-environment node */
import { randomBytes } from 'node:crypto'
import { AUTH_DEVICE_COOKIE, createAuthDeviceToken } from '@open-mercato/core/modules/auth/lib/deviceCookie'
import { deriveStaffSignInAttemptId } from '@open-mercato/shared/lib/events/staff-sign-in'
import { POST as verifyPost } from '../verify/route'
import { POST as recoveryPost } from '../recovery/route'

const mockGetAuthFromRequest = jest.fn()
const mockVerifyChallenge = jest.fn()
const mockVerifyStaffRecoveryChallenge = jest.fn()
const mockGetUserMethods = jest.fn()
const mockReconcileVerifiedMfaDevice = jest.fn()

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: (...args: unknown[]) => mockGetAuthFromRequest(...args),
}))

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: async () => ({
    resolve(name: string) {
      if (name === 'mfaService') return { getUserMethods: mockGetUserMethods }
      if (name === 'mfaVerificationService') {
        return {
          verifyChallenge: mockVerifyChallenge,
          verifyStaffRecoveryChallenge: mockVerifyStaffRecoveryChallenge,
        }
      }
      if (name === 'signInActivityService') {
        return { reconcileVerifiedMfaDevice: mockReconcileVerifiedMfaDevice }
      }
      throw new Error(`Unexpected resolve: ${name}`)
    },
  }),
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ORG_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '44444444-4444-4444-8444-444444444444'
const CHALLENGE_ID = '55555555-5555-4555-8555-555555555555'

describe('MFA verify and recovery device completion', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.replaceProperty(process, 'env', {
      ...process.env,
      JWT_SECRET: randomBytes(32).toString('hex'),
    })
    mockGetAuthFromRequest.mockResolvedValue({
      sub: USER_ID,
      sid: SESSION_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      email: 'alice@example.test',
      roles: ['employee'],
      mfa_pending: true,
      mfa_login_attempt: true,
    })
    mockGetUserMethods.mockResolvedValue([{ type: 'totp' }])
    mockVerifyChallenge.mockResolvedValue(true)
    mockVerifyStaffRecoveryChallenge.mockResolvedValue({ status: 'verified' })
    mockReconcileVerifiedMfaDevice.mockResolvedValue(undefined)
  })

  afterEach(() => jest.restoreAllMocks())

  it('mints om_device_id cookie and reconciles verified device on POST /api/security/mfa/verify', async () => {
    const res = await verifyPost(
      new Request('http://localhost/api/security/mfa/verify', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0 Safari/537.36',
        },
        body: JSON.stringify({
          challengeId: CHALLENGE_ID,
          methodType: 'totp',
          payload: { code: '123456' },
        }),
      }),
    )

    expect(res.status).toBe(200)
    const setCookie = res.headers.get('set-cookie') ?? ''
    const match = setCookie.match(new RegExp(`${AUTH_DEVICE_COOKIE}=v1\\.([a-f0-9]{32})\\.[a-f0-9]{64};.*Path=/api;.*HttpOnly`, 'i'))
    expect(match).toBeTruthy()
    expect(mockReconcileVerifiedMfaDevice).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      organizationId: ORG_ID,
      userId: USER_ID,
      attemptId: deriveStaffSignInAttemptId(SESSION_ID),
      userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0 Safari/537.36',
      deviceId: match![1],
    })
  })

  it('reuses existing valid om_device_id cookie and reconciles verified device on POST /api/security/mfa/recovery', async () => {
    const existing = createAuthDeviceToken()!
    const res = await recoveryPost(
      new Request('http://localhost/api/security/mfa/recovery', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'Firefox/132 on Linux',
          cookie: `${AUTH_DEVICE_COOKIE}=${existing.token}`,
        },
        body: JSON.stringify({ code: 'ABCD-1234' }),
      }),
    )

    expect(res.status).toBe(200)
    expect(mockReconcileVerifiedMfaDevice).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        userId: USER_ID,
        attemptId: deriveStaffSignInAttemptId(SESSION_ID),
        deviceId: existing.deviceId,
      }),
    )
  })

  it('carries forward an existing legacy-path identity after MFA recovery', async () => {
    const existing = createAuthDeviceToken()!
    mockGetAuthFromRequest.mockResolvedValueOnce({
      sub: USER_ID,
      sid: SESSION_ID,
      tenantId: TENANT_ID,
      orgId: ORG_ID,
      mfa_pending: true,
      mfa_login_attempt: true,
      mfa_existing_device: existing.deviceId,
    })
    const response = await recoveryPost(new Request('http://localhost/api/security/mfa/recovery', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: 'ABCD-1234' }),
    }))

    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toEqual(expect.arrayContaining([
      expect.stringContaining(`${AUTH_DEVICE_COOKIE}=${existing.token}; Path=/api;`),
      expect.stringContaining(`${AUTH_DEVICE_COOKIE}=; Path=/api/auth; Max-Age=0`),
    ]))
    expect(mockReconcileVerifiedMfaDevice).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: existing.deviceId }),
    )
  })

  it('never issues om_device_id or reconciles device when MFA verification fails', async () => {
    mockVerifyChallenge.mockResolvedValueOnce(false)
    const res = await verifyPost(
      new Request('http://localhost/api/security/mfa/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          challengeId: CHALLENGE_ID,
          methodType: 'totp',
          payload: { code: '000000' },
        }),
      }),
    )

    expect(res.status).toBe(401)
    expect(res.headers.get('set-cookie')).toBeNull()
    expect(mockReconcileVerifiedMfaDevice).not.toHaveBeenCalled()
  })
})
