import { getAuthFromRequest } from '@open-mercato/shared/lib/auth/server'
import { createRequestContainer } from '@open-mercato/shared/lib/di/container'
import { POST as hrdRoute } from '../hrd/route'
import { GET as initiateRoute } from '../initiate/route'
import {
  createInitiationBinding,
  encryptInitiationBinding,
  SSO_HRD_BINDING_COOKIE,
} from '../../lib/hrd-binding'

jest.mock('@open-mercato/shared/lib/di/container', () => ({
  createRequestContainer: jest.fn(),
}))

jest.mock('@open-mercato/shared/lib/auth/server', () => ({
  getAuthFromRequest: jest.fn(),
}))

jest.mock('../../events', () => ({
  emitSsoEvent: jest.fn().mockResolvedValue(undefined),
}))

const createRequestContainerMock = createRequestContainer as jest.Mock
const getAuthFromRequestMock = getAuthFromRequest as jest.Mock

const CONFIG_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_CONFIG_ID = '22222222-2222-4222-8222-222222222222'
const TENANT_A = '33333333-3333-4333-8333-333333333333'
const TENANT_B = '44444444-4444-4444-8444-444444444444'

describe('SSO HRD and initiation ownership enforcement, legacy bridge, and compatibility flag', () => {
  const savedSecret = process.env.SSO_STATE_SECRET
  const savedLegacy = process.env.OM_SSO_LEGACY_INITIATION
  const savedCompat = process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION

  beforeAll(() => {
    process.env.SSO_STATE_SECRET = 'test-secret-0123456789abcdef0123456789abcdef'
  })

  afterAll(() => {
    if (savedSecret === undefined) delete process.env.SSO_STATE_SECRET
    else process.env.SSO_STATE_SECRET = savedSecret
    if (savedLegacy === undefined) delete process.env.OM_SSO_LEGACY_INITIATION
    else process.env.OM_SSO_LEGACY_INITIATION = savedLegacy
    if (savedCompat === undefined) delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
    else process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = savedCompat
  })

  beforeEach(() => {
    jest.clearAllMocks()
    delete process.env.OM_SSO_LEGACY_INITIATION
    delete process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION
    getAuthFromRequestMock.mockResolvedValue(null)
  })

  it('passes tenantId selector through HRD, rejects conflicting server context, and emits an initiationToken', async () => {
    const findActiveConfigByEmailDomain = jest.fn().mockResolvedValue({
      id: CONFIG_ID,
      tenantId: TENANT_A,
      protocol: 'oidc',
    })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) => (name === 'hrdService' ? { findActiveConfigByEmailDomain } : null),
    })

    const res = await hrdRoute(
      new Request('https://app.example/api/sso/hrd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@northwind.example', tenantId: TENANT_A }),
      }),
    )
    expect(res.status).toBe(200)
    const body = (await res.json()) as { hasSso: boolean; configId?: string; initiationToken?: string }
    expect(body.hasSso).toBe(true)
    expect(body.configId).toBe(CONFIG_ID)
    expect(body.initiationToken).toBeTruthy()
    expect(findActiveConfigByEmailDomain).toHaveBeenCalledWith('alice@northwind.example', { tenantId: TENANT_A })
    expect(res.cookies.get(SSO_HRD_BINDING_COOKIE)).toBeUndefined()

    // Server-established tenant conflicts with supplied tenantId -> generic hasSso: false
    getAuthFromRequestMock.mockResolvedValueOnce({ sub: 'u1', tenantId: TENANT_B })
    const conflictRes = await hrdRoute(
      new Request('https://app.example/api/sso/hrd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@northwind.example', tenantId: TENANT_A }),
      }),
    )
    expect(conflictRes.status).toBe(200)
    expect(await conflictRes.json()).toEqual({ hasSso: false })
  })

  it('rejects unbound ?configId initiation by default when OM_SSO_LEGACY_INITIATION is off', async () => {
    const initiateLogin = jest.fn()
    createRequestContainerMock.mockResolvedValue({
      resolve: () => ({ initiateLogin }),
    })

    const res = await initiateRoute(
      new Request(`https://app.example/api/sso/initiate?configId=${CONFIG_ID}`),
    )
    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('https://app.example/login?error=sso_failed')
    expect(initiateLogin).not.toHaveBeenCalled()
  })

  it('supports OM_SSO_LEGACY_INITIATION=true cookie bridge after verified HRD and rejects mismatched, expired, or invalid explicit handoffs', async () => {
    process.env.OM_SSO_LEGACY_INITIATION = 'true'
    const findActiveConfigByEmailDomain = jest.fn().mockResolvedValue({
      id: CONFIG_ID,
      tenantId: TENANT_A,
      protocol: 'oidc',
    })
    const initiateLogin = jest.fn().mockResolvedValue({
      redirectUrl: 'https://idp.northwind.example/authorize',
      stateCookie: 'state-1',
    })
    createRequestContainerMock.mockResolvedValue({
      resolve: (name: string) =>
        name === 'hrdService' ? { findActiveConfigByEmailDomain } : { initiateLogin },
    })

    const hrdRes = await hrdRoute(
      new Request('https://app.example/api/sso/hrd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'alice@northwind.example', tenantId: TENANT_A }),
      }),
    )
    const cookieVal = hrdRes.cookies.get(SSO_HRD_BINDING_COOKIE)?.value
    expect(cookieVal).toBeTruthy()

    // Legacy ?configId with valid cookie succeeds and clears cookie
    const okRes = await initiateRoute(
      new Request(`https://app.example/api/sso/initiate?configId=${CONFIG_ID}`, {
        headers: { cookie: `${SSO_HRD_BINDING_COOKIE}=${encodeURIComponent(cookieVal!)}` },
      }),
    )
    expect(okRes.headers.get('location')).toBe('https://idp.northwind.example/authorize')
    expect(okRes.cookies.get(SSO_HRD_BINDING_COOKIE)?.value).toBe('')
    expect(initiateLogin).toHaveBeenCalledWith(
      CONFIG_ID,
      '/backend',
      'https://app.example/api/sso/callback/oidc',
      { verifiedDomain: 'northwind.example', expectedTenantId: TENANT_A, ownershipEnforced: true },
    )

    // Mismatched configId rejected
    initiateLogin.mockClear()
    const mismatchRes = await initiateRoute(
      new Request(`https://app.example/api/sso/initiate?configId=${OTHER_CONFIG_ID}`, {
        headers: { cookie: `${SSO_HRD_BINDING_COOKIE}=${encodeURIComponent(cookieVal!)}` },
      }),
    )
    expect(mismatchRes.headers.get('location')).toBe('https://app.example/login?error=sso_failed')
    expect(initiateLogin).not.toHaveBeenCalled()

    // Explicitly supplied invalid handoff is rejected even with valid legacy cookie present
    const badHandoffRes = await initiateRoute(
      new Request(`https://app.example/api/sso/initiate?configId=${CONFIG_ID}&handoff=invalid-token`, {
        headers: { cookie: `${SSO_HRD_BINDING_COOKIE}=${encodeURIComponent(cookieVal!)}` },
      }),
    )
    expect(badHandoffRes.headers.get('location')).toBe('https://app.example/login?error=sso_failed')
    expect(initiateLogin).not.toHaveBeenCalled()

    // Expired binding rejected
    const expiredToken = encryptInitiationBinding(
      createInitiationBinding({
        configId: CONFIG_ID,
        domain: 'northwind.example',
        tenantId: TENANT_A,
        nowMs: Date.now() - 600_000,
        ttlMs: 1_000,
      }),
    )
    const expiredRes = await initiateRoute(
      new Request(`https://app.example/api/sso/initiate?handoff=${encodeURIComponent(expiredToken)}`),
    )
    expect(expiredRes.headers.get('location')).toBe('https://app.example/login?error=sso_failed')
    expect(initiateLogin).not.toHaveBeenCalled()
  })

  it('rejects initiation when tenantId query param disagrees with the verified handoff binding', async () => {
    const initiateLogin = jest.fn()
    createRequestContainerMock.mockResolvedValue({
      resolve: () => ({ initiateLogin }),
    })
    const handoff = encryptInitiationBinding(
      createInitiationBinding({
        configId: CONFIG_ID,
        domain: 'northwind.example',
        tenantId: TENANT_A,
      }),
    )

    const res = await initiateRoute(
      new Request(
        `https://app.example/api/sso/initiate?handoff=${encodeURIComponent(handoff)}&tenantId=${TENANT_B}`,
      ),
    )
    expect(res.headers.get('location')).toBe('https://app.example/login?error=sso_failed')
    expect(initiateLogin).not.toHaveBeenCalled()
  })

  it('preserves unbound ?configId initiation when OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION=true', async () => {
    process.env.OM_CUSTOMER_PORTAL_DISABLE_DOMAIN_OWNERSHIP_VERIFICATION = 'true'
    const initiateLogin = jest.fn().mockResolvedValue({
      redirectUrl: 'https://idp.northwind.example/authorize',
      stateCookie: 'state-compat',
    })
    createRequestContainerMock.mockResolvedValue({
      resolve: () => ({ initiateLogin }),
    })

    const res = await initiateRoute(
      new Request(`https://app.example/api/sso/initiate?configId=${CONFIG_ID}`),
    )
    expect(res.headers.get('location')).toBe('https://idp.northwind.example/authorize')
    expect(initiateLogin).toHaveBeenCalledWith(
      CONFIG_ID,
      '/backend',
      'https://app.example/api/sso/callback/oidc',
      { verifiedDomain: null, expectedTenantId: null, ownershipEnforced: false },
    )
  })
})
