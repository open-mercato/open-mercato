import { signAudienceJwt, signJwt } from '@open-mercato/shared/lib/auth/jwt'
import { CUSTOMER_SECOND_FACTOR_GATE_COOKIE_PREFIX } from '@open-mercato/core/modules/customer_accounts/lib/secondFactorGate'
import {
  PORTAL_MFA_PENDING_AUDIENCE,
  PORTAL_MFA_PENDING_COOKIE,
  PORTAL_MFA_PENDING_COOKIE_PATH,
  buildClearPortalMfaPendingCookie,
  buildPortalMfaPendingCookie,
  readPortalMfaPendingFromRequest,
  signPortalMfaPendingToken,
  verifyPortalMfaPendingToken,
  type PortalMfaPendingClaims,
} from '../portal-mfa-pending'

const claims: PortalMfaPendingClaims = {
  sub: '33333333-3333-4333-8333-333333333333',
  tenantId: '11111111-1111-4111-8111-111111111111',
  orgId: '22222222-2222-4222-8222-222222222222',
  challengeId: '44444444-4444-4444-8444-444444444444',
  step: 'challenge',
  flow: 'password',
  orgSlug: 'acme',
}

function encodeSegment(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
}

describe('portal MFA pending token', () => {
  const originalSecret = process.env.JWT_SECRET

  beforeAll(() => {
    process.env.JWT_SECRET = 'portal-mfa-pending-test-secret-0123456789abcdef'
  })

  afterAll(() => {
    process.env.JWT_SECRET = originalSecret
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('roundtrips signed claims', () => {
    const token = signPortalMfaPendingToken(claims, 60_000)
    expect(verifyPortalMfaPendingToken(token)).toEqual(claims)
  })

  it('accepts nullable organization id and org slug', () => {
    const enrollClaims: PortalMfaPendingClaims = { ...claims, orgId: null, orgSlug: null, step: 'enroll', flow: 'invitation' }
    const token = signPortalMfaPendingToken(enrollClaims, 60_000)
    expect(verifyPortalMfaPendingToken(token)).toEqual(enrollClaims)
  })

  it('stamps the pending audience on the token', () => {
    const token = signPortalMfaPendingToken(claims, 60_000)
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8'))
    expect(payload.aud).toBe(PORTAL_MFA_PENDING_AUDIENCE)
  })

  it('rejects tokens signed for another audience', () => {
    expect(verifyPortalMfaPendingToken(signAudienceJwt('customer', claims, 60))).toBeNull()
    expect(verifyPortalMfaPendingToken(signAudienceJwt('staff', { ...claims, mfa_pending: true }, 60))).toBeNull()
    expect(verifyPortalMfaPendingToken(signJwt(claims))).toBeNull()
  })

  it('rejects expired tokens', () => {
    jest.useFakeTimers()
    jest.setSystemTime(new Date('2026-12-02T10:00:00Z'))
    const token = signPortalMfaPendingToken(claims, 60_000)
    expect(verifyPortalMfaPendingToken(token)).toEqual(claims)
    jest.setSystemTime(new Date('2026-12-02T10:01:02Z'))
    expect(verifyPortalMfaPendingToken(token)).toBeNull()
  })

  it('rejects tampered payloads and signatures', () => {
    const token = signPortalMfaPendingToken(claims, 60_000)
    const [header, body, signature] = token.split('.')
    const payload = JSON.parse(Buffer.from(body, 'base64').toString('utf8'))
    const forgedBody = encodeSegment({ ...payload, sub: '55555555-5555-4555-8555-555555555555' })
    expect(verifyPortalMfaPendingToken(`${header}.${forgedBody}.${signature}`)).toBeNull()
    const flipped = signature.endsWith('A') ? `${signature.slice(0, -1)}B` : `${signature.slice(0, -1)}A`
    expect(verifyPortalMfaPendingToken(`${header}.${body}.${flipped}`)).toBeNull()
  })

  it('rejects malformed or missing tokens', () => {
    expect(verifyPortalMfaPendingToken(undefined)).toBeNull()
    expect(verifyPortalMfaPendingToken('')).toBeNull()
    expect(verifyPortalMfaPendingToken('not-a-jwt')).toBeNull()
  })

  it('rejects correctly signed tokens with missing or invalid claims', () => {
    const withoutChallenge: Partial<PortalMfaPendingClaims> = { ...claims }
    delete withoutChallenge.challengeId
    expect(verifyPortalMfaPendingToken(signAudienceJwt(PORTAL_MFA_PENDING_AUDIENCE, withoutChallenge, 60))).toBeNull()
    expect(verifyPortalMfaPendingToken(signAudienceJwt(PORTAL_MFA_PENDING_AUDIENCE, { ...claims, step: 'verified' }, 60))).toBeNull()
    expect(verifyPortalMfaPendingToken(signAudienceJwt(PORTAL_MFA_PENDING_AUDIENCE, { ...claims, sub: 'not-a-uuid' }, 60))).toBeNull()
  })

  it('refuses to sign invalid claims', () => {
    expect(() => signPortalMfaPendingToken({ ...claims, tenantId: 'bad' }, 60_000)).toThrow()
  })

  it('reads and verifies the pending cookie from a request', () => {
    const token = signPortalMfaPendingToken(claims, 60_000)
    const request = new Request('http://localhost/api/security/portal/mfa/challenge', {
      headers: { cookie: `other=1; ${PORTAL_MFA_PENDING_COOKIE}=${token}; customer_auth_token=x` },
    })
    expect(readPortalMfaPendingFromRequest(request)).toEqual(claims)
    expect(readPortalMfaPendingFromRequest(new Request('http://localhost/'))).toBeNull()
  })

  it('builds the pending cookie with gate-compatible name, path and max age', () => {
    const cookie = buildPortalMfaPendingCookie('token-value', 600)
    expect(cookie).toEqual({
      name: PORTAL_MFA_PENDING_COOKIE,
      value: 'token-value',
      maxAgeSeconds: 600,
      path: PORTAL_MFA_PENDING_COOKIE_PATH,
    })
    expect(cookie.name.startsWith(CUSTOMER_SECOND_FACTOR_GATE_COOKIE_PREFIX)).toBe(true)
    expect(PORTAL_MFA_PENDING_COOKIE_PATH).toBe('/api/security/portal/mfa')
    expect(buildPortalMfaPendingCookie('token-value').maxAgeSeconds).toBeGreaterThan(0)
  })

  it('builds a clearing cookie', () => {
    expect(buildClearPortalMfaPendingCookie()).toEqual({
      name: PORTAL_MFA_PENDING_COOKIE,
      value: '',
      maxAgeSeconds: 0,
      path: PORTAL_MFA_PENDING_COOKIE_PATH,
    })
  })
})
